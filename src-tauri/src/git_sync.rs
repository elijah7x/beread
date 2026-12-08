//! Lightweight local Git status and sync commands for BeRead vaults.
//!
//! Invokes the user's resolved `git` CLI in `vault_root` with
//! `GIT_TERMINAL_PROMPT=0` so background sync never hangs on interactive prompts.

use crate::agent_bridge::{build_joined_path_env, find_executable};
use crate::fs::VaultState;
use crate::CommandError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::State;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(30);

struct CachedGitEnv {
    git_bin: PathBuf,
    joined_path: String,
}

static GIT_ENV_CACHE: OnceLock<CachedGitEnv> = OnceLock::new();
static DIRECT_GIT_BIN: OnceLock<Option<PathBuf>> = OnceLock::new();
static FALLBACK_GIT_PATH: OnceLock<String> = OnceLock::new();

fn direct_git_bin() -> Option<&'static Path> {
    DIRECT_GIT_BIN
        .get_or_init(|| {
            ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"]
                .into_iter()
                .map(PathBuf::from)
                .find(|p| p.is_file())
        })
        .as_deref()
}

fn fallback_git_path() -> &'static str {
    FALLBACK_GIT_PATH.get_or_init(|| {
        let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).collect())
            .unwrap_or_default();
        for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
            let p = PathBuf::from(extra);
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
        std::env::join_paths(dirs)
            .map(|os| os.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin".to_string())
    })
}

fn has_git_ancestor(dir: &Path) -> bool {
    let mut cursor = Some(dir);
    while let Some(current) = cursor {
        if std::fs::symlink_metadata(current.join(".git")).is_ok() {
            return true;
        }
        cursor = current.parent();
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusInfo {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub dirty_count: usize,
    pub ahead: usize,
    pub behind: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSyncResult {
    pub committed: bool,
    pub pulled: bool,
    pub pushed: bool,
    pub summary: String,
}

async fn resolved_git_env() -> &'static CachedGitEnv {
    if let Some(cached) = GIT_ENV_CACHE.get() {
        return cached;
    }
    let git_bin = find_executable("git", None)
        .await
        .unwrap_or_else(|| PathBuf::from("git"));
    let joined_path = build_joined_path_env().await;
    GIT_ENV_CACHE.get_or_init(|| CachedGitEnv {
        git_bin,
        joined_path,
    })
}

async fn run_git_with_locale(
    vault_root: &Path,
    args: &[&str],
    force_c_locale: bool,
) -> Result<Output, CommandError> {
    let (git_bin, joined_path): (&Path, &str) = if let Some(bin) = direct_git_bin() {
        (bin, fallback_git_path())
    } else {
        let git_env = resolved_git_env().await;
        (git_env.git_bin.as_path(), git_env.joined_path.as_str())
    };

    let mut cmd = Command::new(git_bin);
    cmd.current_dir(vault_root)
        .env("PATH", joined_path)
        .env("GIT_TERMINAL_PROMPT", "0");
    if force_c_locale {
        cmd.env("LC_ALL", "C");
    }

    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                CommandError::new("GIT_NOT_FOUND", "git CLI executable was not found in PATH")
            } else {
                CommandError::io("Failed to execute git command", e)
            }
        })
}

async fn run_git(vault_root: &Path, args: &[&str]) -> Result<Output, CommandError> {
    run_git_with_locale(vault_root, args, false).await
}

async fn run_git_with_timeout(
    vault_root: &Path,
    args: &[&str],
    timeout: Duration,
    timeout_label: &str,
) -> Result<Output, CommandError> {
    let (git_bin, joined_path): (&Path, &str) = if let Some(bin) = direct_git_bin() {
        (bin, fallback_git_path())
    } else {
        let git_env = resolved_git_env().await;
        (git_env.git_bin.as_path(), git_env.joined_path.as_str())
    };

    let mut cmd = Command::new(git_bin);
    cmd.current_dir(vault_root)
        .env("PATH", joined_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CommandError::new("GIT_NOT_FOUND", "git CLI executable was not found in PATH")
        } else {
            CommandError::io("Failed to execute git command", e)
        }
    })?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let timed = tokio::time::timeout(timeout, async {
        let stdout_fut = async {
            let mut buf = Vec::new();
            if let Some(ref mut out) = stdout_pipe {
                let _ = out.read_to_end(&mut buf).await;
            }
            buf
        };
        let stderr_fut = async {
            let mut buf = Vec::new();
            if let Some(ref mut err) = stderr_pipe {
                let _ = err.read_to_end(&mut buf).await;
            }
            buf
        };
        let (status_res, stdout, stderr) = tokio::join!(child.wait(), stdout_fut, stderr_fut);
        status_res.map(|status| Output {
            status,
            stdout,
            stderr,
        })
    })
    .await;

    match timed {
        Ok(res) => res.map_err(|e| CommandError::io("Failed to wait for git command", e)),
        Err(_) => {
            drop(stdout_pipe);
            drop(stderr_pipe);
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(CommandError::new(
                "GIT_TIMEOUT",
                format!(
                    "{timeout_label} timed out after {} seconds",
                    timeout.as_secs()
                ),
            ))
        }
    }
}

fn format_git_failure(output: &Output, fallback: &str) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    match (stderr.is_empty(), stdout.is_empty()) {
        (false, false) => format!("{stderr}\n{stdout}"),
        (false, true) => stderr,
        (true, false) => stdout,
        (true, true) => fallback.to_string(),
    }
}

async fn is_inside_work_tree(vault_root: &Path) -> Result<bool, CommandError> {
    if std::env::var_os("GIT_DIR").is_none() && !has_git_ancestor(vault_root) {
        return Ok(false);
    }
    let output = run_git(vault_root, &["rev-parse", "--is-inside-work-tree"]).await?;
    if !output.status.success() {
        return Ok(false);
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim() == "true")
}

pub fn parse_git_status_porcelain_v2(output: &str) -> GitStatusInfo {
    let mut branch: Option<String> = None;
    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut dirty_count = 0usize;

    for line in output.lines() {
        if let Some(head) = line.strip_prefix("# branch.head ") {
            let trimmed = head.trim();
            if !trimmed.is_empty() && trimmed != "(detached)" && trimmed != "(initial)" {
                branch = Some(trimmed.to_string());
            }
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for part in ab.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    ahead = n.parse::<usize>().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    behind = n.parse::<usize>().unwrap_or(0);
                }
            }
        } else if !line.starts_with('#') && !line.trim().is_empty() {
            dirty_count += 1;
        }
    }

    GitStatusInfo {
        is_repo: true,
        branch,
        dirty_count,
        ahead,
        behind,
    }
}

fn is_not_git_repo_status_error(output: &Output) -> bool {
    if output.status.success() {
        return false;
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    stderr.contains("not a git repository") || stderr.contains("must be run in a work tree")
}

pub(crate) async fn git_status_in_root(root: &Path) -> Result<GitStatusInfo, CommandError> {
    if std::env::var_os("GIT_DIR").is_none() && !has_git_ancestor(root) {
        return Ok(GitStatusInfo {
            is_repo: false,
            branch: None,
            dirty_count: 0,
            ahead: 0,
            behind: 0,
        });
    }
    let output = run_git_with_locale(
        root,
        &["--no-optional-locks", "status", "--porcelain=v2", "--branch"],
        true,
    )
    .await?;
    if !output.status.success() {
        if is_not_git_repo_status_error(&output) {
            return Ok(GitStatusInfo {
                is_repo: false,
                branch: None,
                dirty_count: 0,
                ahead: 0,
                behind: 0,
            });
        }
        return Err(CommandError::new(
            "GIT_STATUS_FAILED",
            format_git_failure(&output, "git status failed"),
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut info = parse_git_status_porcelain_v2(&stdout);

    if info.branch.is_none() {
        if let Ok(sym) = run_git(root, &["symbolic-ref", "--short", "HEAD"]).await {
            if sym.status.success() {
                let name = String::from_utf8_lossy(&sym.stdout).trim().to_string();
                if !name.is_empty() {
                    info.branch = Some(name);
                }
            }
        }
    }

    Ok(info)
}

async fn resolve_git_vault_root(
    vault_path: Option<String>,
    active_root: Option<PathBuf>,
) -> Result<PathBuf, CommandError> {
    if let Some(raw) = vault_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
    {
        return tokio::task::spawn_blocking(move || {
            let canon = std::fs::canonicalize(&raw).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    CommandError::new("NOT_FOUND", format!("Vault directory not found: {raw}"))
                } else {
                    CommandError::io("Failed to resolve vault path", e)
                }
            })?;
            if !canon.is_dir() {
                return Err(CommandError::new(
                    "NOT_A_DIRECTORY",
                    format!("Vault path is not a directory: {raw}"),
                ));
            }
            Ok(canon)
        })
        .await
        .map_err(|e| {
            CommandError::new(
                "TASK_ERROR",
                format!("Failed to resolve git vault path: {e}"),
            )
        })?;
    }

    active_root.ok_or_else(|| CommandError::new("NO_VAULT", "No vault directory is currently open"))
}

async fn git_status_for_vault_path(
    vault_path: Option<String>,
    active_root: Option<PathBuf>,
) -> Result<GitStatusInfo, CommandError> {
    let root = resolve_git_vault_root(vault_path, active_root).await?;
    git_status_in_root(&root).await
}

#[tauri::command]
pub async fn git_status(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<GitStatusInfo, CommandError> {
    git_status_for_vault_path(vault_path, vault.try_get_root()).await
}

async fn list_conflicted_files(vault_root: &Path) -> Vec<String> {
    let Ok(out) = run_git(vault_root, &["diff", "--name-only", "--diff-filter=U"]).await else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn has_in_progress_conflict_state(vault_root: &Path) -> bool {
    let git_dir = vault_root.join(".git");
    git_dir.join("MERGE_HEAD").exists()
        || git_dir.join("rebase-merge").exists()
        || git_dir.join("rebase-apply").exists()
}

async fn git_sync_inner(
    message: Option<String>,
    root: &Path,
) -> Result<GitSyncResult, CommandError> {
    if !is_inside_work_tree(root).await? {
        return Err(CommandError::new(
            "NOT_A_GIT_REPO",
            "Target vault is not a Git repository",
        ));
    }

    let existing_conflicts = list_conflicted_files(root).await;
    if !existing_conflicts.is_empty() || has_in_progress_conflict_state(root) {
        let detail = if existing_conflicts.is_empty() {
            "A merge or rebase is already in progress".to_string()
        } else {
            format!("Unresolved conflicts in: {}", existing_conflicts.join(", "))
        };
        return Err(CommandError::new("GIT_CONFLICT", detail));
    }

    let add_out = run_git(root, &["add", "-A"]).await?;
    if !add_out.status.success() {
        return Err(CommandError::new(
            "GIT_ADD_FAILED",
            format_git_failure(&add_out, "git add failed"),
        ));
    }

    let status_out = run_git(root, &["--no-optional-locks", "status", "--porcelain"]).await?;
    if !status_out.status.success() {
        return Err(CommandError::new(
            "GIT_STATUS_FAILED",
            format_git_failure(&status_out, "git status failed"),
        ));
    }
    let has_staged_or_dirty = !String::from_utf8_lossy(&status_out.stdout).trim().is_empty();

    let mut committed = false;
    if has_staged_or_dirty {
        let commit_msg = message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "BeRead: sync vault notes".to_string());

        let commit_out = run_git(root, &["commit", "-m", &commit_msg]).await?;
        if !commit_out.status.success() {
            return Err(CommandError::new(
                "GIT_COMMIT_FAILED",
                format_git_failure(&commit_out, "git commit failed"),
            ));
        }
        committed = true;
    }

    let upstream_out = run_git(
        root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .await?;
    let has_upstream = upstream_out.status.success();

    let mut pulled = false;
    let mut pushed = false;

    if has_upstream {
        let pull_out = run_git_with_timeout(
            root,
            &["pull", "--rebase", "--autostash"],
            GIT_NETWORK_TIMEOUT,
            "git pull",
        )
        .await?;
        if !pull_out.status.success() {
            let detail = format_git_failure(&pull_out, "git pull --rebase failed");
            let conflicts = list_conflicted_files(root).await;
            let looks_like_conflict = !conflicts.is_empty()
                || has_in_progress_conflict_state(root)
                || detail.contains("CONFLICT")
                || detail.contains("could not apply");

            if looks_like_conflict {
                let conflict_msg = if conflicts.is_empty() {
                    format!("Rebase conflict during pull: {detail}")
                } else {
                    format!(
                        "Rebase conflict in {}: {detail}",
                        conflicts.join(", ")
                    )
                };
                return Err(CommandError::new("GIT_CONFLICT", conflict_msg));
            }
            return Err(CommandError::new("GIT_PULL_FAILED", detail));
        }
        pulled = true;

        let push_out =
            run_git_with_timeout(root, &["push"], GIT_NETWORK_TIMEOUT, "git push").await?;
        if !push_out.status.success() {
            let detail = format_git_failure(&push_out, "git push failed");
            let code = if detail.contains("non-fast-forward") || detail.contains("rejected") {
                "GIT_CONFLICT"
            } else {
                "GIT_PUSH_FAILED"
            };
            return Err(CommandError::new(code, detail));
        }
        pushed = true;
    }

    let mut actions = Vec::new();
    if committed {
        actions.push("committed local changes");
    }
    if pulled {
        actions.push("pulled upstream");
    }
    if pushed {
        actions.push("pushed to upstream");
    }

    let summary = if actions.is_empty() {
        if has_upstream {
            "Already up to date".to_string()
        } else {
            "Working tree clean (no upstream configured)".to_string()
        }
    } else if !has_upstream {
        format!("{} (no upstream configured)", actions.join(", "))
    } else {
        actions.join(", ")
    };

    Ok(GitSyncResult {
        committed,
        pulled,
        pushed,
        summary,
    })
}

#[tauri::command]
pub async fn git_sync(
    message: Option<String>,
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<GitSyncResult, CommandError> {
    let root = resolve_git_vault_root(vault_path, vault.try_get_root())
        .await
        .map_err(|err| {
            log::warn!("git_sync aborted: {err}");
            err
        })?;
    log::info!("Starting git_sync");
    match git_sync_inner(message, &root).await {
        Ok(result) => {
            log::info!(
                "git_sync completed: committed={}, pulled={}, pushed={}, summary={}",
                result.committed,
                result.pulled,
                result.pushed,
                result.summary
            );
            Ok(result)
        }
        Err(err) => {
            if err.code == "GIT_CONFLICT" || err.code == "NOT_A_GIT_REPO" {
                log::warn!("git_sync failed: {err}");
            } else {
                log::error!("git_sync failed: {err}");
            }
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_status_porcelain_v2_output() {
        let sample = "\
# branch.oid 1234567890abcdef
# branch.head main
# branch.upstream origin/main
# branch.ab +2 -1
1 .M N... 100644 100644 100644 abc def notes/q3.md
? notes/new.md
";
        let info = parse_git_status_porcelain_v2(sample);
        assert!(info.is_repo);
        assert_eq!(info.branch.as_deref(), Some("main"));
        assert_eq!(info.ahead, 2);
        assert_eq!(info.behind, 1);
        assert_eq!(info.dirty_count, 2);
    }

    #[tokio::test]
    async fn git_status_for_explicit_vault_path_inspects_target_without_switching_active_vault() {
        use tempfile::TempDir;

        let non_git_dir = TempDir::new().unwrap();
        let repo_dir = TempDir::new().unwrap();
        let file_path = non_git_dir.path().join("plain.md");
        std::fs::write(&file_path, "# Plain\n").unwrap();

        // Missing active vault and no explicit path -> NO_VAULT.
        let err_no_vault = git_status_for_vault_path(None, None).await.unwrap_err();
        assert_eq!(err_no_vault.code, "NO_VAULT");

        // Explicit non-git directory works even with no active vault.
        let non_git_status = git_status_for_vault_path(
            Some(non_git_dir.path().to_string_lossy().into_owned()),
            None,
        )
        .await
        .unwrap();
        assert!(!non_git_status.is_repo);
        assert_eq!(non_git_status.dirty_count, 0);

        // Explicit non-existent directory -> NOT_FOUND.
        let missing_path = non_git_dir
            .path()
            .join("missing-vault")
            .to_string_lossy()
            .into_owned();
        let err_missing = git_status_for_vault_path(Some(missing_path), None)
            .await
            .unwrap_err();
        assert_eq!(err_missing.code, "NOT_FOUND");

        // Explicit file path -> NOT_A_DIRECTORY.
        let err_file = git_status_for_vault_path(
            Some(file_path.to_string_lossy().into_owned()),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err_file.code, "NOT_A_DIRECTORY");

        // Initialize a real git repo in repo_dir while active_root points to non_git_dir.
        let init_out = run_git(repo_dir.path(), &["init"]).await.unwrap();
        assert!(init_out.status.success(), "git init should succeed");
        std::fs::write(repo_dir.path().join("README.md"), "# Repo\n").unwrap();

        let repo_status = git_status_for_vault_path(
            Some(repo_dir.path().to_string_lossy().into_owned()),
            Some(non_git_dir.path().to_path_buf()),
        )
        .await
        .unwrap();
        assert!(repo_status.is_repo);
        assert_eq!(repo_status.dirty_count, 1);

        // Falling back to active_root when vault_path is None inspects active_root.
        let fallback_status =
            git_status_for_vault_path(None, Some(non_git_dir.path().to_path_buf()))
                .await
                .unwrap();
        assert!(!fallback_status.is_repo);
    }
}
