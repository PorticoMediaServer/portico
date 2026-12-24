// No console window behind the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

mod crash;
mod disk;
mod downloads;
mod htpc;
mod mpv;
mod services;
mod updater;

/// The app's own pages: Tauri serves the built web app at tauri://localhost (macOS, Linux) and
/// http://tauri.localhost (Windows); a debug build may load the web app's dev server instead.
fn own_page(url: &Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    // A file the page made itself (recovery codes) is a blob: of the page's own address.
    if url.scheme() == "blob" {
        return Url::parse(url.path()).is_ok_and(|inner| inner.scheme() != "blob" && own_page(&inner));
    }
    matches!((url.scheme(), url.host_str(), url.port()), ("tauri", Some("localhost"), None) | ("http", Some("tauri.localhost"), None))
        || (cfg!(debug_assertions) && matches!((url.scheme(), url.host_str(), url.port()), ("http", Some("127.0.0.1"), Some(5174))))
}

/// Top-level navigation policy for the main Tauri webview: ONLY the app's own local origin may
/// load inside the main window. Remote `http(s)` URLs — including `/v1/media/...?save=1` — must
/// NEVER commit top-level webview navigation.
fn allow_navigation(url: &Url) -> bool {
    own_page(url)
}

/// Built-in webview download policy: only the app's own local-origin blobs (e.g., recovery codes
/// or highlight exports) may trigger webview downloads; remote media saves use `save_media_file`.
fn allow_webview_download(url: &Url) -> bool {
    own_page(url)
}

fn has_encoded_path_traversal(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00")
}

/// Validates a remote media-save URL against an explicitly configured Portico server origin:
/// must be `http(s)` with no userinfo, match `allowed_origin` exactly (scheme, host, port),
/// stay strictly under `/v1/media/<non-empty>` with no path traversal, and include `save=1`.
fn validate_server_save_url(url: &str, allowed_origin: &str) -> Result<Url, String> {
    if url.is_empty()
        || url.len() > 8192
        || allowed_origin.is_empty()
        || allowed_origin.len() > 2048
        || url.chars().any(|c| c.is_control())
        || allowed_origin.chars().any(|c| c.is_control())
    {
        return Err("invalid_url".into());
    }
    let origin = Url::parse(allowed_origin).map_err(|_| "invalid_url")?;
    if !matches!(origin.scheme(), "http" | "https")
        || origin.host_str().is_none()
        || !origin.username().is_empty()
        || origin.password().is_some()
        || !matches!(origin.path(), "" | "/")
        || origin.query().is_some()
        || origin.fragment().is_some()
    {
        return Err("forbidden".into());
    }
    let raw_before_query = url.split(['?', '#']).next().unwrap_or(url);
    if raw_before_query.contains('\\')
        || raw_before_query.contains("..")
        || has_encoded_path_traversal(raw_before_query)
    {
        return Err("forbidden".into());
    }
    let parsed = Url::parse(url).map_err(|_| "invalid_url")?;
    let path = parsed.path();
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || parsed.scheme() != origin.scheme()
        || parsed.host_str() != origin.host_str()
        || parsed.port_or_known_default() != origin.port_or_known_default()
        || path.strip_prefix("/v1/media/").is_none_or(|rest| rest.is_empty())
        || path.contains("..")
        || path.contains("//")
        || path.contains('\\')
        || has_encoded_path_traversal(path)
        || !parsed.query_pairs().any(|(key, value)| key == "save" && value == "1")
    {
        return Err("forbidden".into());
    }
    Ok(parsed)
}

/// Requires an explicit `attachment` `Content-Disposition` header and extracts any suggested filename.
fn parse_attachment_disposition(header: &str) -> Option<Option<String>> {
    let mut parts = header.split(';');
    let kind = parts.next()?.trim().to_ascii_lowercase();
    if kind != "attachment" {
        return None;
    }
    let mut filename = None;
    for part in parts {
        let Some((k, v)) = part.split_once('=') else { continue };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        if key == "filename" {
            let unquoted = val
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(val)
                .trim();
            if !unquoted.is_empty() {
                filename = Some(unquoted.to_owned());
            }
        }
    }
    Some(filename)
}

fn is_web_document_content_type(header: &str) -> bool {
    let mime = header.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "text/html" | "application/xhtml+xml" | "image/svg+xml" | "text/javascript" | "application/javascript"
    )
}

fn save_media_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_recv_response(Some(Duration::from_secs(30)))
            .timeout_per_read(Some(Duration::from_secs(30)))
            .build()
            .into()
    })
}

/// Downloads a validated `/v1/media/...?save=1` attachment natively in Rust (zero redirects,
/// origin-validated, attachment-enforced, symlink-safe atomic write) without ever navigating the
/// main Tauri webview to a remote origin.
fn save_media_file_to_folder(
    url: &str,
    allowed_origin: &str,
    suggested_name: Option<&str>,
    folder: &std::path::Path,
) -> Result<PathBuf, String> {
    let parsed = validate_server_save_url(url, allowed_origin)?;
    let mut response = save_media_agent()
        .get(parsed.as_str())
        .call()
        .map_err(|_| "unreachable".to_string())?;
    let status = response.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return Err("redirect_refused".into());
    }
    if status != 200 {
        return Err("refused".into());
    }
    let disposition_name = response
        .headers()
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_attachment_disposition)
        .ok_or_else(|| "refused".to_string())?;
    if response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(is_web_document_content_type)
    {
        return Err("refused".into());
    }
    let raw_name = suggested_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(disposition_name)
        .unwrap_or_else(|| "Portico download".to_owned());

    std::fs::create_dir_all(folder).map_err(|_| "storage_unavailable".to_string())?;
    static SAVE_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let part = folder.join(format!(".portico-save-{}-{seq}.part", std::process::id()));
    let write_res = (|| -> Result<(), String> {
        let mut out = downloads::open_regular_write(&part, false, true).map_err(|_| "storage_unavailable".to_string())?;
        let mut reader = response.body_mut().as_reader();
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = reader.read(&mut buf).map_err(|_| "unreachable".to_string())?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n]).map_err(|_| "storage_unavailable".to_string())?;
        }
        out.sync_all().map_err(|_| "storage_unavailable".to_string())?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&part);
        return Err(err);
    }
    let dest = download_destination(folder, std::path::Path::new(&raw_name));
    if std::fs::hard_link(&part, &dest).is_ok() {
        let _ = std::fs::remove_file(&part);
        return Ok(dest);
    }
    if std::fs::rename(&part, &dest).is_err() {
        let _ = std::fs::remove_file(&part);
        return Err("storage_unavailable".into());
    }
    Ok(dest)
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

struct TrackedPlay {
    server_id: String,
    profile_id: String,
    download_id: String,
    item_id: String,
    opening: u64,
    cancelled: Arc<AtomicBool>,
    handle: std::thread::JoinHandle<()>,
}

/// Tracks active offline-play follower threads so app exit flushes play progress to disk and
/// sign-out / scope removal stops mpv and joins followers without re-injecting play records.
#[derive(Default)]
struct OfflinePlayTracker(Mutex<Vec<TrackedPlay>>);

impl OfflinePlayTracker {
    fn track(
        &self,
        key: (String, String, String, String),
        opening: u64,
        cancelled: Arc<AtomicBool>,
        handle: std::thread::JoinHandle<()>,
    ) {
        if let Ok(mut list) = self.0.lock() {
            list.retain(|item| !item.handle.is_finished());
            list.push(TrackedPlay {
                server_id: key.0,
                profile_id: key.1,
                download_id: key.2,
                item_id: key.3,
                opening,
                cancelled,
                handle,
            });
        }
    }

    fn cancel_matching(&self, mpv: &mpv::Mpv, predicate: impl Fn(&TrackedPlay) -> bool) {
        let matched: Vec<TrackedPlay> = {
            let Ok(mut list) = self.0.lock() else { return };
            let mut matched = Vec::new();
            let mut kept = Vec::new();
            for item in list.drain(..) {
                if predicate(&item) {
                    item.cancelled.store(true, Ordering::Release);
                    matched.push(item);
                } else {
                    kept.push(item);
                }
            }
            *list = kept;
            matched
        };
        if matched.is_empty() {
            return;
        }
        let openings: Vec<u64> = matched.iter().map(|item| item.opening).collect();
        mpv.quit_for_openings(&openings);
        for item in matched {
            let _ = item.handle.join();
        }
    }

    fn cancel_scope(&self, server_id: &str, profile_id: Option<&str>, mpv: &mpv::Mpv) {
        self.cancel_matching(mpv, |item| {
            item.server_id == server_id && profile_id.is_none_or(|p| item.profile_id == p)
        });
    }

    fn cancel_key(&self, key: (&str, &str, &str, &str), mpv: &mpv::Mpv) {
        self.cancel_matching(mpv, |item| {
            (
                item.server_id.as_str(),
                item.profile_id.as_str(),
                item.download_id.as_str(),
                item.item_id.as_str(),
            ) == key
        });
    }

    fn cancel_keys(&self, keys: &[(String, String, String, String)], mpv: &mpv::Mpv) {
        if keys.is_empty() {
            return;
        }
        self.cancel_matching(mpv, |item| {
            keys.iter().any(|k| {
                k.0 == item.server_id
                    && k.1 == item.profile_id
                    && k.2 == item.download_id
                    && k.3 == item.item_id
            })
        });
    }

    fn flush(&self) {
        let items = self.0.lock().map(|mut list| std::mem::take(&mut *list)).unwrap_or_default();
        for item in items {
            let _ = item.handle.join();
        }
    }
}

type Player<'a> = tauri::State<'a, Arc<mpv::Mpv>>;
type PlayTracker<'a> = tauri::State<'a, Arc<OfflinePlayTracker>>;
type UpdaterState<'a> = tauri::State<'a, Arc<updater::Updater>>;
type HtpcState<'a> = tauri::State<'a, Arc<htpc::HtpcStore>>;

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

/// Downloads a validated server media save natively in Rust without navigating the main webview.
#[tauri::command]
async fn save_media_file(
    app: tauri::AppHandle,
    url: String,
    allowed_origin: String,
    suggested_name: Option<String>,
) -> Result<String, String> {
    let folder = {
        let paths = app.path();
        paths
            .download_dir()
            .or_else(|_| paths.home_dir().map(|home| home.join("Downloads")))
            .map_err(|_| "folder_unavailable".to_string())?
    };
    drop(app);
    let saved = tauri::async_runtime::spawn_blocking(move || {
        save_media_file_to_folder(&url, &allowed_origin, suggested_name.as_deref(), &folder)
    })
    .await
    .map_err(|_| "storage_unavailable".to_string())??;
    Ok(saved.to_string_lossy().into_owned())
}

#[tauri::command]
async fn mpv_load(
    player: Player<'_>,
    url: String,
    tracks: Option<Vec<mpv::FragmentedTrack>>,
    start_ms: f64,
    autoplay: bool,
    title: Option<String>,
    fullscreen: Option<bool>,
) -> Result<u64, String> {
    let mpv = player.inner().clone();
    blocking(move || mpv.load_with_options(&url, tracks.as_deref().unwrap_or_default(), start_ms, autoplay, title.as_deref(), fullscreen, &[])).await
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

// The store reads and writes the disk under one lock and a download may hold it, so none of its
// commands run on the main thread, where they would stop the window from drawing.
#[tauri::command(async)]
fn downloads_list(store: Store<'_>, server_id: String, profile_id: String) -> Result<downloads::Listing, String> {
    store.list(&server_id, &profile_id)
}

#[tauri::command(async)]
fn downloads_fetch(store: Store<'_>, ask: downloads::Ask) -> Result<(), String> {
    store.fetch(ask)
}

#[tauri::command]
async fn downloads_change(
    store: Store<'_>,
    player: Player<'_>,
    tracker: PlayTracker<'_>,
    key: DownloadKey,
    action: String,
) -> Result<(), String> {
    match action.as_str() {
        "pause" => store.pause(key.parts()),
        "remove" => {
            let store = store.inner().clone();
            let mpv = player.inner().clone();
            let tracker = tracker.inner().clone();
            tauri::async_runtime::spawn_blocking(move || {
                tracker.cancel_key(key.parts(), &mpv);
                store.remove(key.parts())
            })
            .await
            .map_err(|_| "downloads_unavailable".to_string())?
        }
        "received" => store.received(key.parts()),
        _ => Err("invalid_command".into()),
    }
}

#[tauri::command(async)]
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
    let offsets = store.offsets(key.parts())?;
    // Where this computer last left it, else where the person was when it was downloaded.
    let start_ms = store.position(key.parts())? as f64;
    let (mpv, downloads) = (player.inner().clone(), store.inner().clone());
    let follower = mpv.clone();
    let opening = blocking(move || {
        mpv.load_files_with_title(&files, &subtitles, &offsets, start_ms, title.as_deref(), chapters.as_deref(), &[])
    })
    .await?;
    let started = std::time::Instant::now();
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel_flag = cancelled.clone();
    let tracked_key = (
        key.server_id.clone(),
        key.profile_id.clone(),
        key.download_id.clone(),
        key.item_id.clone(),
    );
    let handle = std::thread::spawn(move || {
        // Until the window closes, the app exits, the scope is forgotten, or mpv is given anything else.
        if let Some((position, ended)) = follower.follow(opening, std::time::Duration::from_secs(1))
            && !cancel_flag.load(Ordering::Acquire)
        {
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
    tracker.track(tracked_key.clone(), opening, cancelled, handle);
    if !store.has_entry((&tracked_key.0, &tracked_key.1, &tracked_key.2, &tracked_key.3)) {
        let mpv = player.inner().clone();
        let tracker = tracker.inner().clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            tracker.cancel_key((&tracked_key.0, &tracked_key.1, &tracked_key.2, &tracked_key.3), &mpv);
        })
        .await;
        return Err("download_not_found".into());
    }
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
#[tauri::command(async)]
fn downloads_media_url(store: Store<'_>, key: DownloadKey, index: usize) -> Result<String, String> {
    store.media_url(key.parts(), index)
}

/// Notifies the download scheduler whether the active network connection is metered.
#[tauri::command(async)]
fn downloads_set_metered(store: Store<'_>, metered: bool) -> Result<(), String> {
    store.set_metered(metered);
    Ok(())
}

/// Removes local downloads for a signed-out server (optionally scoped to one profile), stopping
/// any active mpv playback for that scope and cancelling its follower first so handles are closed
/// and no post-sign-out play records can be re-injected.
#[tauri::command]
async fn downloads_remove_scope(
    store: Store<'_>,
    player: Player<'_>,
    tracker: PlayTracker<'_>,
    server_id: String,
    profile_id: Option<String>,
) -> Result<usize, String> {
    downloads::valid_id(&server_id)?;
    if let Some(p) = profile_id.as_deref()
        && !p.is_empty()
    {
        downloads::valid_id(p)?;
    }
    let store = store.inner().clone();
    let mpv = player.inner().clone();
    let tracker = tracker.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let profile = profile_id.as_deref().filter(|p| !p.is_empty());
        tracker.cancel_scope(&server_id, profile, &mpv);
        store.remove_scope(&server_id, profile)
    })
    .await
    .map_err(|_| "downloads_unavailable".to_string())?
}

/// Opens a validated downloaded book/document file (such as an offline EPUB/PDF) with the
/// system's default viewer. Refuses non-books, symlinks, executables, scripts, and HTML files.
#[tauri::command]
fn downloads_open_file(app: tauri::AppHandle, store: Store<'_>, key: DownloadKey, index: usize) -> Result<(), String> {
    let path = store.openable_book_file(key.parts(), index)?;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|_| "opener_unavailable".to_string())
}

/// Records an offline play made inside the web audio/reader path so it syncs at next contact.
#[tauri::command(async)]
fn downloads_record_play(store: Store<'_>, play: downloads::Play, ended: bool) -> Result<(), String> {
    store.record_play(play, ended)
}

/// The disk the downloads are on, and what they take of it.
#[tauri::command(async)]
fn downloads_storage(store: Store<'_>, server_id: String, account_id: String, profile_id: String) -> Result<downloads::Storage, String> {
    store.storage(&server_id, &account_id, &profile_id)
}

/// The other profiles' downloads, to confirm before removing them.
#[tauri::command(async)]
fn downloads_others(store: Store<'_>, server_id: String, account_id: String, profile_id: String) -> Result<downloads::Others, String> {
    store.others(&server_id, &account_id, &profile_id)
}

#[tauri::command]
async fn downloads_remove_others(
    store: Store<'_>,
    player: Player<'_>,
    tracker: PlayTracker<'_>,
    server_id: String,
    account_id: String,
    profile_id: String,
    snapshot_token: String,
) -> Result<(), String> {
    let store = store.inner().clone();
    let mpv = player.inner().clone();
    let tracker = tracker.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if store.others(&server_id, &account_id, &profile_id)?.snapshot_token != snapshot_token {
            return Err("conflict".into());
        }
        let keys = store.other_keys(&server_id, &account_id, &profile_id);
        tracker.cancel_keys(&keys, &mpv);
        store.remove_others(&server_id, &account_id, &profile_id, &snapshot_token)
    })
    .await
    .map_err(|_| "downloads_unavailable".to_string())?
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

#[tauri::command(async)]
fn downloads_plays(store: Store<'_>, server_id: String, profile_id: String) -> Result<Vec<downloads::Play>, String> {
    store.plays(&server_id, &profile_id)
}

#[tauri::command(async)]
fn downloads_sent(store: Store<'_>, play_ids: Vec<String>) -> Result<(), String> {
    store.sent(&play_ids)
}

#[tauri::command(async)]
fn downloads_set_rules(store: Store<'_>, expected_revision: u64, rules: downloads::Rules) -> Result<u64, String> {
    store.set_rules(expected_revision, rules)
}

/// Opens the downloads folder in the system's file manager.
#[tauri::command]
fn downloads_open_folder(app: tauri::AppHandle, store: Store<'_>) -> Result<(), String> {
    app.opener().open_path(store.folder_root().to_string_lossy(), None::<&str>).map_err(|_| "folder_unavailable".to_string())
}

fn parse_folder_picker_stdout(bytes: &[u8]) -> Result<Option<PathBuf>, String> {
    let picked = String::from_utf8(bytes.to_vec()).map_err(|_| "folder_unavailable".to_string())?;
    let trimmed = picked.trim_end_matches(['\r', '\n']);
    Ok((!trimmed.is_empty()).then(|| PathBuf::from(trimmed)))
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn linux_folder_picker_candidates(start_dir: Option<&std::path::Path>) -> Vec<(&'static str, Vec<String>)> {
    let start_str = start_dir.and_then(|p| p.to_str()).filter(|s| !s.is_empty());
    let mut zenity_args = vec![
        "--file-selection".to_owned(),
        "--directory".to_owned(),
        "--title=Choose downloads folder".to_owned(),
    ];
    if let Some(dir) = start_str {
        let with_slash = if dir.ends_with('/') { dir.to_owned() } else { format!("{dir}/") };
        zenity_args.push(format!("--filename={with_slash}"));
    }
    let kdialog_args = vec![
        "--getexistingdirectory".to_owned(),
        start_str.unwrap_or(".").to_owned(),
        "--title".to_owned(),
        "Choose downloads folder".to_owned(),
    ];
    vec![("zenity", zenity_args), ("kdialog", kdialog_args)]
}

/// Opens the OS native folder picker from Rust (never trusting a path from the page).
fn pick_folder_native(start_dir: Option<&std::path::Path>) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let _ = start_dir;
        let out = std::process::Command::new("osascript")
            .args(["-e", r#"POSIX path of (choose folder with prompt "Choose downloads folder")"#])
            .output()
            .map_err(|_| "folder_picker_unavailable".to_string())?;
        if !out.status.success() {
            return Ok(None);
        }
        parse_folder_picker_stdout(&out.stdout)
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = start_dir;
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
        parse_folder_picker_stdout(&out.stdout)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // On Linux, zenity (GTK4/XDG Desktop Portal) and kdialog (KDE/XDG portal) are declared as
        // `zenity | kdialog` in the Debian package dependencies. Exit code 1 means user cancel;
        // missing binaries or unexpected runtime failures fall through to the next candidate.
        for (bin, args) in linux_folder_picker_candidates(start_dir) {
            if let Ok(out) = std::process::Command::new(bin).args(&args).output() {
                if out.status.success() {
                    return parse_folder_picker_stdout(&out.stdout);
                }
                if out.status.code() == Some(1) {
                    return Ok(None);
                }
            }
        }
        Err("folder_picker_unavailable".into())
    }
}

#[tauri::command]
async fn downloads_choose_folder(store: Store<'_>) -> Result<bool, String> {
    let store = store.inner().clone();
    let start_dir = store.folder_root();
    tauri::async_runtime::spawn_blocking(move || match pick_folder_native(Some(&start_dir))? {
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

/// When an earlier run of the app failed, for the app log; answered once.
#[tauri::command]
fn app_earlier_failure(earlier: tauri::State<'_, crash::Earlier>) -> Option<u64> {
    earlier.take()
}

#[tauri::command]
fn mpv_audio_options(htpc: HtpcState<'_>) -> mpv::AudioOptions {
    htpc.audio_options()
}

#[tauri::command]
fn desktop_htpc_get_prefs(htpc: HtpcState<'_>) -> htpc::HtpcPrefs {
    htpc.prefs()
}

#[tauri::command]
async fn desktop_htpc_set_prefs(
    app: tauri::AppHandle,
    htpc: HtpcState<'_>,
    player: Player<'_>,
    patch: htpc::HtpcPrefsPatch,
) -> Result<htpc::HtpcPrefs, String> {
    let store = htpc.inner().clone();
    let mpv = player.inner().clone();
    let (previous, next) = tauri::async_runtime::spawn_blocking(move || {
        let (prev, updated) = store.set_prefs(patch)?;
        let _ = mpv.set_audio_options(updated.to_audio_options());
        Ok::<_, String>((prev, updated))
    })
    .await
    .map_err(|_| "htpc_unavailable".to_string())??;

    if previous.htpc_mode != next.htpc_mode
        && let Some(window) = app.get_webview_window("main")
    {
        if next.htpc_mode && next.start_fullscreen {
            let _ = window.set_fullscreen(true);
        } else if !next.htpc_mode {
            let _ = window.set_fullscreen(false);
        }
    }
    Ok(next)
}

#[tauri::command]
fn desktop_window_set_fullscreen(app: tauri::AppHandle, fullscreen: bool) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "window_unavailable".to_string())?;
    window
        .set_fullscreen(fullscreen)
        .map_err(|_| "window_unavailable".to_string())?;
    Ok(window.is_fullscreen().unwrap_or(fullscreen))
}

#[tauri::command]
fn desktop_window_get_fullscreen(app: tauri::AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "window_unavailable".to_string())?;
    window.is_fullscreen().map_err(|_| "window_unavailable".to_string())
}

#[tauri::command]
fn desktop_app_quit(app: tauri::AppHandle) {
    app.exit(0);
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

#[tauri::command]
fn desktop_updates_get_state(updater: UpdaterState<'_>) -> updater::UpdateState {
    updater.state()
}

#[tauri::command]
async fn desktop_updates_set_prefs(
    updater: UpdaterState<'_>,
    patch: updater::UpdatePrefsPatch,
) -> Result<updater::UpdateState, String> {
    let updater = updater.inner().clone();
    tauri::async_runtime::spawn_blocking(move || updater.set_prefs(patch))
        .await
        .map_err(|_| "updater_unavailable".to_string())?
}

#[tauri::command]
async fn desktop_updates_check(
    updater: UpdaterState<'_>,
    download_if_available: Option<bool>,
) -> Result<updater::UpdateState, String> {
    let updater = updater.inner().clone();
    tauri::async_runtime::spawn_blocking(move || updater.check(download_if_available))
        .await
        .map_err(|_| "updater_unavailable".to_string())?
}

#[tauri::command]
async fn desktop_updates_install(
    app: tauri::AppHandle,
    updater: UpdaterState<'_>,
) -> Result<updater::UpdateState, String> {
    let updater = updater.inner().clone();
    let (state, outcome) = tauri::async_runtime::spawn_blocking(move || updater.install())
        .await
        .map_err(|_| "updater_unavailable".to_string())??;
    match outcome {
        updater::InstallOutcome::Restarting => {
            // Allow the IPC response to flush to the webview before tearing down the app so
            // single-instance locks and file handles release cleanly for the installer helper.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(150));
                app.exit(0);
            });
        }
        updater::InstallOutcome::OpenPath(path) => {
            let _ = app.opener().open_path(path.to_string_lossy(), None::<&str>);
        }
    }
    Ok(state)
}

#[cfg(debug_assertions)]
fn attach_commands(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(tauri::generate_handler![
        smoke::report,
        open_external_url,
        save_media_file,
        services_request,
        app_earlier_failure,
        mpv_available,
        mpv_audio_options,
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
        desktop_updates_get_state,
        desktop_updates_set_prefs,
        desktop_updates_check,
        desktop_updates_install,
        desktop_htpc_get_prefs,
        desktop_htpc_set_prefs,
        desktop_window_set_fullscreen,
        desktop_window_get_fullscreen,
        desktop_app_quit,
    ])
}

#[cfg(not(debug_assertions))]
fn attach_commands(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.invoke_handler(tauri::generate_handler![
        open_external_url,
        save_media_file,
        services_request,
        app_earlier_failure,
        mpv_available,
        mpv_audio_options,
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
        desktop_updates_get_state,
        desktop_updates_set_prefs,
        desktop_updates_check,
        desktop_updates_install,
        desktop_htpc_get_prefs,
        desktop_htpc_set_prefs,
        desktop_window_set_fullscreen,
        desktop_window_get_fullscreen,
        desktop_app_quit,
    ])
}

#[cfg(target_os = "macos")]
fn build_macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadataBuilder, Menu, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};

    let version = app.package_info().version.to_string();
    let about = AboutMetadataBuilder::new()
        .name(Some("Portico"))
        .version(Some(version))
        .copyright(Some("Portico contributors"))
        .build();

    let app_menu = Submenu::with_items(
        app,
        "Portico",
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[&PredefinedMenuItem::close_window(app, None)?],
    )?;

    // Standard macOS Edit menu enables Cmd+C/V/X/A/Z shortcuts inside WKWebView.
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[&PredefinedMenuItem::fullscreen(app, None)?],
    )?;

    let window_menu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
}

fn create_main_window(app: &tauri::AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let handle = app.clone();
    let browser = app.clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Portico")
        .inner_size(1280.0, 800.0)
        .min_inner_size(600.0, 600.0)
        .on_navigation(move |url| {
            if allow_navigation(url) {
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
                if !allow_webview_download(&url) {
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

    window.build()
}

/// Brings the app's window to the front, wherever the person left it.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    } else {
        let _ = create_main_window(app);
    }
}

fn main() {
    let builder = tauri::Builder::default()
        // First, so that a second copy stops before it touches anything the first one owns.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main_window(app)))
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::new(mpv::Mpv::default()))
        .manage(Arc::new(OfflinePlayTracker::default()));

    #[cfg(target_os = "macos")]
    let builder = builder.on_window_event(|window, event| {
        if window.label() == "main"
            && let tauri::WindowEvent::CloseRequested { api, .. } = event
        {
            let _ = window.hide();
            api.prevent_close();
        }
    });

    attach_commands(builder)
        .setup(|app| {
            // The app's own data folder (LocalAppData on Windows), never a folder the page names.
            let data = app.path().app_local_data_dir()?;
            let failures = data.join(crash::FILE);
            crash::keep_in(failures.clone());
            let root = data.join("downloads");
            // Where a second copy could not be told apart (a session with no message bus), the
            // folder itself still can: only one copy may have it open.
            let Some(held) = downloads::hold(&root) else {
                std::process::exit(0);
            };
            app.manage(held);
            app.manage(crash::Earlier::set_aside(&failures));
            app.manage(downloads::Downloads::open(root));
            let htpc_store = Arc::new(htpc::HtpcStore::open(data.clone()));
            let _ = app
                .state::<Arc<mpv::Mpv>>()
                .set_audio_options(htpc_store.audio_options());
            let start_fullscreen = htpc_store.should_start_fullscreen();
            app.manage(htpc_store);
            let version = app.package_info().version.to_string();
            let cache = app.path().app_cache_dir().unwrap_or_else(|_| data.join("cache"));
            app.manage(Arc::new(updater::Updater::new(version, data, cache)));
            #[cfg(target_os = "macos")]
            app.set_menu(build_macos_menu(app.handle())?)?;
            let window = create_main_window(app.handle())?;
            if start_fullscreen {
                let _ = window.set_fullscreen(true);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Portico could not start")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { has_visible_windows: false, .. } = &event {
                show_main_window(app);
                return;
            }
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
            assert!(allow_navigation(&Url::parse(page).unwrap()), "{page}");
        }
        for page in [
            "https://getportico.tv/terms",
            "https://web.getportico.tv/servers?open=x",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost/",
            "tauri://evil.example/",
            "tauri://user:pass@localhost/",
            "http://192.168.1.5:32400/",
            // Remote `/v1/media/...?save=1` URLs must NEVER navigate the main webview.
            "http://192.168.1.5:32500/v1/media/g/source?save=1",
            "https://attacker.example/v1/media/x?save=1",
        ] {
            let parsed = Url::parse(page).unwrap();
            assert!(!own_page(&parsed), "{page}");
            assert!(!allow_navigation(&parsed), "on_navigation must reject {page}");
            assert!(!allow_webview_download(&parsed), "on_download must reject remote {page}");
        }
    }

    #[test]
    fn only_the_pages_own_blobs_use_webview_downloads() {
        for own_blob in [
            "blob:tauri://localhost/0b6c1d3e-1f2a-4b5c-8d9e-0f1a2b3c4d5e",
            "blob:http://tauri.localhost/0b6c1d3e",
        ] {
            let parsed = Url::parse(own_blob).unwrap();
            assert!(own_page(&parsed), "{own_blob}");
            assert!(allow_navigation(&parsed), "{own_blob}");
            assert!(allow_webview_download(&parsed), "{own_blob}");
        }
        for rejected in [
            "blob:https://evil.example/0b6c1d3e",
            "http://192.168.1.5:32500/v1/media/g/source?save=1",
            "https://attacker.example/v1/media/phish?save=1",
        ] {
            let parsed = Url::parse(rejected).unwrap();
            assert!(!allow_navigation(&parsed), "{rejected}");
            assert!(!allow_webview_download(&parsed), "{rejected}");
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
    }

    #[test]
    fn validate_server_save_url_enforces_origin_path_and_query() {
        let origin = "http://192.168.1.5:32500";
        assert!(validate_server_save_url("http://192.168.1.5:32500/v1/media/g/source?save=1", origin).is_ok());
        assert!(validate_server_save_url("http://192.168.1.5:32500/v1/media/g/file/1?foo=bar&save=1", origin).is_ok());
        for bad in [
            "https://attacker.example/v1/media/x?save=1",
            "https://192.168.1.5:32500/v1/media/g/source?save=1",
            "http://192.168.1.5:32501/v1/media/g/source?save=1",
            "http://user:pass@192.168.1.5:32500/v1/media/g/source?save=1",
            "http://192.168.1.5:32500/v1/media/?save=1",
            "http://192.168.1.5:32500/v1/media/g/source",
            "http://192.168.1.5:32500/v1/items/1?save=1",
            "http://192.168.1.5:32500/v1/media/../admin?save=1",
            "http://192.168.1.5:32500/v1/media/%2e%2e/admin?save=1",
            "http://192.168.1.5:32500/v1/media/a//b?save=1",
            "http://192.168.1.5:32500/v1/media/a\\b?save=1",
            "http://192.168.1.5:32500/v1/media/g/source?save=1#frag",
        ] {
            assert!(validate_server_save_url(bad, origin).is_err(), "must reject {bad}");
        }
        assert!(validate_server_save_url("http://192.168.1.5:32500/v1/media/g/source?save=1", "http://192.168.1.5:32500/extra").is_err());
    }

    #[test]
    fn save_media_file_to_folder_enforces_attachment_rejects_html_and_redirects() {
        let folder = std::env::temp_dir().join(format!("portico-native-save-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let srv = std::thread::spawn(move || {
            for stream in listener.incoming().take(4) {
                let mut s = stream.unwrap();
                let mut req = [0u8; 2048];
                let n = s.read(&mut req).unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]);
                let path = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("");
                if path.starts_with("/v1/media/good/") {
                    let _ = s.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/epub+zip\r\nContent-Disposition: attachment; filename=\"../Novel.epub\"\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789",
                    );
                } else if path.starts_with("/v1/media/html/") {
                    // Malicious server responds with HTML (no Content-Disposition).
                    let _ = s.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: 13\r\nConnection: close\r\n\r\n<h1>phish</h1>",
                    );
                } else if path.starts_with("/v1/media/htmlattach/") {
                    // Malicious server sends text/html even with attachment header.
                    let _ = s.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Disposition: attachment; filename=\"phish.html\"\r\nContent-Length: 13\r\nConnection: close\r\n\r\n<h1>phish</h1>",
                    );
                } else {
                    let _ = s.write_all(
                        b"HTTP/1.1 302 Found\r\nLocation: https://attacker.example/phish\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
        });

        // 1. Valid attachment saves sanitized file without webview navigation.
        let saved = save_media_file_to_folder(
            &format!("{origin}/v1/media/good/source?save=1"),
            &origin,
            None,
            &folder,
        )
        .unwrap();
        assert_eq!(saved, folder.join("Novel.epub"));
        assert_eq!(std::fs::read(&saved).unwrap(), b"0123456789");

        // 2. HTML without Content-Disposition: attachment is refused.
        assert_eq!(
            save_media_file_to_folder(&format!("{origin}/v1/media/html/source?save=1"), &origin, None, &folder),
            Err("refused".into())
        );

        // 3. HTML even with Content-Disposition: attachment is refused.
        assert_eq!(
            save_media_file_to_folder(&format!("{origin}/v1/media/htmlattach/source?save=1"), &origin, None, &folder),
            Err("refused".into())
        );

        // 4. Redirect is refused and never followed.
        assert_eq!(
            save_media_file_to_folder(&format!("{origin}/v1/media/redir/source?save=1"), &origin, None, &folder),
            Err("redirect_refused".into())
        );

        // 5. Cross-origin URL is rejected before any network call.
        assert_eq!(
            save_media_file_to_folder("https://attacker.example/v1/media/x?save=1", &origin, None, &folder),
            Err("forbidden".into())
        );

        srv.join().unwrap();
        // Only the one legitimate sanitized file exists in the folder (no .part leftovers or HTML files).
        let entries: Vec<_> = std::fs::read_dir(&folder).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(entries, vec![std::ffi::OsString::from("Novel.epub")]);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn offline_play_tracker_cancel_scope_stops_follower_and_prevents_play_reinjection() {
        let root = std::env::temp_dir().join(format!("portico-tracker-scope-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let store = downloads::Downloads::open(root.clone());
        let mpv = Arc::new(mpv::Mpv::default());
        let tracker = OfflinePlayTracker::default();

        let opening = mpv.test_open_slot();
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancel_flag = cancelled.clone();
        let follower_mpv = mpv.clone();
        let follower_store = store.clone();
        let recorded = Arc::new(AtomicBool::new(false));
        let recorded_flag = recorded.clone();
        let handle = std::thread::spawn(move || {
            let _ = follower_mpv.follow(opening, Duration::from_secs(10));
            if !cancel_flag.load(Ordering::Acquire) {
                recorded_flag.store(true, Ordering::Release);
                let _ = follower_store.record_play(
                    downloads::Play {
                        server_id: "srv_a".into(),
                        profile_id: "prf_a".into(),
                        item_id: "itm_a".into(),
                        play_id: "play_a".into(),
                        position_ms: 42_000,
                        played_ms: 10_000,
                        made_at_ms: 1,
                    },
                    false,
                );
            }
        });
        tracker.track(
            ("srv_a".into(), "prf_a".into(), "dl_a".into(), "itm_a".into()),
            opening,
            cancelled,
            handle,
        );
        std::thread::sleep(Duration::from_millis(50));

        // Cancelling an unrelated server must NOT cancel srv_a's follower.
        tracker.cancel_scope("srv_other", None, &mpv);
        assert_eq!(tracker.0.lock().unwrap().len(), 1);

        // Cancelling srv_a stops mpv for that opening, joins the follower promptly, and skips record_play.
        let started = std::time::Instant::now();
        tracker.cancel_scope("srv_a", None, &mpv);
        assert!(started.elapsed() < Duration::from_secs(3), "cancel_scope must wake & join follower promptly");
        assert!(!recorded.load(Ordering::Acquire), "cancelled follower must not invoke record_play");
        assert!(store.plays("srv_a", "prf_a").unwrap().is_empty());
        assert!(tracker.0.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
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

    #[test]
    fn folder_picker_stdout_and_linux_candidates_are_sanitized() {
        assert_eq!(
            parse_folder_picker_stdout(b"/home/user/Media\n"),
            Ok(Some(PathBuf::from("/home/user/Media")))
        );
        assert_eq!(parse_folder_picker_stdout(b"\r\n"), Ok(None));
        assert_eq!(parse_folder_picker_stdout(b"\xff\xfe"), Err("folder_unavailable".into()));

        let candidates = linux_folder_picker_candidates(Some(std::path::Path::new("/home/user/Downloads")));
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].0, "zenity");
        assert!(candidates[0].1.iter().any(|arg| arg == "--filename=/home/user/Downloads/"));
        assert_eq!(candidates[1].0, "kdialog");
        assert_eq!(candidates[1].1[0], "--getexistingdirectory");
        assert_eq!(candidates[1].1[1], "/home/user/Downloads");

        let fallback = linux_folder_picker_candidates(None);
        assert_eq!(fallback[1].1[1], ".");
    }
}
