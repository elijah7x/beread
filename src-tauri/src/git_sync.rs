//! Lightweight local Git status and sync commands for BeRead vaults.
//!
//! Invokes the user's resolved `git` CLI in `vault_root` with
//! `GIT_TERMINAL_PROMPT=0` so background sync never hangs on interactive prompts.

use crate::agent_bridge::{build_joined_path_env, find_executable};
use crate::fs::VaultState;
use crate::CommandError;
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Output, Stdio};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::State;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const GIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

struct CachedGitEnv {
    git_bin: PathBuf,
    joined_path: String,
}

static GIT_ENV_CACHE: OnceLock<CachedGitEnv> = OnceLock::new();
static DIRECT_GIT_BIN: OnceLock<Option<PathBuf>> = OnceLock::new();
static FALLBACK_GIT_PATH: OnceLock<String> = OnceLock::new();

const SYSTEM_GIT: &str = "/usr/bin/git";

/// Whether `/usr/bin/git` can run. On a Mac without Xcode or the command line tools it is only a
/// placeholder that shows Apple's install prompt, so opening a vault must never launch it there.
fn system_git_is_usable() -> bool {
    static USABLE: OnceLock<bool> = OnceLock::new();
    *USABLE.get_or_init(|| {
        if !cfg!(target_os = "macos") {
            return true;
        }
        // Unlike git, `xcode-select -p` fails quietly when no developer tools are installed.
        std::process::Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|output| output.status.success())
            .is_some_and(|output| {
                developer_dir_has_git(String::from_utf8_lossy(&output.stdout).trim())
            })
    })
}

fn developer_dir_has_git(developer_dir: &str) -> bool {
    let dir = Path::new(developer_dir);
    dir.is_absolute() && dir != Path::new("/") && dir.join("usr/bin/git").is_file()
}

fn is_unusable_system_git(path: &Path, system_git_usable: bool) -> bool {
    path == Path::new(SYSTEM_GIT) && !system_git_usable
}

fn direct_git_bin() -> Option<&'static Path> {
    DIRECT_GIT_BIN
        .get_or_init(|| {
            [SYSTEM_GIT, "/opt/homebrew/bin/git", "/usr/local/bin/git"]
                .into_iter()
                .map(PathBuf::from)
                .find(|p| p.is_file() && !is_unusable_system_git(p, system_git_is_usable()))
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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

fn git_timeout_label(args: &[&str]) -> String {
    let mut iter = args.iter().copied();
    while let Some(arg) = iter.next() {
        if matches!(arg, "-c" | "-C" | "--git-dir" | "--work-tree") {
            let _ = iter.next();
            continue;
        }
        if !arg.starts_with('-') {
            return format!("git {arg}");
        }
    }
    "git command".to_string()
}

async fn build_git_command(
    cwd: &Path,
    args: &[&str],
    force_c_locale: bool,
) -> Result<Command, CommandError> {
    let (git_bin, joined_path): (&Path, &str) = if let Some(bin) = direct_git_bin() {
        (bin, fallback_git_path())
    } else {
        let git_env = resolved_git_env().await;
        // A bare name would be looked up on PATH and could still reach the placeholder.
        if !git_env.git_bin.is_absolute()
            || is_unusable_system_git(&git_env.git_bin, system_git_is_usable())
        {
            return Err(CommandError::new(
                "GIT_NOT_FOUND",
                "git CLI executable was not found in PATH",
            ));
        }
        (git_env.git_bin.as_path(), git_env.joined_path.as_str())
    };

    let mut cmd = Command::new(git_bin);
    cmd.current_dir(cwd)
        .env("PATH", joined_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_SSH_COMMAND")
        .env_remove("GIT_CONFIG_PARAMETERS");
    if force_c_locale {
        cmd.env("LC_ALL", "C");
    }
    cmd.args([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgsign=false",
    ])
    .args(args)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(unix)]
    cmd.as_std_mut().process_group(0);
    Ok(cmd)
}

async fn run_git_command(
    cwd: &Path,
    args: &[&str],
    force_c_locale: bool,
    timeout: Option<Duration>,
) -> Result<Output, CommandError> {
    let mut cmd = build_git_command(cwd, args, force_c_locale).await?;
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CommandError::new("GIT_NOT_FOUND", "git CLI executable was not found in PATH")
        } else {
            CommandError::io("Failed to execute git command", e)
        }
    })?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let wait_fut = async {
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
    };

    let res = match timeout {
        Some(limit) => {
            let timed = tokio::time::timeout(limit, wait_fut).await;
            match timed {
                Ok(res) => res,
                Err(_) => {
                    drop(stdout_pipe);
                    drop(stderr_pipe);
                    #[cfg(unix)]
                    if let Some(pid) = child.id() {
                        // SAFETY: `pid` is the leader of the dedicated process group created via `process_group(0)`.
                        unsafe {
                            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                        }
                    }
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    let timeout_label = git_timeout_label(args);
                    return Err(CommandError::new(
                        "GIT_TIMEOUT",
                        format!(
                            "{timeout_label} timed out after {} seconds",
                            limit.as_secs()
                        ),
                    ));
                }
            }
        }
        None => wait_fut.await,
    };

    res.map_err(|e| CommandError::io("Failed to wait for git command", e))
}

async fn run_git(cwd: &Path, args: &[&str]) -> Result<Output, CommandError> {
    run_git_command(cwd, args, false, Some(GIT_COMMAND_TIMEOUT)).await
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
    if !has_git_ancestor(vault_root) {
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
    if !has_git_ancestor(root) {
        return Ok(GitStatusInfo::default());
    }
    let output = run_git_command(
        root,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
            "--",
            ".",
        ],
        true,
        Some(GIT_COMMAND_TIMEOUT),
    )
    .await?;
    if !output.status.success() {
        if is_not_git_repo_status_error(&output) {
            return Ok(GitStatusInfo::default());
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

/// Settings inspects and syncs any vault the user has added, so an explicit path
/// does not have to be the open vault. Without a path, the open vault is used.
fn resolve_git_root(
    vault: &VaultState,
    vault_path: Option<&str>,
) -> Result<PathBuf, CommandError> {
    let Some(raw) = vault_path.map(str::trim).filter(|s| !s.is_empty()) else {
        return crate::fs::require_active_vault_root(vault, None);
    };
    let canon = std::fs::canonicalize(raw).map_err(|e| {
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
}

async fn git_status_for_vault(
    vault: &VaultState,
    vault_path: Option<&str>,
) -> Result<GitStatusInfo, CommandError> {
    let root = resolve_git_root(vault, vault_path)?;
    git_status_in_root(&root).await
}

#[tauri::command]
pub async fn git_status(
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<GitStatusInfo, CommandError> {
    git_status_for_vault(&vault, vault_path.as_deref()).await
}

struct VaultGitScope {
    repo_root: PathBuf,
    git_dir: PathBuf,
    /// Pathspec relative to `repo_root` (`"."` when the vault is the repository root).
    pathspec: String,
}

fn relative_pathspec_from_paths(repo_root: &Path, vault_root: &Path) -> Option<String> {
    let rel = vault_root.strip_prefix(repo_root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        Some(".".to_string())
    } else {
        Some(parts.join("/"))
    }
}

fn normalize_git_prefix_pathspec(raw_prefix: &str) -> String {
    let trimmed = raw_prefix
        .trim_end_matches(&['\r', '\n'][..])
        .trim_end_matches('/');
    if trimmed.is_empty() {
        ".".to_string()
    } else {
        trimmed.to_string()
    }
}

async fn resolve_vault_git_scope(vault_root: &Path) -> Result<Option<VaultGitScope>, CommandError> {
    if !is_inside_work_tree(vault_root).await? {
        return Ok(None);
    }

    let toplevel_out = run_git(vault_root, &["rev-parse", "--show-toplevel"]).await?;
    if !toplevel_out.status.success() {
        return Err(CommandError::new(
            "GIT_STATUS_FAILED",
            format_git_failure(&toplevel_out, "git rev-parse --show-toplevel failed"),
        ));
    }
    let toplevel_str = String::from_utf8_lossy(&toplevel_out.stdout);
    let toplevel_trimmed = toplevel_str.trim_end_matches(&['\r', '\n'][..]);
    if toplevel_trimmed.is_empty() {
        return Err(CommandError::new(
            "GIT_STATUS_FAILED",
            "git rev-parse --show-toplevel returned an empty path",
        ));
    }
    let raw_repo_root = PathBuf::from(toplevel_trimmed);
    let repo_root = std::fs::canonicalize(&raw_repo_root).unwrap_or(raw_repo_root);
    let canon_vault =
        std::fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());

    let pathspec = if let Some(rel) = relative_pathspec_from_paths(&repo_root, &canon_vault) {
        rel
    } else {
        let prefix_out = run_git(vault_root, &["rev-parse", "--show-prefix"]).await?;
        if !prefix_out.status.success() {
            return Err(CommandError::new(
                "GIT_STATUS_FAILED",
                format_git_failure(&prefix_out, "git rev-parse --show-prefix failed"),
            ));
        }
        let prefix_str = String::from_utf8_lossy(&prefix_out.stdout);
        normalize_git_prefix_pathspec(&prefix_str)
    };

    let git_dir = match run_git(vault_root, &["rev-parse", "--git-dir"]).await {
        Ok(out) if out.status.success() => {
            let raw = String::from_utf8_lossy(&out.stdout);
            let trimmed = raw.trim_end_matches(&['\r', '\n'][..]);
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                p
            } else {
                vault_root.join(p)
            }
        }
        _ => repo_root.join(".git"),
    };

    Ok(Some(VaultGitScope {
        repo_root,
        git_dir,
        pathspec,
    }))
}

async fn list_conflicted_files(repo_root: &Path) -> Vec<String> {
    let Ok(out) = run_git(repo_root, &["diff", "--name-only", "--diff-filter=U"]).await else {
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

fn has_in_progress_conflict_state(git_dir: &Path) -> bool {
    git_dir.join("MERGE_HEAD").exists()
        || git_dir.join("rebase-merge").exists()
        || git_dir.join("rebase-apply").exists()
}

fn has_post_pull_conflict_output(stdout: &str, stderr: &str) -> bool {
    stderr.contains("Applying autostash resulted in conflicts")
        || stdout.contains("Applying autostash resulted in conflicts")
        || stderr.contains("CONFLICT")
        || stdout
            .lines()
            .any(|line| line.starts_with("CONFLICT ") || line.starts_with("CONFLICT("))
}

async fn git_sync_inner(
    message: Option<String>,
    root: &Path,
) -> Result<GitSyncResult, CommandError> {
    let Some(scope) = resolve_vault_git_scope(root).await? else {
        return Err(CommandError::new(
            "NOT_A_GIT_REPO",
            "Target vault is not a Git repository",
        ));
    };

    let existing_conflicts = list_conflicted_files(&scope.repo_root).await;
    if !existing_conflicts.is_empty() || has_in_progress_conflict_state(&scope.git_dir) {
        let detail = if existing_conflicts.is_empty() {
            "A merge or rebase is already in progress".to_string()
        } else {
            format!("Unresolved conflicts in: {}", existing_conflicts.join(", "))
        };
        return Err(CommandError::new("GIT_CONFLICT", detail));
    }

    let mut add_args = vec!["add", "-A", "--", &scope.pathspec];
    add_args.extend_from_slice(&[
        ":(exclude).beread",
        ":(exclude).beread/**",
        ":(exclude,glob)**/.beread",
        ":(exclude,glob)**/.beread/**",
    ]);
    let add_out = run_git(&scope.repo_root, &add_args).await?;
    if !add_out.status.success() {
        return Err(CommandError::new(
            "GIT_ADD_FAILED",
            format_git_failure(&add_out, "git add failed"),
        ));
    }

    let mut staged_args = vec![
        "--no-optional-locks",
        "diff",
        "--cached",
        "--name-only",
        "--",
        &scope.pathspec,
    ];
    staged_args.extend_from_slice(&[
        ":(exclude).beread",
        ":(exclude).beread/**",
        ":(exclude,glob)**/.beread",
        ":(exclude,glob)**/.beread/**",
    ]);
    let staged_out = run_git(&scope.repo_root, &staged_args).await?;
    if !staged_out.status.success() {
        return Err(CommandError::new(
            "GIT_STATUS_FAILED",
            format_git_failure(&staged_out, "git diff --cached failed"),
        ));
    }
    let has_staged_in_vault = !String::from_utf8_lossy(&staged_out.stdout).trim().is_empty();

    let mut committed = false;
    if has_staged_in_vault {
        let commit_msg = message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "BeRead: sync vault notes".to_string());

        let mut commit_args = vec!["commit", "-m", &commit_msg, "--", &scope.pathspec];
        commit_args.extend_from_slice(&[
            ":(exclude).beread",
            ":(exclude).beread/**",
            ":(exclude,glob)**/.beread",
            ":(exclude,glob)**/.beread/**",
        ]);
        let commit_out = run_git(&scope.repo_root, &commit_args).await?;
        if !commit_out.status.success() {
            return Err(CommandError::new(
                "GIT_COMMIT_FAILED",
                format_git_failure(&commit_out, "git commit failed"),
            ));
        }
        committed = true;
    }

    let upstream_out = run_git(
        &scope.repo_root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .await?;
    let has_upstream = upstream_out.status.success();

    let mut pulled = false;
    let mut pushed = false;

    if has_upstream {
        let pull_out = run_git(&scope.repo_root, &["pull", "--rebase", "--autostash"]).await?;
        let pull_detail = format_git_failure(&pull_out, "git pull --rebase failed");
        if !pull_out.status.success() {
            let conflicts = list_conflicted_files(&scope.repo_root).await;
            let looks_like_conflict = !conflicts.is_empty()
                || has_in_progress_conflict_state(&scope.git_dir)
                || pull_detail.contains("CONFLICT")
                || pull_detail.contains("could not apply");

            if looks_like_conflict {
                let conflict_msg = if conflicts.is_empty() {
                    format!("Rebase conflict during pull: {pull_detail}")
                } else {
                    format!(
                        "Rebase conflict in {}: {pull_detail}",
                        conflicts.join(", ")
                    )
                };
                return Err(CommandError::new("GIT_CONFLICT", conflict_msg));
            }
            return Err(CommandError::new("GIT_PULL_FAILED", pull_detail));
        }

        let post_pull_conflicts = list_conflicted_files(&scope.repo_root).await;
        let pull_stdout = String::from_utf8_lossy(&pull_out.stdout);
        let pull_stderr = String::from_utf8_lossy(&pull_out.stderr);
        if !post_pull_conflicts.is_empty()
            || has_in_progress_conflict_state(&scope.git_dir)
            || has_post_pull_conflict_output(&pull_stdout, &pull_stderr)
        {
            let conflict_msg = if post_pull_conflicts.is_empty() {
                format!(
                    "Autostash conflict after pull; resolve conflicts before pushing: {pull_detail}"
                )
            } else {
                format!(
                    "Autostash conflict in {} after pull; resolve conflicts before pushing: {pull_detail}",
                    post_pull_conflicts.join(", ")
                )
            };
            return Err(CommandError::new("GIT_CONFLICT", conflict_msg));
        }
        pulled = true;

        let push_out = run_git(&scope.repo_root, &["push"]).await?;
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

async fn git_sync_for_vault(
    vault: &VaultState,
    message: Option<String>,
    vault_path: Option<&str>,
) -> Result<GitSyncResult, CommandError> {
    let root = resolve_git_root(vault, vault_path).map_err(|err| {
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

#[tauri::command]
pub async fn git_sync(
    message: Option<String>,
    vault_path: Option<String>,
    vault: State<'_, VaultState>,
) -> Result<GitSyncResult, CommandError> {
    git_sync_for_vault(&vault, message, vault_path.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholder_system_git_is_never_selected() {
        assert!(is_unusable_system_git(Path::new("/usr/bin/git"), false));
        assert!(!is_unusable_system_git(Path::new("/usr/bin/git"), true));
        assert!(!is_unusable_system_git(Path::new("/opt/homebrew/bin/git"), false));

        assert!(!developer_dir_has_git(""));
        assert!(!developer_dir_has_git("/"));
        let dir = std::env::temp_dir().join(format!("beread-devdir-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("usr/bin")).unwrap();
        assert!(!developer_dir_has_git(dir.to_str().unwrap()));
        std::fs::write(dir.join("usr/bin/git"), b"").unwrap();
        assert!(developer_dir_has_git(dir.to_str().unwrap()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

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
    async fn git_commands_accept_another_vault_without_switching_the_open_one() {
        use tempfile::TempDir;

        let open_vault = TempDir::new().unwrap();
        let other_repo = TempDir::new().unwrap();
        let note = open_vault.path().join("plain.md");
        std::fs::write(&note, "# Plain\n").unwrap();
        let other_str = other_repo.path().to_string_lossy().into_owned();

        let vault = VaultState::default();
        assert!(git_status_for_vault(&vault, None).await.is_err());

        vault
            .set_root(std::fs::canonicalize(open_vault.path()).unwrap())
            .unwrap();
        assert!(!git_status_for_vault(&vault, None).await.unwrap().is_repo);

        for args in [
            &["init"][..],
            &["config", "user.name", "BeRead Test"][..],
            &["config", "user.email", "test@example.com"][..],
            &["config", "commit.gpgsign", "false"][..],
        ] {
            assert!(run_git(other_repo.path(), args).await.unwrap().status.success());
        }
        std::fs::write(other_repo.path().join("README.md"), "# Repo\n").unwrap();

        let status = git_status_for_vault(&vault, Some(&other_str)).await.unwrap();
        assert!(status.is_repo);
        assert_eq!(status.dirty_count, 1);
        let synced = git_sync_for_vault(&vault, None, Some(&other_str)).await.unwrap();
        assert!(synced.committed);

        let missing = open_vault.path().join("missing").to_string_lossy().into_owned();
        let err = git_status_for_vault(&vault, Some(&missing)).await.unwrap_err();
        assert_eq!(err.code, "NOT_FOUND");
        let err = git_status_for_vault(&vault, Some(&note.to_string_lossy()))
            .await
            .unwrap_err();
        assert_eq!(err.code, "NOT_A_DIRECTORY");
    }

    #[tokio::test]
    async fn git_sync_in_nested_vault_only_stages_and_commits_vault_files() {
        use tempfile::TempDir;

        let repo_dir = TempDir::new().unwrap();
        let repo_root = std::fs::canonicalize(repo_dir.path()).unwrap();
        let vault_dir = repo_root.join("notes").join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();

        for args in [
            &["init"][..],
            &["config", "user.name", "BeRead Test"][..],
            &["config", "user.email", "test@example.com"][..],
            &["config", "commit.gpgsign", "false"][..],
        ] {
            let out = run_git(&repo_root, args).await.unwrap();
            assert!(out.status.success(), "git {args:?} should succeed");
        }

        std::fs::write(repo_root.join("outside.txt"), "outside v1\n").unwrap();
        std::fs::write(vault_dir.join("note.md"), "# Vault v1\n").unwrap();
        assert!(run_git(&repo_root, &["add", "-A"]).await.unwrap().status.success());
        assert!(
            run_git(&repo_root, &["commit", "-m", "initial"])
                .await
                .unwrap()
                .status
                .success()
        );

        // Modify outside files (unstaged, untracked, and pre-staged) plus vault files.
        std::fs::write(repo_root.join("outside.txt"), "outside v2\n").unwrap();
        std::fs::write(repo_root.join("outside-untracked.txt"), "untracked\n").unwrap();
        std::fs::write(repo_root.join("outside-staged.txt"), "staged\n").unwrap();
        assert!(
            run_git(&repo_root, &["add", "--", "outside-staged.txt"])
                .await
                .unwrap()
                .status
                .success()
        );

        std::fs::write(vault_dir.join("note.md"), "# Vault v2\n").unwrap();
        std::fs::write(vault_dir.join("new.md"), "# New\n").unwrap();

        let vault_status = git_status_in_root(&vault_dir).await.unwrap();
        assert!(vault_status.is_repo);
        assert_eq!(vault_status.dirty_count, 2);

        let sync = git_sync_inner(Some("sync vault only".to_string()), &vault_dir)
            .await
            .unwrap();
        assert!(sync.committed);
        assert!(!sync.pulled);
        assert!(!sync.pushed);

        // HEAD commit must contain only vault files.
        let show_out = run_git(&repo_root, &["show", "--name-only", "--pretty=format:", "HEAD"])
            .await
            .unwrap();
        assert!(show_out.status.success());
        let mut committed_files: Vec<String> = String::from_utf8_lossy(&show_out.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        committed_files.sort();
        assert_eq!(
            committed_files,
            vec![
                "notes/vault/new.md".to_string(),
                "notes/vault/note.md".to_string(),
            ]
        );

        // Outside files must remain untouched in working tree and index.
        let status_out = run_git(&repo_root, &["status", "--porcelain"]).await.unwrap();
        assert!(status_out.status.success());
        let status_text = String::from_utf8_lossy(&status_out.stdout);
        assert!(status_text.contains("outside.txt"));
        assert!(status_text.contains("outside-untracked.txt"));
        assert!(status_text.contains("A  outside-staged.txt"));
        assert!(!status_text.contains("notes/vault/"));

        // A second sync with only outside changes (including staged) must not commit.
        let noop = git_sync_inner(Some("should not commit".to_string()), &vault_dir)
            .await
            .unwrap();
        assert!(!noop.committed);
    }

    #[tokio::test]
    async fn git_subprocess_times_out_and_is_killed() {
        assert_eq!(GIT_COMMAND_TIMEOUT, Duration::from_secs(60));

        #[cfg(unix)]
        {
            use std::time::Instant;
            use tempfile::TempDir;

            let dir = TempDir::new().unwrap();
            let started = Instant::now();
            let err = run_git_command(
                dir.path(),
                &["-c", "alias.hang=!sleep 10", "hang"],
                false,
                Some(Duration::from_millis(150)),
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "GIT_TIMEOUT");
            assert!(err.message.contains("git hang timed out"));
            assert!(started.elapsed() < Duration::from_secs(5));
        }
    }

    #[test]
    fn detects_post_pull_autostash_conflict_output() {
        assert!(has_post_pull_conflict_output(
            "",
            "Applying autostash resulted in conflicts.\nYour changes are safe in the stash."
        ));
        assert!(has_post_pull_conflict_output(
            "CONFLICT (content): Merge conflict in notes/a.md\n",
            ""
        ));
        assert!(has_post_pull_conflict_output(
            "",
            "Auto-merging notes/a.md\nCONFLICT (content): Merge conflict in notes/a.md"
        ));
        assert!(!has_post_pull_conflict_output(
            " CONFLICT.md | 1 +\n 1 file changed, 1 insertion(+)\n",
            "Successfully rebased and updated refs/heads/main."
        ));
    }

    #[tokio::test]
    async fn git_sync_excludes_beread_and_disables_repo_hooks() {
        use tempfile::TempDir;

        let repo_dir = TempDir::new().unwrap();
        let repo_root = std::fs::canonicalize(repo_dir.path()).unwrap();

        for args in [
            &["init"][..],
            &["config", "user.name", "BeRead Test"][..],
            &["config", "user.email", "test@example.com"][..],
        ] {
            assert!(run_git(&repo_root, args).await.unwrap().status.success());
        }

        // Install a failing pre-commit hook to prove core.hooksPath=/dev/null disables hooks.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let hook_path = repo_root.join(".git/hooks/pre-commit");
            std::fs::create_dir_all(hook_path.parent().unwrap()).unwrap();
            std::fs::write(&hook_path, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(&hook_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        std::fs::create_dir_all(repo_root.join(".beread/snapshots")).unwrap();
        std::fs::write(repo_root.join(".beread/snapshots/secret.md"), "private\n").unwrap();
        std::fs::create_dir_all(repo_root.join("nested/.beread")).unwrap();
        std::fs::write(repo_root.join("nested/.beread/local.json"), "{}\n").unwrap();
        std::fs::write(repo_root.join("note.md"), "# Public note\n").unwrap();

        let sync = git_sync_inner(Some("initial sync".to_string()), &repo_root)
            .await
            .unwrap();
        assert!(sync.committed);

        let show_out = run_git(&repo_root, &["show", "--name-only", "--pretty=format:", "HEAD"])
            .await
            .unwrap();
        assert!(show_out.status.success());
        let committed_files: Vec<String> = String::from_utf8_lossy(&show_out.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        assert_eq!(committed_files, vec!["note.md".to_string()]);

        // Force-stage a .beread file (simulating a previously staged or tracked .beread file).
        std::fs::write(repo_root.join(".beread/staged.md"), "staged secret\n").unwrap();
        assert!(run_git(&repo_root, &["add", "-f", ".beread/staged.md"])
            .await
            .unwrap()
            .status
            .success());
        assert!(run_git(&repo_root, &["add", "-f", "nested/.beread/local.json"])
            .await
            .unwrap()
            .status
            .success());

        // When only .beread files are staged, sync must not create a commit.
        let noop_sync = git_sync_inner(Some("should not commit beread".to_string()), &repo_root)
            .await
            .unwrap();
        assert!(!noop_sync.committed);

        // When a real note is also modified, sync commits only the note and excludes staged .beread files.
        std::fs::write(repo_root.join("note.md"), "# Public note v2\n").unwrap();
        let next_sync = git_sync_inner(Some("update note only".to_string()), &repo_root)
            .await
            .unwrap();
        assert!(next_sync.committed);

        let show_next = run_git(&repo_root, &["show", "--name-only", "--pretty=format:", "HEAD"])
            .await
            .unwrap();
        assert!(show_next.status.success());
        let next_committed: Vec<String> = String::from_utf8_lossy(&show_next.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        assert_eq!(next_committed, vec!["note.md".to_string()]);

        // Even if a .beread file was already tracked in Git history and later modified,
        // syncing another note must not commit the .beread modification.
        assert!(run_git(&repo_root, &["commit", "-m", "manual track beread", "--", ".beread/staged.md"])
            .await
            .unwrap()
            .status
            .success());
        std::fs::write(repo_root.join(".beread/staged.md"), "staged secret v2\n").unwrap();
        std::fs::write(repo_root.join("note.md"), "# Public note v3\n").unwrap();

        let tracked_sync = git_sync_inner(Some("update note with tracked beread".to_string()), &repo_root)
            .await
            .unwrap();
        assert!(tracked_sync.committed);

        let show_tracked = run_git(&repo_root, &["show", "--name-only", "--pretty=format:", "HEAD"])
            .await
            .unwrap();
        assert!(show_tracked.status.success());
        let tracked_committed: Vec<String> = String::from_utf8_lossy(&show_tracked.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        assert_eq!(tracked_committed, vec!["note.md".to_string()]);
    }
}
