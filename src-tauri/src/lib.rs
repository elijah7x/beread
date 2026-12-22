//! BeRead Tauri 2 backend composition root.
//!
//! Wires Vault-sandboxed filesystem commands, debounced FSEvents watching with
//! self-write suppression, pre-AI-turn snapshots & block diffs, and the
//! provider-neutral CLI/ACP agent bridge.

mod agent_bridge;
mod builtin_agent;
mod chat_sessions;
mod fs;
mod git_sync;
mod logging;
mod proxy_rules;
pub mod s3_crypto;
mod s3_sync;
mod snapshots;
mod updater;
mod watcher;

use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{Emitter, Manager};

/// Structured IPC error returned by all BeRead Tauri commands.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn io(context: &str, err: std::io::Error) -> Self {
        Self::new("IO_ERROR", format!("{context}: {err}"))
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for CommandError {}

#[cfg(target_os = "macos")]
mod macos_traffic_lights {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSAutoresizingMaskOptions, NSColor, NSVisualEffectBlendingMode, NSVisualEffectMaterial,
        NSVisualEffectState, NSVisualEffectView, NSWindow, NSWindowButton,
        NSWindowDidBecomeKeyNotification, NSWindowDidChangeBackingPropertiesNotification,
        NSWindowDidChangeScreenNotification, NSWindowDidDeminiaturizeNotification,
        NSWindowDidEndLiveResizeNotification, NSWindowDidExitFullScreenNotification,
        NSWindowDidResignKeyNotification, NSWindowOrderingMode, NSWindowStyleMask,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSNotificationName};
    use std::ptr::NonNull;
    use tauri::WebviewWindow;

    // Match Tivano's traffic light geometry: close button top-left at (26, 24) pt
    // relative to the window content area (center y = 31 pt aligns with the sidebar
    // tray top row: tray top 8 pt + row height 46 pt / 2).
    const TARGET_LEFT: f64 = 26.0;
    const TARGET_TOP: f64 = 24.0;
    const CONTAINER_BOTTOM_PAD: f64 = 8.0;

    fn with_main_thread_ns_window(window: &WebviewWindow, f: fn(MainThreadMarker, &NSWindow)) {
        let Some(mtm) = MainThreadMarker::new() else {
            let win = window.clone();
            let _ = window.run_on_main_thread(move || with_main_thread_ns_window(&win, f));
            return;
        };
        let Ok(raw_ns_window) = window.ns_window() else {
            return;
        };
        if raw_ns_window.is_null() {
            return;
        }
        // SAFETY: `raw_ns_window` is a valid `NSWindow` pointer owned by Tauri,
        // and we verified above that we are executing on the main thread.
        let ns_window = unsafe { &*(raw_ns_window as *const NSWindow) };
        f(mtm, ns_window);
    }

    /// Configures a native behind-window material behind the WKWebView without
    /// changing `NSWindow.alphaValue`. Retains a 0.002 alpha window background so
    /// macOS WindowServer keeps hit-testing active and transparent areas do not
    /// pass mouse clicks through to the desktop.
    pub(crate) fn configure_transparency(window: &WebviewWindow) {
        with_main_thread_ns_window(window, |mtm, ns_window| {
            ns_window.setOpaque(false);
            ns_window.setHasShadow(true);
            let hit_test_clear = NSColor::colorWithSRGBRed_green_blue_alpha(1.0, 1.0, 1.0, 0.002);
            ns_window.setBackgroundColor(Some(&hit_test_clear));

            let Some(content_view) = ns_window.contentView() else {
                return;
            };
            content_view.setAutoresizesSubviews(true);

            let subviews = content_view.subviews();
            let existing_material = (0..subviews.count()).find_map(|index| {
                subviews
                    .objectAtIndex(index)
                    .downcast::<NSVisualEffectView>()
                    .ok()
            });
            let is_new_material = existing_material.is_none();
            let material_view = existing_material.unwrap_or_else(|| NSVisualEffectView::new(mtm));

            material_view.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
            material_view.setMaterial(NSVisualEffectMaterial::UnderWindowBackground);
            material_view.setState(NSVisualEffectState::FollowsWindowActiveState);
            material_view.setFrame(content_view.bounds());
            material_view.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );

            if is_new_material {
                content_view.addSubview_positioned_relativeTo(
                    &material_view,
                    NSWindowOrderingMode::Below,
                    None,
                );
            }
        });
    }

    /// Aligns the standard macOS traffic light buttons by measuring the actual
    /// `CloseButton` rect in window coordinates and translating all three buttons
    /// by the measured delta while preserving system default spacing.
    ///
    /// Runtime measurement is required because `tao 0.37`'s `inset_traffic_lights`
    /// only sets the titlebar container height (`button_height + y`) and leaves
    /// vertical button placement to AppKit, whose internal inset shifts across macOS
    /// versions (e.g., macOS 27). Because `tauri 2.12.7` does not expose a runtime
    /// `set_traffic_light_position` API on `WebviewWindow`/`Window`, we position via
    /// AppKit directly and re-apply on resize and fullscreen exit.
    pub(crate) fn align_window(window: &WebviewWindow) {
        with_main_thread_ns_window(window, |_, ns_window| apply(ns_window));
    }

    pub(crate) fn install_observers(window: &WebviewWindow) {
        with_main_thread_ns_window(window, |_, ns_window| {
            // SAFETY: Valid `NSWindow` pointer on the main thread; `NSNotificationCenter`
            // retains block observers for the lifetime of the main window.
            let center = NSNotificationCenter::defaultCenter();
            let notifications: [&'static NSNotificationName; 7] = unsafe {
                [
                    NSWindowDidEndLiveResizeNotification,
                    NSWindowDidExitFullScreenNotification,
                    NSWindowDidChangeBackingPropertiesNotification,
                    NSWindowDidBecomeKeyNotification,
                    NSWindowDidResignKeyNotification,
                    NSWindowDidDeminiaturizeNotification,
                    NSWindowDidChangeScreenNotification,
                ]
            };

            for name in notifications {
                let block: RcBlock<dyn Fn(NonNull<NSNotification>)> =
                    RcBlock::new(|notification: NonNull<NSNotification>| {
                        if MainThreadMarker::new().is_none() {
                            return;
                        }
                        // SAFETY: AppKit passes a valid `NSNotification` pointer to the block.
                        let notification = unsafe { notification.as_ref() };
                        if let Some(object) = notification.object() {
                            if let Some(win) = object.downcast_ref::<NSWindow>() {
                                apply(win);
                            }
                        }
                    });
                let ns_window_obj: &AnyObject = ns_window;
                // SAFETY: Observing standard AppKit window notifications scoped to
                // `ns_window`; `queue: None` delivers synchronously on the main thread.
                let _ = unsafe {
                    center.addObserverForName_object_queue_usingBlock(
                        Some(name),
                        Some(ns_window_obj),
                        None,
                        &block,
                    )
                };
            }
        });
    }

    fn apply(ns_window: &NSWindow) {
        // Leave native macOS fullscreen overlay titlebars untouched.
        if ns_window
            .styleMask()
            .contains(NSWindowStyleMask::FullScreen)
        {
            return;
        }

        let Some(close) = ns_window.standardWindowButton(NSWindowButton::CloseButton) else {
            return;
        };
        let Some(miniaturize) = ns_window.standardWindowButton(NSWindowButton::MiniaturizeButton)
        else {
            return;
        };
        let Some(zoom) = ns_window.standardWindowButton(NSWindowButton::ZoomButton) else {
            return;
        };
        let Some(content_view) = ns_window.contentView() else {
            return;
        };

        // SAFETY: Standard window buttons remain attached to `NSTitlebarView` ->
        // `NSTitlebarContainerView` while the window is live on the main thread.
        let Some(titlebar_view) = (unsafe { close.superview() }) else {
            return;
        };
        let Some(titlebar_container) = (unsafe { titlebar_view.superview() }) else {
            return;
        };

        // Ensure the titlebar container extends below the target button rect so the
        // buttons are never clipped and remain fully hit-testable.
        let close_h = close.frame().size.height;
        let window_h = ns_window.frame().size.height;
        let desired_container_h = TARGET_TOP + close_h + CONTAINER_BOTTOM_PAD;
        let desired_container_y = window_h - desired_container_h;
        let mut container_frame = titlebar_container.frame();
        if (container_frame.size.height - desired_container_h).abs() > 0.01
            || (container_frame.origin.y - desired_container_y).abs() > 0.01
        {
            container_frame.size.height = desired_container_h;
            container_frame.origin.y = desired_container_y;
            titlebar_container.setFrame(container_frame);
            titlebar_container.layoutSubtreeIfNeeded();
        }

        // Measure the close button's actual top-left in window coordinates.
        let close_frame = close.frame();
        let close_in_window = titlebar_view.convertRect_toView(close_frame, None);
        let content_h = content_view.frame().size.height;
        let actual_top = content_h - (close_in_window.origin.y + close_in_window.size.height);
        let actual_left = close_in_window.origin.x;

        if (actual_left - TARGET_LEFT).abs() <= 0.01 && (actual_top - TARGET_TOP).abs() <= 0.01 {
            return;
        }

        // Convert the target window rect back into `titlebar_view` coordinates
        // (automatically handling flipped/unflipped views and OS-specific insets),
        // then translate all three buttons by the same delta to preserve default spacing.
        let mut target_in_window = close_in_window;
        target_in_window.origin.x = TARGET_LEFT;
        target_in_window.origin.y = content_h - TARGET_TOP - close_in_window.size.height;
        let target_close_frame = titlebar_view.convertRect_fromView(target_in_window, None);
        let dx = target_close_frame.origin.x - close_frame.origin.x;
        let dy = target_close_frame.origin.y - close_frame.origin.y;

        for button in [&close, &miniaturize, &zoom] {
            let mut frame = button.frame();
            frame.origin.x += dx;
            frame.origin.y += dy;
            button.setFrameOrigin(frame.origin);
        }
        titlebar_view.updateTrackingAreas();
    }
}

pub const APP_OPEN_EXTERNAL_FILES_EVENT: &str = "app:open-external-files";
pub const APP_QUIT_REQUESTED_EVENT: &str = "app://quit-requested";
const QUIT_FALLBACK_TIMEOUT: Duration = Duration::from_secs(5);

/// Tracks the graceful quit handshake so the frontend can flush dirty tabs
/// before the process exits.
#[derive(Default)]
pub struct QuitState {
    pub confirmed: AtomicBool,
    pub active_request_id: AtomicU64,
    pub next_request_id: AtomicU64,
}

impl QuitState {
    fn is_confirmed(&self) -> bool {
        self.confirmed.load(Ordering::SeqCst)
    }

    fn confirm(&self) -> bool {
        self.active_request_id.store(0, Ordering::SeqCst);
        !self.confirmed.swap(true, Ordering::SeqCst)
    }

    fn claim_request(&self) -> Option<u64> {
        if self.is_confirmed() {
            return None;
        }
        let req_id = self.next_request_id.fetch_add(1, Ordering::SeqCst) + 1;
        self.active_request_id
            .compare_exchange(0, req_id, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| req_id)
    }

    fn cancel_request(&self) {
        self.active_request_id.store(0, Ordering::SeqCst);
    }

    fn confirm_if_active(&self, req_id: u64) -> bool {
        self.active_request_id
            .compare_exchange(req_id, 0, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
            && !self.confirmed.swap(true, Ordering::SeqCst)
    }
}

fn request_graceful_quit(app: &tauri::AppHandle, quit: &QuitState) {
    let Some(req_id) = quit.claim_request() else {
        return;
    };

    if let Some(window) = app.get_webview_window("main") {
        if let Err(err) = window.emit(APP_QUIT_REQUESTED_EVENT, ()) {
            log::warn!("Failed to emit {APP_QUIT_REQUESTED_EVENT}: {err}");
        }
    } else {
        if quit.confirm() {
            app.exit(0);
        }
        return;
    }

    let fallback_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(QUIT_FALLBACK_TIMEOUT).await;
        if let Some(quit_state) = fallback_app.try_state::<QuitState>() {
            if quit_state.confirm_if_active(req_id) {
                log::warn!("Quit handshake timed out after 5s with no frontend response; forcing exit");
                fallback_app.exit(0);
            }
        } else {
            fallback_app.exit(0);
        }
    });
}

#[tauri::command]
fn confirm_app_exit(app: tauri::AppHandle) {
    if let Some(quit) = app.try_state::<QuitState>() {
        let _ = quit.confirm();
    }
    app.exit(0);
}

#[tauri::command]
fn cancel_app_exit(app: tauri::AppHandle) {
    if let Some(quit) = app.try_state::<QuitState>() {
        quit.cancel_request();
    }
    log::info!("Quit cancelled by frontend due to unsaved changes or save conflict");
}

fn reveal_window_if_hidden(window: &tauri::WebviewWindow) {
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
        let _ = window.set_focus();
    }
    #[cfg(target_os = "macos")]
    macos_traffic_lights::align_window(window);
}

fn is_allowed_main_navigation_with_dev(url: &tauri::Url, allow_dev_server: bool) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        "http" if allow_dev_server => {
            matches!(url.host_str(), Some("localhost" | "127.0.0.1")) && url.port() == Some(1420)
        }
        _ => false,
    }
}

fn is_allowed_main_navigation(url: &tauri::Url) -> bool {
    is_allowed_main_navigation_with_dev(url, cfg!(debug_assertions))
}

fn parse_window_theme(mode: &str) -> Option<tauri::Theme> {
    match mode {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    }
}

#[tauri::command]
fn set_window_appearance(window: tauri::WebviewWindow, mode: String) -> Result<(), String> {
    window
        .set_theme(parse_window_theme(mode.trim()))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn app_window_ready(window: tauri::WebviewWindow) {
    if window.label() == "main" {
        reveal_window_if_hidden(&window);
    } else if let Some(main_window) = window.app_handle().get_webview_window("main") {
        reveal_window_if_hidden(&main_window);
    }
}

/// Holds canonical paths of Markdown files opened via startup CLI arguments or
/// macOS Finder "Open With" / double-click before the frontend is ready.
#[derive(Default)]
pub struct PendingOpenedFiles {
    paths: std::sync::Mutex<Vec<String>>,
}

impl PendingOpenedFiles {
    pub fn push_all(&self, new_paths: &[String]) {
        if new_paths.is_empty() {
            return;
        }
        if let Ok(mut list) = self.paths.lock() {
            for p in new_paths {
                if !list.contains(p) {
                    list.push(p.clone());
                }
            }
        }
    }

    pub fn take_all(&self) -> Vec<String> {
        if let Ok(mut list) = self.paths.lock() {
            std::mem::take(&mut *list)
        } else {
            Vec::new()
        }
    }
}

#[tauri::command]
fn take_pending_opened_files(
    pending: tauri::State<'_, PendingOpenedFiles>,
) -> Result<Vec<String>, CommandError> {
    Ok(pending.take_all())
}

fn collect_cli_file_candidates() -> Vec<std::path::PathBuf> {
    let cwd = std::env::current_dir().ok();
    std::env::args()
        .skip(1)
        .filter_map(|arg| {
            let trimmed = arg.trim();
            if trimmed.is_empty() || trimmed.starts_with('-') {
                return None;
            }
            if trimmed.starts_with("file://") {
                return tauri::Url::parse(trimmed).ok()?.to_file_path().ok();
            }
            let raw = std::path::PathBuf::from(trimmed);
            if raw.is_absolute() {
                Some(raw)
            } else {
                Some(match &cwd {
                    Some(base) => base.join(raw),
                    None => raw,
                })
            }
        })
        .collect()
}

fn authorize_and_dispatch_external_files<I>(app: &tauri::AppHandle, candidates: I)
where
    I: IntoIterator<Item = std::path::PathBuf>,
{
    let Some(external) = app.try_state::<fs::ExternalFileRegistry>() else {
        return;
    };
    let asset_scope = app.asset_protocol_scope();
    let mut opened = Vec::new();
    for candidate in candidates {
        let resolved_input = std::fs::canonicalize(&candidate).unwrap_or(candidate);
        let Some(path_str) = resolved_input.to_str() else {
            continue;
        };
        if let Ok(canon) = external.authorize(path_str) {
            if let Some(parent) = canon.parent() {
                if parent.parent().is_some() {
                    if let Err(err) = asset_scope.allow_directory(parent, true) {
                        log::warn!(
                            "Failed to allow external file parent in asset protocol scope: {err}"
                        );
                    }
                }
            }
            let canon_str = canon.to_string_lossy().into_owned();
            if !opened.contains(&canon_str) {
                opened.push(canon_str);
            }
        }
    }
    if !opened.is_empty() {
        if let Some(pending) = app.try_state::<PendingOpenedFiles>() {
            pending.push_all(&opened);
        }
        let _ = app.emit(APP_OPEN_EXTERNAL_FILES_EVENT, &opened);
    }
}

#[cfg(any(debug_assertions, feature = "perf-probe"))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfConfig {
    pub open_path: String,
    pub out_path: String,
}

#[cfg(any(debug_assertions, feature = "perf-probe"))]
#[tauri::command]
fn perf_config() -> Option<PerfConfig> {
    let open_path = std::env::var("BEREAD_PERF_OPEN")
        .ok()
        .filter(|v| !v.is_empty())?;
    let out_path = std::env::var("BEREAD_PERF_OUT")
        .ok()
        .filter(|v| !v.is_empty())?;
    Some(PerfConfig {
        open_path,
        out_path,
    })
}

#[cfg(any(debug_assertions, feature = "perf-probe"))]
#[tauri::command]
async fn perf_report(app: tauri::AppHandle, json: String) -> Result<(), CommandError> {
    let out_path = std::env::var("BEREAD_PERF_OUT")
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| CommandError::new("PERF_NOT_CONFIGURED", "BEREAD_PERF_OUT is not set"))?;
    tokio::task::spawn_blocking(move || -> Result<(), CommandError> {
        let path = std::path::Path::new(&out_path);
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| CommandError::io("Failed to create perf output directory", e))?;
            }
        }
        std::fs::write(path, json.as_bytes())
            .map_err(|e| CommandError::io("Failed to write perf report", e))?;
        Ok(())
    })
    .await
    .map_err(|e| {
        CommandError::new("TASK_ERROR", format!("Blocking perf report task failed: {e}"))
    })??;
    app.exit(0);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let log_state = logging::init();
    log::info!("BeRead v{} starting up", env!("CARGO_PKG_VERSION"));

    let suppression = watcher::SuppressionRegistry::default();
    let ai_providers = builtin_agent::AiProvidersStore::default();
    let agent_bridge_state = agent_bridge::AgentBridgeState::new(ai_providers.clone());

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(log_state)
        .manage(updater::UpdaterState::new())
        .manage(fs::VaultState::default())
        .manage(fs::ExternalFileRegistry::default())
        .manage(PendingOpenedFiles::default())
        .manage(QuitState::default())
        .manage(suppression)
        .manage(watcher::WatcherManager::default())
        .manage(snapshots::SnapshotStore::default())
        .manage(ai_providers)
        .manage(agent_bridge_state)
        .manage(s3_sync::S3SyncManager::default())
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app_handle = window.app_handle();
                if let Some(quit) = app_handle.try_state::<QuitState>() {
                    if !quit.is_confirmed() {
                        api.prevent_close();
                        request_graceful_quit(app_handle, quit.inner());
                    }
                }
            }
        })
        .setup(|app| {
            let window = if let Some(existing) = app.get_webview_window("main") {
                existing
            } else {
                let win_cfg = app.config().app.windows.first().ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "Missing main window configuration",
                    )
                })?;
                tauri::WebviewWindowBuilder::from_config(app.handle(), win_cfg)?
                    .on_navigation(|url| {
                        let allowed = is_allowed_main_navigation(url);
                        if !allowed {
                            log::warn!(
                                "Blocked unexpected main window navigation (scheme={})",
                                url.scheme()
                            );
                        }
                        allowed
                    })
                    .build()?
            };
            #[cfg(target_os = "macos")]
            {
                macos_traffic_lights::configure_transparency(&window);
                macos_traffic_lights::align_window(&window);
                macos_traffic_lights::install_observers(&window);
            }
            reveal_window_if_hidden(&window);

            let app_data_dir = fs::resolve_app_data_dir(app.handle());
            let loose_assets_dir = app_data_dir.join("loose-assets");
            if let Err(err) = std::fs::create_dir_all(&loose_assets_dir) {
                log::warn!("Failed to prepare loose-assets directory: {err}");
            }
            if let Err(err) = app
                .asset_protocol_scope()
                .allow_directory(&loose_assets_dir, true)
            {
                log::warn!(
                    "Failed to allow loose-assets directory in asset protocol scope: {err}"
                );
            }
            if let Ok(canon_loose) = std::fs::canonicalize(&loose_assets_dir) {
                if canon_loose != loose_assets_dir {
                    if let Err(err) = app
                        .asset_protocol_scope()
                        .allow_directory(&canon_loose, true)
                    {
                        log::warn!(
                            "Failed to allow canonical loose-assets directory in asset protocol scope: {err}"
                        );
                    }
                }
            }
            if let Some(external) = app.try_state::<fs::ExternalFileRegistry>() {
                external.register_loose_assets_root(loose_assets_dir);
            }
            if let Some(ai_store) = app.try_state::<builtin_agent::AiProvidersStore>() {
                ai_store.set_app_data_dir(app_data_dir);
            }
            authorize_and_dispatch_external_files(app.handle(), collect_cli_file_candidates());
            if let Some(log_state) = app.try_state::<logging::LogState>() {
                logging::spawn_background_prune(log_state.inner());
            }
            updater::start_background_loop(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Filesystem & surgical byte-range edits
            fs::open_vault,
            fs::pick_local_vault_or_files,
            fs::inspect_vaults,
            fs::list_vault_tree,
            fs::list_vault_assets,
            fs::register_external_files,
            fs::unregister_external_file,
            fs::write_loose_asset,
            fs::read_vault_file,
            fs::read_vault_binary_base64,
            fs::write_vault_file,
            fs::write_vault_binary_file,
            fs::surgical_patch_file,
            fs::create_vault_file,
            fs::duplicate_vault_file,
            fs::stat_vault_file,
            fs::create_vault_folder,
            fs::rename_vault_entry,
            fs::delete_vault_entry,
            fs::delete_empty_vault_dir,
            fs::reveal_in_finder,
            fs::download_icloud_file,
            fs::search_vault,
            fs::export_html_document,
            fs::print_document,
            // Filesystem watcher
            watcher::start_watching,
            watcher::stop_watching,
            watcher::watch_external_files,
            // Pre-AI-turn snapshots & block-level diff/revert
            snapshots::capture_pre_turn_snapshot,
            snapshots::save_unsaved_backup,
            snapshots::compute_turn_diffs,
            snapshots::reject_block_diff,
            snapshots::accept_block_diff,
            snapshots::accept_all_block_diffs,
            snapshots::revert_ai_turn,
            snapshots::get_snapshot_storage_usage,
            snapshots::clear_snapshot_storage,
            snapshots::prune_vault_snapshots,
            // Provider-neutral AI agent bridge
            agent_bridge::probe_agent_providers,
            agent_bridge::start_agent_session,
            agent_bridge::send_agent_turn,
            agent_bridge::cancel_agent_turn,
            agent_bridge::respond_agent_permission,
            agent_bridge::stop_agent_session,
            // Builtin Markdown microkernel & custom ACP configuration
            builtin_agent::get_ai_providers_config,
            builtin_agent::save_builtin_ai_config,
            builtin_agent::test_builtin_ai_connection,
            builtin_agent::start_openrouter_pkce_login,
            builtin_agent::cancel_openrouter_pkce_login,
            builtin_agent::save_custom_acp_config,
            // Local Vault-scoped chat session persistence
            chat_sessions::load_vault_chat_sessions,
            chat_sessions::save_vault_chat_sessions,
            chat_sessions::save_vault_chat_session,
            chat_sessions::get_chat_history_storage_usage,
            chat_sessions::clear_chat_history_storage,
            // Git status & sync
            git_sync::git_status,
            git_sync::git_sync,
            // S3-compatible Vault Sync
            s3_sync::s3_get_vault_config,
            s3_sync::s3_save_vault_config,
            s3_sync::s3_delete_vault_config,
            s3_sync::s3_test_connection,
            s3_sync::s3_list_buckets,
            s3_sync::s3_sync_vault,
            s3_sync::s3_get_vault_status,
            s3_sync::s3_export_sync_key,
            s3_sync::s3_parse_smart_paste,
            s3_sync::s3_unlock_e2ee_vault,
            s3_sync::s3_lock_e2ee_vault,
            s3_sync::s3_change_e2ee_passphrase,
            s3_sync::s3_migrate_vault_to_e2ee,
            s3_sync::s3_cleanup_legacy_plaintext,
            // Rolling logs & diagnostics
            logging::log_frontend_event,
            logging::get_log_info,
            logging::set_log_level,
            logging::read_recent_logs,
            logging::open_log_dir,
            logging::clear_old_logs,
            logging::get_diagnostics_summary,
            logging::export_diagnostics_log,
            // App updates & What's New
            updater::get_app_update_state,
            updater::check_for_updates,
            updater::set_auto_update_enabled,
            updater::set_update_channel,
            updater::sync_install_blockers,
            updater::install_available_update,
            updater::dismiss_whats_new,
            updater::get_update_cache_usage,
            updater::clear_update_cache,
            updater::open_release_page,
            // App lifecycle, external file open handoff & gated performance measurement hooks
            app_window_ready,
            set_window_appearance,
            confirm_app_exit,
            cancel_app_exit,
            take_pending_opened_files,
            #[cfg(any(debug_assertions, feature = "perf-probe"))]
            perf_config,
            #[cfg(any(debug_assertions, feature = "perf-probe"))]
            perf_report,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build BeRead Tauri application");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            if code.is_none() {
                if let Some(quit) = app_handle.try_state::<QuitState>() {
                    if !quit.is_confirmed() {
                        api.prevent_exit();
                        request_graceful_quit(app_handle, quit.inner());
                    }
                }
            }
        }
        tauri::RunEvent::Exit => {
            log::info!("BeRead shutting down");
            if let Some(watcher) = app_handle.try_state::<watcher::WatcherManager>() {
                watcher.stop_all();
            }
            if let Some(bridge) = app_handle.try_state::<agent_bridge::AgentBridgeState>() {
                tauri::async_runtime::block_on(bridge.shutdown_all());
            }
            updater::install_staged_on_quit(app_handle);
            log::logger().flush();
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::Opened { urls } => {
            let paths = urls
                .into_iter()
                .filter(|url| url.scheme() == "file")
                .filter_map(|url| url.to_file_path().ok());
            authorize_and_dispatch_external_files(app_handle, paths);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{
        is_allowed_main_navigation, is_allowed_main_navigation_with_dev, parse_window_theme,
    };

    #[test]
    fn parse_window_theme_maps_color_modes() {
        assert_eq!(parse_window_theme("dark"), Some(tauri::Theme::Dark));
        assert_eq!(parse_window_theme("light"), Some(tauri::Theme::Light));
        assert_eq!(parse_window_theme("system"), None);
        assert_eq!(parse_window_theme("unknown"), None);
    }

    #[test]
    fn main_navigation_guard_allows_only_app_origins() {
        let parse = |raw: &str| tauri::Url::parse(raw).unwrap();

        for allowed in [
            "about:blank",
            "tauri://localhost",
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "https://tauri.localhost",
            "https://tauri.localhost/index.html?view=reader",
        ] {
            let url = parse(allowed);
            assert!(
                is_allowed_main_navigation_with_dev(&url, false),
                "expected {allowed} to be allowed in release"
            );
            assert!(
                is_allowed_main_navigation_with_dev(&url, true),
                "expected {allowed} to be allowed in debug"
            );
            assert!(
                is_allowed_main_navigation(&url),
                "expected {allowed} to be allowed"
            );
        }

        for dev_only in [
            "http://localhost:1420",
            "http://localhost:1420/",
            "http://127.0.0.1:1420/index.html",
        ] {
            let url = parse(dev_only);
            assert!(
                is_allowed_main_navigation_with_dev(&url, true),
                "expected {dev_only} to be allowed in debug"
            );
            assert!(
                !is_allowed_main_navigation_with_dev(&url, false),
                "expected {dev_only} to be rejected in release"
            );
            assert_eq!(is_allowed_main_navigation(&url), cfg!(debug_assertions));
        }

        for disallowed in [
            "asset://localhost/Users/demo/evil.html",
            "https://asset.localhost/Users/demo/evil.html",
            "file:///etc/passwd",
            "http://example.com/",
            "https://example.com/",
            "https://tauri.localhost.evil.com/",
            "https://tauri.localhost:8443/",
            "tauri://evil.com/",
            "tauri://localhost:1420/",
            "http://localhost:1421/",
            "http://localhost/",
            "https://localhost:1420/",
            "http://user@localhost:1420/",
            "https://user@tauri.localhost/",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
            "about:srcdoc",
            "about:blank?x=1",
        ] {
            let url = parse(disallowed);
            assert!(
                !is_allowed_main_navigation_with_dev(&url, true),
                "expected {disallowed} to be rejected in debug"
            );
            assert!(
                !is_allowed_main_navigation_with_dev(&url, false),
                "expected {disallowed} to be rejected in release"
            );
        }
    }
}
