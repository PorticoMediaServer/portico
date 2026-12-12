// No console window behind the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

mod disk;
mod downloads;
mod mpv;
mod services;

/// The app's own pages: Tauri serves the built web app at tauri://localhost (macOS, Linux) and
/// http://tauri.localhost (Windows); a debug build may load the web app's dev server instead.
fn own_page(url: &Url) -> bool {
    // A file the page made itself (recovery codes) is a blob: of the page's own address.
    if url.scheme() == "blob" {
        return Url::parse(url.path()).is_ok_and(|inner| inner.scheme() != "blob" && own_page(&inner));
    }
    matches!((url.scheme(), url.host_str(), url.port()), ("tauri", Some("localhost"), None) | ("http", Some("tauri.localhost"), None))
        || (cfg!(debug_assertions) && matches!((url.scheme(), url.host_str(), url.port()), ("http", Some("127.0.0.1"), Some(5174))))
}

/// Save on a title: the server's own file at its media address with `save=1`, which the server
/// sends as an attachment, so the window downloads it instead of leaving the app.
fn server_save(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path().strip_prefix("/v1/media/").is_some_and(|rest| !rest.is_empty())
        && url.query_pairs().any(|(key, value)| key == "save" && value == "1")
}

fn is_bidi_or_control(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.trim_end_matches(['.', ' ']).to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Downloads go to the person's Downloads folder under a sanitized version of the name the page
/// gave, numbered when that name is taken (including dangling symlinks).
fn download_destination(folder: &std::path::Path, suggested: &std::path::Path) -> PathBuf {
    let raw = suggested.to_string_lossy();
    let leaf = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|&c| !is_bidi_or_control(c) && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect::<String>();
    let cleaned = leaf.trim().trim_start_matches('.').trim_end_matches(['.', ' ']);
    let candidate = if cleaned.is_empty() { "Portico download" } else { cleaned };
    let candidate_path = std::path::Path::new(candidate);
    let mut stem: String = candidate_path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .trim()
        .chars()
        .take(160)
        .collect();
    let extension: Option<String> = candidate_path
        .extension()
        .map(|e| e.to_string_lossy().trim().chars().take(16).collect::<String>())
        .filter(|e| !e.is_empty());
    if stem.is_empty() || is_windows_reserved_stem(&stem) {
        stem = if stem.is_empty() {
            "Portico download".to_owned()
        } else {
            format!("_{stem}")
        };
    }
    let format_name = |base: &str| match &extension {
        Some(ext) => format!("{base}.{ext}"),
        None => base.to_owned(),
    };
    for n in 0..10_000u32 {
        let base = if n == 0 { stem.clone() } else { format!("{stem} ({n})") };
        let path = folder.join(format_name(&base));
        // `symlink_metadata().is_err()` also rejects dangling symlinks (unlike `!path.exists()`).
        if path.symlink_metadata().is_err() {
            return path;
        }
    }
    use std::hash::{BuildHasher, Hasher};
    let rand = std::collections::hash_map::RandomState::new().build_hasher().finish();
    folder.join(format_name(&format!("{stem} ({rand:016x})")))
}

/// A link to anywhere else (the terms, help, web.getportico.tv) opens in the person's browser,
/// so the app never turns into a website with no way back.
fn outside(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => url.host_str().is_some() && url.username().is_empty() && url.password().is_none(),
        "mailto" => !url.path().trim().is_empty(),
        _ => false,
    }
}

/// Tracks active offline-play follower threads so app exit flushes play progress to disk.
#[derive(Default)]
struct OfflinePlayTracker(Mutex<Vec<std::thread::JoinHandle<()>>>);

impl OfflinePlayTracker {
    fn track(&self, handle: std::thread::JoinHandle<()>) {
        if let Ok(mut handles) = self.0.lock() {
            handles.retain(|h| !h.is_finished());
            handles.push(handle);
        }
    }

    fn flush(&self) {
        let handles = self.0.lock().map(|mut list| std::mem::take(&mut *list)).unwrap_or_default();
        for handle in handles {
            let _ = handle.join();
        }
    }
}

type Player<'a> = tauri::State<'a, Arc<mpv::Mpv>>;
type PlayTracker<'a> = tauri::State<'a, Arc<OfflinePlayTracker>>;

/// mpv's IPC answers block, so each command runs off the window's thread.
async fn blocking<T: Send + 'static>(run: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(run).await.map_err(|_| "mpv_unavailable".to_string())?
}

/// Opens a validated external http(s)/mailto URL in the system browser without relying on
/// `window.open` after an async boundary (which WKWebView/WebKitGTK popup-block).
#[tauri::command]
fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if url.len() > 8192 || url.chars().any(|c| c.is_control()) {
        return Err("invalid_url".into());
    }
    let parsed = Url::parse(&url).map_err(|_| "invalid_url")?;
    if !outside(&parsed) {
        return Err("forbidden".into());
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|_| "opener_unavailable".to_string())
}

#[tauri::command]
async fn mpv_load(player: Player<'_>, url: String, start_ms: f64, autoplay: bool, title: Option<String>, fullscreen: Option<bool>) -> Result<(), String> {
    let mpv = player.inner().clone();
    blocking(move || mpv.load_with_options(&url, start_ms, autoplay, title.as_deref(), fullscreen, &[])).await
}

#[tauri::command]
async fn mpv_command(player: Player<'_>, action: String, value: f64) -> Result<(), String> {
    let mpv = player.inner().clone();
    blocking(move || mpv.command(&action, value)).await
}

#[tauri::command]
async fn mpv_subtitle(player: Player<'_>, url: Option<String>) -> Result<(), String> {
    let mpv = player.inner().clone();
    blocking(move || mpv.subtitle(url.as_deref())).await
}

#[tauri::command]
async fn services_request(request: services::Request) -> Result<services::Answer, String> {
    tauri::async_runtime::spawn_blocking(move || services::send(request)).await.map_err(|_| "services_unreachable".to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadKey {
    server_id: String,
    profile_id: String,
    download_id: String,
    item_id: String,
}
impl DownloadKey {
    fn parts(&self) -> (&str, &str, &str, &str) {
        (&self.server_id, &self.profile_id, &self.download_id, &self.item_id)
    }
}
type Store<'a> = tauri::State<'a, Arc<downloads::Downloads>>;

#[tauri::command]
fn downloads_list(store: Store<'_>, server_id: String, profile_id: String) -> Result<downloads::Listing, String> {
    store.list(&server_id, &profile_id)
}

#[tauri::command]
fn downloads_fetch(store: Store<'_>, ask: downloads::Ask) -> Result<(), String> {
    store.fetch(ask)
}

#[tauri::command]
fn downloads_change(store: Store<'_>, key: DownloadKey, action: String) -> Result<(), String> {
    match action.as_str() {
        "pause" => store.pause(key.parts()),
        "remove" => store.remove(key.parts()),
        "received" => store.received(key.parts()),
        _ => Err("invalid_command".into()),
    }
}

#[tauri::command]
fn downloads_permission(store: Store<'_>, server_id: String, profile_id: String, until_ms: u64) -> Result<(), String> {
    store.permission(&server_id, &profile_id, until_ms)
}

/// Plays a downloaded video title in mpv, and keeps where it got to for the server (the state batch),
/// with or without the server. Non-video downloads (books, audiobooks, music) are never routed to mpv.
#[tauri::command]
async fn downloads_play(store: Store<'_>, player: Player<'_>, tracker: PlayTracker<'_>, key: DownloadKey, play_id: String) -> Result<(), String> {
    downloads::valid_id(&play_id)?;
    if store.media_kind(key.parts())? != downloads::MediaKind::Video {
        return Err("non_video_download".into());
    }
    let (files, subtitles) = (store.files(key.parts())?, store.subtitles(key.parts())?);
    let title = store.title_name(key.parts())?;
    let chapters = store.chapters_file(key.parts()).ok().flatten();
    // Where this computer last left it, else where the person was when it was downloaded.
    let start_ms = store.position(key.parts())? as f64;
    let (mpv, downloads) = (player.inner().clone(), store.inner().clone());
    let follower = mpv.clone();
    let opening = blocking(move || {
        mpv.load_files_with_title(&files, &subtitles, start_ms, title.as_deref(), chapters.as_deref(), &[])
    })
    .await?;
    let started = std::time::Instant::now();
    let handle = std::thread::spawn(move || {
        // Until the window closes, the app exits, or mpv is given anything else.
        if let Some((position, ended)) = follower.follow(opening, std::time::Duration::from_secs(1)) {
            let _ = downloads.record_play(
                downloads::Play {
                    server_id: key.server_id,
                    profile_id: key.profile_id,
                    item_id: key.item_id,
                    play_id,
                    position_ms: if position.is_finite() { position.max(0.0) as u64 } else { 0 },
                    played_ms: started.elapsed().as_millis() as u64,
                    made_at_ms: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
                },
                ended,
            );
        }
    });
    tracker.track(handle);
    Ok(())
}

/// Serves one finished downloaded file's bytes for in-webview offline audio/reader playback.
#[tauri::command]
async fn downloads_file(store: Store<'_>, key: DownloadKey, index: usize) -> Result<tauri::ipc::Response, String> {
    let store = store.inner().clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || store.read_file(key.parts(), index))
        .await
        .map_err(|_| "storage_unavailable".to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Serves an exact byte range of a finished downloaded file (for streaming offline books without RAM spikes).
#[tauri::command]
async fn downloads_file_range(store: Store<'_>, key: DownloadKey, index: usize, start: u64, end: u64) -> Result<tauri::ipc::Response, String> {
    let store = store.inner().clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || store.read_file_range(key.parts(), index, start, end))
        .await
        .map_err(|_| "storage_unavailable".to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Returns a loopback HTTP Range streaming URL for a finished downloaded file (offline audio/audiobooks).
#[tauri::command]
fn downloads_media_url(store: Store<'_>, key: DownloadKey, index: usize) -> Result<String, String> {
    store.media_url(key.parts(), index)
}

/// Notifies the download scheduler whether the active network connection is metered.
#[tauri::command]
fn downloads_set_metered(store: Store<'_>, metered: bool) -> Result<(), String> {
    store.set_metered(metered);
    Ok(())
}

/// Removes local downloads for a signed-out server (optionally scoped to one profile).
#[tauri::command]
fn downloads_remove_scope(store: Store<'_>, server_id: String, profile_id: Option<String>) -> Result<usize, String> {
    store.remove_scope(&server_id, profile_id.as_deref())
}

/// Opens a validated downloaded book/document file (such as an offline EPUB/PDF) with the
/// system's default viewer. Refuses non-books, symlinks, executables, scripts, and HTML files.
#[tauri::command]
fn downloads_open_file(app: tauri::AppHandle, store: Store<'_>, key: DownloadKey, index: usize) -> Result<(), String> {
    let path = store.openable_book_file(key.parts(), index)?;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|_| "opener_unavailable".to_string())
}

/// Records an offline play made inside the web audio/reader path so it syncs at next contact.
#[tauri::command]
fn downloads_record_play(store: Store<'_>, play: downloads::Play, ended: bool) -> Result<(), String> {
    store.record_play(play, ended)
}

/// The disk the downloads are on, and what they take of it.
#[tauri::command]
fn downloads_storage(store: Store<'_>, server_id: String, account_id: String, profile_id: String) -> Result<downloads::Storage, String> {
    store.storage(&server_id, &account_id, &profile_id)
}

/// The other profiles' downloads, to confirm before removing them (downloads rule 27).
#[tauri::command]
fn downloads_others(store: Store<'_>, server_id: String, account_id: String, profile_id: String) -> Result<downloads::Others, String> {
    store.others(&server_id, &account_id, &profile_id)
}

#[tauri::command]
fn downloads_remove_others(store: Store<'_>, server_id: String, account_id: String, profile_id: String, snapshot_token: String) -> Result<(), String> {
    store.remove_others(&server_id, &account_id, &profile_id, &snapshot_token)
}

/// A downloaded title's kept picture, as bytes (the page makes a blob of it).
#[tauri::command]
async fn downloads_artwork(store: Store<'_>, key: DownloadKey) -> Result<tauri::ipc::Response, String> {
    let store = store.inner().clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || store.artwork(key.parts()))
        .await
        .map_err(|_| "artwork_unavailable".to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn downloads_plays(store: Store<'_>, server_id: String, profile_id: String) -> Result<Vec<downloads::Play>, String> {
    store.plays(&server_id, &profile_id)
}

#[tauri::command]
fn downloads_sent(store: Store<'_>, play_ids: Vec<String>) -> Result<(), String> {
    store.sent(&play_ids)
}

#[tauri::command]
fn downloads_set_rules(store: Store<'_>, expected_revision: u64, rules: downloads::Rules) -> Result<u64, String> {
    store.set_rules(expected_revision, rules)
}

/// Opens the downloads folder in the system's file manager.
#[tauri::command]
fn downloads_open_folder(app: tauri::AppHandle, store: Store<'_>) -> Result<(), String> {
    app.opener().open_path(store.folder_root().to_string_lossy(), None::<&str>).map_err(|_| "folder_unavailable".to_string())
}

/// Opens the OS native folder picker from Rust (never trusting a path from the page).
fn pick_folder_native() -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("osascript")
            .args(["-e", r#"POSIX path of (choose folder with prompt "Choose downloads folder")"#])
            .output()
            .map_err(|_| "folder_picker_unavailable".to_string())?;
        if !out.status.success() {
            return Ok(None);
        }
        let picked = String::from_utf8(out.stdout)
            .map_err(|_| "folder_unavailable".to_string())?;
        let trimmed = picked.trim_end_matches(['\r', '\n']);
        return Ok((!trimmed.is_empty()).then(|| PathBuf::from(trimmed)));
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("powershell")
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
            ])
            .output()
            .map_err(|_| "folder_picker_unavailable".to_string())?;
        if !out.status.success() {
            return Ok(None);
        }
        let picked = String::from_utf8(out.stdout)
            .map_err(|_| "folder_unavailable".to_string())?;
        let trimmed = picked.trim_end_matches(['\r', '\n']);
        return Ok((!trimmed.is_empty()).then(|| PathBuf::from(trimmed)));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for (bin, args) in [
            ("zenity", &["--file-selection", "--directory", "--title=Choose downloads folder"][..]),
            ("kdialog", &["--getexistingdirectory", "."][..]),
        ] {
            if let Ok(out) = std::process::Command::new(bin).args(args).output() {
                if !out.status.success() {
                    return Ok(None);
                }
                let picked = String::from_utf8(out.stdout)
                    .map_err(|_| "folder_unavailable".to_string())?;
                let trimmed = picked.trim_end_matches(['\r', '\n']);
                return Ok((!trimmed.is_empty()).then(|| PathBuf::from(trimmed)));
            }
        }
        Err("folder_picker_unavailable".into())
    }
}

#[tauri::command]
async fn downloads_choose_folder(store: Store<'_>) -> Result<bool, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || match pick_folder_native()? {
        Some(path) => {
            store.set_folder(path)?;
            Ok(true)
        }
        None => Ok(false),
    })
    .await
    .map_err(|_| "folder_unavailable".to_string())?
}

#[tauri::command]
async fn mpv_available() -> Result<bool, String> {
    blocking(|| Ok(mpv::available())).await
}

#[tauri::command]
async fn mpv_tracks(player: Player<'_>, audio: Option<i64>, subtitle: Option<i64>) -> Result<(), String> {
    let mpv = player.inner().clone();
    blocking(move || mpv.tracks(audio, subtitle)).await
}

#[tauri::command]
async fn mpv_observe(player: Player<'_>) -> Result<mpv::Reading, String> {
    let mpv = player.inner().clone();
    blocking(move || Ok(mpv.observe())).await
}

#[cfg(debug_assertions)]
fn attach_commands(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(tauri::generate_handler![
        smoke::report,
        open_external_url,
        services_request,
        mpv_available,
        mpv_load,
        mpv_command,
        mpv_subtitle,
        mpv_tracks,
        mpv_observe,
        downloads_list,
        downloads_fetch,
        downloads_change,
        downloads_permission,
        downloads_play,
        downloads_file,
        downloads_file_range,
        downloads_media_url,
        downloads_open_file,
        downloads_record_play,
        downloads_artwork,
        downloads_storage,
        downloads_others,
        downloads_remove_others,
        downloads_remove_scope,
        downloads_plays,
        downloads_sent,
        downloads_set_rules,
        downloads_set_metered,
        downloads_open_folder,
        downloads_choose_folder,
    ])
}

#[cfg(not(debug_assertions))]
fn attach_commands(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(tauri::generate_handler![
        open_external_url,
        services_request,
        mpv_available,
        mpv_load,
        mpv_command,
        mpv_subtitle,
        mpv_tracks,
        mpv_observe,
        downloads_list,
        downloads_fetch,
        downloads_change,
        downloads_permission,
        downloads_play,
        downloads_file,
        downloads_file_range,
        downloads_media_url,
        downloads_open_file,
        downloads_record_play,
        downloads_artwork,
        downloads_storage,
        downloads_others,
        downloads_remove_others,
        downloads_remove_scope,
        downloads_plays,
        downloads_sent,
        downloads_set_rules,
        downloads_set_metered,
        downloads_open_folder,
        downloads_choose_folder,
    ])
}

fn main() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::new(mpv::Mpv::default()))
        .manage(Arc::new(OfflinePlayTracker::default()));

    attach_commands(builder)
        .setup(|app| {
            // The app's own data folder (LocalAppData on Windows), never a folder the page names.
            app.manage(downloads::Downloads::open(app.path().app_local_data_dir()?.join("downloads")));
            let handle = app.handle().clone();
            let browser = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Portico")
                .inner_size(1280.0, 800.0)
                .min_inner_size(600.0, 600.0)
                .on_navigation(move |url| {
                    if own_page(url) || server_save(url) {
                        return true;
                    }
                    if outside(url) {
                        let _ = handle.opener().open_url(url.as_str(), None::<&str>);
                    }
                    false
                })
                .on_new_window(move |url, _| {
                    if outside(&url) {
                        let _ = browser.opener().open_url(url.as_str(), None::<&str>);
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .on_download(|webview, event| {
                    use tauri::Manager;
                    if let tauri::webview::DownloadEvent::Requested { url, destination } = event {
                        if !own_page(&url) && !server_save(&url) {
                            return false;
                        }
                        let paths = webview.app_handle().path();
                        // Without a desktop's folder settings, the usual Downloads in the home folder.
                        let Some(folder) = paths.download_dir().or_else(|_| paths.home_dir().map(|home| home.join("Downloads"))).ok() else {
                            return false;
                        };
                        let _ = std::fs::create_dir_all(&folder);
                        *destination = download_destination(&folder, destination);
                    }
                    true
                });

            #[cfg(debug_assertions)]
            let window = window
                .initialization_script(smoke::collect())
                .on_page_load(|window, payload| smoke::loaded(&window, payload.event()));

            window.build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Portico could not start")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<Arc<mpv::Mpv>>().quit();
                app.state::<Arc<OfflinePlayTracker>>().flush();
                app.state::<Arc<downloads::Downloads>>().shutdown();
            }
        });
}

/// The start-up check CI runs on each system (debug builds only, with PORTICO_DESKTOP_SMOKE set
/// to a file): the page's errors are collected from its first script on; once the web app has
/// handed over from its boot screen to a page (or 30 seconds have passed) the result is written
/// to that file and the app quits. `scripts/smoke.mjs` reads it.
#[cfg(debug_assertions)]
mod smoke {
    use tauri::{Manager, WebviewWindow, webview::PageLoadEvent};

    fn on() -> bool {
        std::env::var_os("PORTICO_DESKTOP_SMOKE").is_some()
    }

    pub fn collect() -> &'static str {
        if !on() {
            return "";
        }
        "window.__porticoErrors=[];{const keep=m=>window.__porticoErrors.length<20&&window.__porticoErrors.push(String(m).slice(0,300));\
         addEventListener('error',e=>keep(e.message+' '+e.filename+':'+e.lineno));\
         addEventListener('unhandledrejection',e=>keep('rejected '+(e.reason&&e.reason.stack||e.reason)));\
         document.addEventListener('securitypolicyviolation',e=>keep('blocked '+e.violatedDirective+' '+e.blockedURI));}"
    }

    pub fn loaded(window: &WebviewWindow, event: PageLoadEvent) {
        if on() && event == PageLoadEvent::Finished {
            let _ = window.eval(
                "(()=>{const start=Date.now();const check=()=>{const ready=!document.getElementById('boot')&&!!document.getElementById('root')?.childElementCount;\
                 if(ready||Date.now()-start>30000)setTimeout(()=>window.__TAURI_INTERNALS__.invoke('report',{ready,path:location.pathname,\
                 errors:window.__porticoErrors||[],text:document.body.innerText.slice(0,400)}),ready?1000:0);else setTimeout(check,250);};check();})()",
            );
        }
    }

    #[tauri::command]
    pub fn report(window: WebviewWindow, ready: bool, path: String, errors: Vec<String>, text: String) {
        let Some(file) = std::env::var_os("PORTICO_DESKTOP_SMOKE") else { return };
        let body = serde_json::json!({"ready": ready, "path": path, "errors": errors, "text": text, "mpv": super::mpv::available()});
        let _ = std::fs::write(file, body.to_string());
        window.app_handle().exit(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_apps_own_pages_stay_in_the_window() {
        for page in ["tauri://localhost/", "tauri://localhost/home", "http://tauri.localhost/servers"] {
            assert!(own_page(&Url::parse(page).unwrap()), "{page}");
        }
        for page in [
            "https://getportico.tv/terms",
            "https://web.getportico.tv/servers?open=x",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost/",
            "tauri://evil.example/",
            "http://192.168.1.5:32400/",
        ] {
            assert!(!own_page(&Url::parse(page).unwrap()), "{page}");
        }
    }

    #[test]
    fn the_pages_own_files_and_the_servers_saves_download_in_the_window() {
        assert!(own_page(&Url::parse("blob:tauri://localhost/0b6c1d3e-1f2a-4b5c-8d9e-0f1a2b3c4d5e").unwrap()));
        assert!(own_page(&Url::parse("blob:http://tauri.localhost/0b6c1d3e").unwrap()));
        assert!(!own_page(&Url::parse("blob:https://evil.example/0b6c1d3e").unwrap()));
        assert!(server_save(&Url::parse("http://192.168.1.5:32500/v1/media/g/source?save=1").unwrap()));
        for not_a_save in ["http://192.168.1.5:32500/v1/media/g/source", "https://evil.example/download?save=1", "https://server/v1/items?save=1"] {
            assert!(!server_save(&Url::parse(not_a_save).unwrap()), "{not_a_save}");
        }
    }

    #[test]
    fn a_download_takes_a_free_name_in_the_downloads_folder() {
        let folder = std::env::temp_dir().join(format!("portico-downloads-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let first = download_destination(&folder, std::path::Path::new("/somewhere/recovery-codes.txt"));
        assert_eq!(first, folder.join("recovery-codes.txt"));
        std::fs::write(&first, "x").unwrap();
        assert_eq!(download_destination(&folder, std::path::Path::new("recovery-codes.txt")), folder.join("recovery-codes (1).txt"));
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn only_web_and_mail_links_open_in_the_browser() {
        assert!(outside(&Url::parse("https://getportico.tv/privacy").unwrap()));
        assert!(outside(&Url::parse("mailto:support@getportico.tv").unwrap()));
        for link in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "smb://server/share",
            "https://getportico.tv@evil.example/phish",
            "https://user:pass@evil.example/",
            "mailto:",
        ] {
            assert!(!outside(&Url::parse(link).unwrap()), "{link}");
        }
        for bad_save in [
            "http://user:pass@192.168.1.5:32500/v1/media/g/source?save=1",
            "http://192.168.1.5:32500/v1/media/?save=1",
        ] {
            assert!(!server_save(&Url::parse(bad_save).unwrap()), "{bad_save}");
        }
    }

    #[test]
    fn download_destination_sanitizes_names_and_avoids_dangling_symlinks() {
        let folder = std::env::temp_dir().join(format!("portico-dl-dest-harden-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();

        // Strips dotfiles, Windows separators, BiDi overrides, and guards Windows reserved names.
        assert_eq!(download_destination(&folder, std::path::Path::new(".bashrc")), folder.join("bashrc"));
        assert_eq!(download_destination(&folder, std::path::Path::new("..\\..\\secret.txt")), folder.join("secret.txt"));
        assert_eq!(download_destination(&folder, std::path::Path::new("movie\u{202e}4pm.exe")), folder.join("movie4pm.exe"));
        assert_eq!(download_destination(&folder, std::path::Path::new("CON.txt")), folder.join("_CON.txt"));
        assert_eq!(download_destination(&folder, std::path::Path::new("...")), folder.join("Portico download"));

        #[cfg(unix)]
        {
            // A dangling symlink must count as occupied so downloads never write through it.
            let link = folder.join("recovery-codes.txt");
            std::os::unix::fs::symlink("/nonexistent/portico-target", &link).unwrap();
            assert_eq!(
                download_destination(&folder, std::path::Path::new("recovery-codes.txt")),
                folder.join("recovery-codes (1).txt")
            );
        }

        std::fs::remove_dir_all(&folder).unwrap();
    }
}
