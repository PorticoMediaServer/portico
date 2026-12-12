//! Downloads kept inside the app (downloads rule 3): each title's files in a folder of its own
//! under the app's data folder, and one index of what is there. Files are fetched here, by byte
//! range, so a lost connection or a restart carries on where it stopped; the page never handles
//! the bytes. What to fetch, and when to remove, comes from the server (`/v1/downloads/sync`).
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Maximum concurrent download workers active at once.
pub const MAX_CONCURRENT_DOWNLOADS: usize = 2;

/// HTTP timeouts so stalled connections never wedge download workers forever.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SAME_ORIGIN_REDIRECTS: usize = 5;
const MAX_FILES_PER_ASK: usize = 256;
const MAX_READ_FILE_BYTES: u64 = 64 << 20;
const MAX_ARTWORK_BYTES: u64 = 4 << 20;
const MAX_PLAYS_STORED: usize = 4096;
const MAX_STREAM_GRANTS: usize = 256;
const MAX_STREAM_CONNECTIONS: usize = 32;
/// Marker file placed inside every title directory created by Portico so startup cleanup in
/// user-chosen custom folders never touches unrelated files or folders.
const FOLDER_MARKER: &str = ".portico-download";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct File {
    pub name: String,
    pub bytes: u64,
    pub done: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sha256: String,
    /// Server strong ETag observed for this file so byte-range resumes always send `If-Range`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub etag: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    #[serde(default)]
    pub remove_watched: bool,
    #[serde(default)]
    pub unmetered_only: bool,
    #[serde(default)]
    pub limit_bytes: u64,
}

fn default_rules_revision() -> u64 {
    1
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub server_id: String,
    /// The account the profile belongs to (empty for a download kept before it was recorded).
    #[serde(default)]
    pub account_id: String,
    pub profile_id: String,
    pub download_id: String,
    pub item_id: String,
    pub quality: String,
    /// The title's facts as the page shows them; this side never reads them.
    pub title: Value,
    pub files: Vec<File>,
    /// queued (waiting for room or concurrency slot), downloading, paused, failed or ready.
    pub state: String,
    /// The server has been told the whole file is here.
    pub received: bool,
    pub added_ms: u64,
    /// Where Play starts: the person's place when it was downloaded, then where each play here left it.
    #[serde(default)]
    pub position_ms: u64,
    /// Its picture is kept beside the files.
    #[serde(default)]
    pub artwork: bool,
    /// The subtitle files kept beside it (names in its folder), for mpv to offer.
    #[serde(default)]
    pub subtitles: Vec<String>,
    /// Chapters, skip markers, audio track metadata, and lyrics persisted for offline playback.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chapters: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markers: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audio: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lyrics: Vec<Value>,
    /// Bounded exponential backoff metadata for automatic retries of transient failures.
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub retry_count: u32,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub retry_after_ms: u64,
    /// Optional custom root captured when this entry was created so folder changes never orphan it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_root: Option<PathBuf>,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}
fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

/// Classification of downloaded media so only video routes to mpv; books & audio use web paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Video,
    Audio,
    Book,
}

/// A playing of a downloaded title, kept until the server has it (through the state batch).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Play {
    pub server_id: String,
    pub profile_id: String,
    pub item_id: String,
    pub play_id: String,
    pub position_ms: u64,
    pub played_ms: u64,
    pub made_at_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    entries: Vec<Entry>,
    #[serde(default)]
    plays: Vec<Play>,
    /// Until when downloads play with no server, per server and profile (from `sync`).
    playable_until_ms: HashMap<String, u64>,
    /// Forward-only high-water clock mark so rolling the system clock back never extends offline access.
    #[serde(default)]
    clock_floor_ms: u64,
    #[serde(default)]
    rules: Rules,
    #[serde(default = "default_rules_revision")]
    rules_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custom_folder: Option<PathBuf>,
}

impl Default for Index {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            plays: Vec::new(),
            playable_until_ms: HashMap::new(),
            clock_floor_ms: 0,
            rules: Rules::default(),
            rules_revision: default_rules_revision(),
            custom_folder: None,
        }
    }
}

/// One file to fetch: the address the server gave for it, its size, its container, and optional SHA-256.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Fetch {
    pub url: String,
    pub bytes: u64,
    pub container: String,
    #[serde(default)]
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub server_id: String,
    #[serde(default)]
    pub account_id: String,
    pub profile_id: String,
    pub download_id: String,
    pub item_id: String,
    pub quality: String,
    pub title: Value,
    pub files: Vec<Fetch>,
    /// The person's place in the title when it was downloaded.
    #[serde(default)]
    pub position_ms: u64,
    /// The title's picture for the Downloads list (its server address), kept beside the files.
    #[serde(default)]
    pub artwork: Option<String>,
    /// The subtitles that are files of their own (beside the title's file, or downloaded for it),
    /// kept beside it so they play with no server (downloads rule 26).
    #[serde(default)]
    pub subtitles: Vec<Subtitle>,
    #[serde(default)]
    pub chapters: Vec<Value>,
    #[serde(default)]
    pub markers: Vec<Value>,
    #[serde(default)]
    pub audio: Vec<Value>,
    #[serde(default)]
    pub lyrics: Vec<Value>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Subtitle {
    pub url: String,
    pub format: String,
    #[serde(default)]
    pub language: String,
}

/// The disk the downloads are on, and what Portico's downloads take of it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub total_bytes: u64,
    pub free_bytes: u64,
    /// Everything Portico has fetched here, for every server, account and profile.
    pub used_bytes: u64,
    /// What other profiles of this account on this server have here (downloads rule 27).
    pub other_downloads_bytes: u64,
}

/// The other profiles' downloads as they were when the person was asked, to remove only those.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Others {
    pub snapshot_token: String,
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub playable_until_ms: u64,
    pub clock_floor_ms: u64,
    pub rules: Rules,
    pub rules_revision: u64,
    pub folder: String,
}

#[derive(Clone)]
struct ActiveWorker {
    stop: Arc<AtomicBool>,
    deleted: Arc<AtomicBool>,
    requeue: Arc<AtomicBool>,
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl ActiveWorker {
    fn new() -> Self {
        Self {
            stop: Arc::new(AtomicBool::new(false)),
            deleted: Arc::new(AtomicBool::new(false)),
            requeue: Arc::new(AtomicBool::new(false)),
            done: Arc::new((Mutex::new(false), Condvar::new())),
        }
    }

    fn mark_done(&self) {
        if let Ok(mut finished) = self.done.0.lock() {
            *finished = true;
            self.done.1.notify_all();
        }
    }

    fn wait_done(&self, timeout: Duration) {
        if let Ok(mut finished) = self.done.0.lock() {
            let deadline = Instant::now() + timeout;
            while !*finished {
                let Some(left) = deadline.checked_duration_since(Instant::now()) else { break };
                match self.done.1.wait_timeout(finished, left) {
                    Ok((guard, _)) => finished = guard,
                    Err(_) => break,
                }
            }
        }
    }
}

struct QueuedJob {
    label: String,
    key: (String, String, String, String),
    urls: Vec<String>,
    artwork: Option<String>,
    subtitles: Vec<Subtitle>,
}

#[derive(Default)]
struct Scheduler {
    active: HashMap<String, ActiveWorker>,
    pending: VecDeque<QueuedJob>,
}

#[derive(Clone)]
struct StreamGrant {
    key: (String, String, String, String),
    file_index: usize,
    mime: String,
}

#[derive(Default)]
struct GrantStore {
    map: HashMap<String, StreamGrant>,
    order: VecDeque<String>,
}

impl GrantStore {
    fn insert(&mut self, token: String, grant: StreamGrant) {
        while self.map.len() >= MAX_STREAM_GRANTS {
            let Some(oldest) = self.order.pop_front() else { break };
            self.map.remove(&oldest);
        }
        self.order.push_back(token.clone());
        self.map.insert(token, grant);
    }

    fn get(&self, token: &str) -> Option<StreamGrant> {
        self.map.get(token).cloned()
    }

    fn revoke_key(&mut self, key: (&str, &str, &str, &str)) {
        self.map.retain(|_, g| (g.key.0.as_str(), g.key.1.as_str(), g.key.2.as_str(), g.key.3.as_str()) != key);
        self.order.retain(|t| self.map.contains_key(t));
    }

    fn revoke_scope(&mut self, server: &str, profile: Option<&str>) {
        self.map.retain(|_, g| !(g.key.0 == server && profile.is_none_or(|p| g.key.1 == p)));
        self.order.retain(|t| self.map.contains_key(t));
    }
}

struct LocalStreamServer {
    port: u16,
    grants: Arc<Mutex<GrantStore>>,
}

pub struct Downloads {
    root: PathBuf,
    index: Mutex<Index>,
    scheduler: Mutex<Scheduler>,
    /// The disk's free room (`disk::free`; a test gives its own).
    free: fn(&Path) -> Option<u64>,
    max_concurrent: usize,
    metered: AtomicBool,
    stream_server: Mutex<Option<Arc<LocalStreamServer>>>,
}

pub fn valid_id(value: &str) -> Result<&str, String> {
    if value.is_empty() || value.len() > 128 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err("invalid_command".into());
    }
    Ok(value)
}

fn id(value: &str) -> Result<&str, String> {
    valid_id(value)
}

fn is_safe_leaf_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.chars().any(|c| c.is_control())
}

fn valid_web_url(url: &str) -> bool {
    if url.is_empty() || url.len() > 8192 || url.chars().any(|c| c.is_control()) {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else { return false };
    matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some()
        && parsed.username().is_empty()
        && parsed.password().is_none()
}

/// Allowlist of safe media and ebook extensions; unknown or executable extensions become `"bin"`.
fn sanitize_container_ext(raw: &str) -> &'static str {
    let clean: String = raw.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect::<String>().to_ascii_lowercase();
    match clean.as_str() {
        "mkv" => "mkv",
        "mp4" => "mp4",
        "m4v" => "m4v",
        "mov" => "mov",
        "webm" => "webm",
        "avi" => "avi",
        "ts" => "ts",
        "m2ts" => "m2ts",
        "wmv" => "wmv",
        "flv" => "flv",
        "ogv" => "ogv",
        "mpg" => "mpg",
        "mpeg" => "mpeg",
        "mp3" => "mp3",
        "flac" => "flac",
        "m4a" => "m4a",
        "m4b" => "m4b",
        "ogg" => "ogg",
        "opus" => "opus",
        "wav" => "wav",
        "aac" => "aac",
        "wma" => "wma",
        "aiff" => "aiff",
        "alac" => "alac",
        "weba" => "weba",
        "epub" => "epub",
        "pdf" => "pdf",
        "cbz" => "cbz",
        "cbr" => "cbr",
        "cb7" => "cb7",
        "cbt" => "cbt",
        "mobi" => "mobi",
        "azw" => "azw",
        "azw3" => "azw3",
        "txt" => "txt",
        _ => "bin",
    }
}

/// Allowlist of subtitle formats that may be written beside a download.
fn sanitize_subtitle_ext(raw: &str) -> Option<&'static str> {
    let clean: String = raw.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect::<String>().to_ascii_lowercase();
    match clean.as_str() {
        "srt" => Some("srt"),
        "vtt" => Some("vtt"),
        "webvtt" => Some("vtt"),
        "subrip" => Some("srt"),
        "ass" => Some("ass"),
        "ssa" => Some("ssa"),
        "sub" => Some("sub"),
        "sup" => Some("sup"),
        "idx" => Some("idx"),
        "smi" => Some("smi"),
        "sami" => Some("sami"),
        "ttml" => Some("ttml"),
        "dfxp" => Some("dfxp"),
        "sbv" => Some("sbv"),
        "lrc" => Some("lrc"),
        _ => None,
    }
}

/// Extensions safe to pass to the OS default document viewer via `downloads_open_file`.
/// Explicitly excludes executables, scripts, HTML/XHTML, and generic `.bin` files.
fn is_openable_book_ext(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    matches!(ext.as_str(), "epub" | "pdf" | "cbz" | "cbr" | "cb7" | "cbt" | "mobi" | "azw" | "azw3" | "txt")
}

/// Opens a regular file for reading without following symlinks.
fn open_regular_read(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path)?
    };
    #[cfg(not(unix))]
    let file = {
        let meta = std::fs::symlink_metadata(path)?;
        if !meta.file_type().is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
        }
        std::fs::File::open(path)?
    };
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

/// Opens a regular file for writing without following symlinks.
fn open_regular_write(path: &Path, append: bool, truncate: bool) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).write(true).append(append).truncate(truncate);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = std::fs::symlink_metadata(path)
            && !meta.file_type().is_file()
        {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
        }
    }
    let file = opts.open(path)?;
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

fn write_atomic_file(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut tmp_os = dest.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let tmp = PathBuf::from(tmp_os);
    let write_res = (|| -> std::io::Result<()> {
        let mut file = open_regular_write(&tmp, false, true)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("storage_unavailable".into());
    }
    if std::fs::rename(&tmp, dest).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("storage_unavailable".into());
    }
    Ok(())
}

fn ensure_folder_with_marker(folder: &Path) -> Result<(), String> {
    std::fs::create_dir_all(folder).map_err(|_| "storage_unavailable".to_string())?;
    let marker = folder.join(FOLDER_MARKER);
    if marker.symlink_metadata().is_err() {
        let _ = open_regular_write(&marker, false, false);
    }
    Ok(())
}

/// Parses an HTTP `Content-Range: bytes <start>-<end>/<total|*>` header.
fn parse_content_range(header: &str) -> Option<(u64, u64, Option<u64>)> {
    let rest = header.trim().strip_prefix("bytes ")?.trim();
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_s, end_s) = range_part.trim().split_once('-')?;
    let start = start_s.trim().parse::<u64>().ok()?;
    let end = end_s.trim().parse::<u64>().ok()?;
    if start > end {
        return None;
    }
    let total = if total_part.trim() == "*" {
        None
    } else {
        let t = total_part.trim().parse::<u64>().ok()?;
        if end >= t {
            return None;
        }
        Some(t)
    };
    Some((start, end, total))
}

fn valid_sha256(value: &str) -> bool {
    value.is_empty() || (value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn scope(server: &str, profile: &str) -> String {
    format!("{server}/{profile}")
}

fn key_label(key: (&str, &str, &str, &str)) -> String {
    format!("{}/{}/{}/{}", key.0, key.1, key.2, key.3)
}

/// Another profile of the same account on the same server: never this one, never another account's.
fn other(e: &Entry, server: &str, account: &str, profile: &str) -> bool {
    e.server_id == server && !account.is_empty() && e.account_id == account && e.profile_id != profile
}

/// Room left free on the disk beyond any download.
const MARGIN: u64 = 1 << 30;

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn download_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_recv_response(Some(RESPONSE_TIMEOUT))
            .timeout_per_read(Some(READ_TIMEOUT))
            .build()
            .into()
    })
}

fn metadata_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .into()
    })
}

fn same_origin(a: &tauri::Url, b: &tauri::Url) -> bool {
    a.host_str().is_some()
        && a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

fn is_strong_etag(etag: &str) -> bool {
    let trimmed = etag.trim();
    trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') && !trimmed.to_ascii_lowercase().starts_with("w/")
}

fn part_path_for(final_path: &Path) -> PathBuf {
    let mut os = final_path.as_os_str().to_os_string();
    os.push(".part");
    PathBuf::from(os)
}

fn mime_for_file(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "mp3" => "audio/mpeg",
        "m4a" | "m4b" | "aac" => "audio/mp4",
        "flac" => "audio/flac",
        "ogg" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "weba" => "audio/webm",
        "mp4" | "m4v" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "epub" => "application/epub+zip",
        "pdf" => "application/pdf",
        "cbz" => "application/vnd.comicbook+zip",
        _ => "application/octet-stream",
    }
}

/// Performs an HTTP GET following only same-origin redirects (up to `MAX_SAME_ORIGIN_REDIRECTS`).
/// Cross-origin redirects are rejected so grant URLs and tokens never leave the media server.
fn get_same_origin(
    agent: &ureq::Agent,
    url: &str,
    range: Option<&str>,
    if_range: Option<&str>,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    if !valid_web_url(url) {
        return Err("invalid_command".into());
    }
    let mut current = tauri::Url::parse(url).map_err(|_| "invalid_command".to_string())?;
    for _ in 0..=MAX_SAME_ORIGIN_REDIRECTS {
        let mut request = agent.get(current.as_str());
        if let Some(range) = range {
            request = request.header("Range", range);
        }
        if let Some(if_range) = if_range {
            request = request.header("If-Range", if_range);
        }
        let response = request.call().map_err(|_| "unreachable".to_string())?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = response.headers().get("location").and_then(|v| v.to_str().ok()) else {
                return Err("refused".into());
            };
            let next = current.join(location).map_err(|_| "refused".to_string())?;
            if !matches!(next.scheme(), "http" | "https")
                || !same_origin(&current, &next)
                || !next.username().is_empty()
                || next.password().is_some()
            {
                return Err("refused".into());
            }
            current = next;
            continue;
        }
        return Ok(response);
    }
    Err("refused".into())
}

/// Classifies a downloaded title as Video, Audio, or Book so only Video routes to mpv.
pub fn classify_media(title: &Value, files: &[File]) -> MediaKind {
    let ext = files
        .first()
        .and_then(|f| Path::new(&f.name).extension().and_then(|e| e.to_str()))
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_book_ext = matches!(
        ext.as_str(),
        "epub" | "pdf" | "cbz" | "cbr" | "cb7" | "cbt" | "mobi" | "azw" | "azw3" | "txt" | "html" | "xhtml"
    );
    let is_audio_ext = matches!(
        ext.as_str(),
        "mp3" | "flac" | "m4a" | "m4b" | "ogg" | "opus" | "wav" | "aac" | "wma" | "aiff" | "alac" | "weba"
    );
    let is_video_ext = matches!(
        ext.as_str(),
        "mkv" | "mp4" | "m4v" | "mov" | "webm" | "avi" | "ts" | "m2ts" | "wmv" | "flv" | "ogv" | "mpg" | "mpeg"
    );
    if is_book_ext {
        return MediaKind::Book;
    }
    let kind = title.get("kind").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    match kind.as_str() {
        "book" | "ebook" | "comic" | "comic_issue" | "magazine" | "newspaper" | "periodical" | "issue" => {
            if is_audio_ext { MediaKind::Audio } else { MediaKind::Book }
        }
        "book_part" => {
            if is_audio_ext { MediaKind::Audio } else if is_video_ext { MediaKind::Video } else { MediaKind::Book }
        }
        "song" | "track" | "album" | "audiobook" | "audiobook_file" | "chapter" => MediaKind::Audio,
        "movie" | "episode" | "clip" | "trailer" | "extra" | "video" | "music_video" => MediaKind::Video,
        _ => {
            if is_audio_ext {
                MediaKind::Audio
            } else {
                MediaKind::Video
            }
        }
    }
}

/// Sums actual bytes of every regular non-symlink file in a title's folder.
fn dir_file_bytes(folder: &Path) -> u64 {
    let Ok(read_dir) = std::fs::read_dir(folder) else { return 0 };
    read_dir
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|ft| ft.is_file()))
        .filter_map(|e| std::fs::symlink_metadata(e.path()).ok())
        .filter(|m| m.file_type().is_file())
        .map(|m| m.len())
        .sum()
}

/// Minimal FIPS 180-4 streaming SHA-256 for verifying downloaded files without extra crate churn.
pub struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffer_len: usize,
    total_bytes: u64,
}

impl Sha256 {
    const H0: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    pub fn new() -> Self {
        Self { state: Self::H0, buffer: [0u8; 64], buffer_len: 0, total_bytes: 0 }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*chunk);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for (i, &word) in w.iter().enumerate() {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(Self::K[i]).wrapping_add(word);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, delta) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(delta);
        }
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u64);
        if self.buffer_len > 0 {
            let take = (64 - self.buffer_len).min(data.len());
            self.buffer[self.buffer_len..self.buffer_len + take].copy_from_slice(&data[..take]);
            self.buffer_len += take;
            data = &data[take..];
            if self.buffer_len == 64 {
                let block = self.buffer;
                Self::compress(&mut self.state, &block);
                self.buffer_len = 0;
            }
        }
        let (chunks, rem) = data.as_chunks::<64>();
        for block in chunks {
            Self::compress(&mut self.state, block);
        }
        if !rem.is_empty() {
            self.buffer[..rem.len()].copy_from_slice(rem);
            self.buffer_len = rem.len();
        }
    }

    pub fn finalize_hex(mut self) -> String {
        let total_bits = self.total_bytes.wrapping_mul(8);
        self.buffer[self.buffer_len] = 0x80;
        self.buffer_len += 1;
        if self.buffer_len > 56 {
            self.buffer[self.buffer_len..].fill(0);
            let block = self.buffer;
            Self::compress(&mut self.state, &block);
            self.buffer_len = 0;
        }
        self.buffer[self.buffer_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&total_bits.to_be_bytes());
        let block = self.buffer;
        Self::compress(&mut self.state, &block);
        let mut hex = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{word:08x}");
        }
        hex
    }
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = open_regular_read(path).map_err(|_| "storage_unavailable".to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| "storage_unavailable".to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

impl Downloads {
    pub fn open(root: PathBuf) -> Arc<Downloads> {
        Self::open_with(root, crate::disk::free)
    }

    fn open_with(root: PathBuf, free: fn(&Path) -> Option<u64>) -> Arc<Downloads> {
        Self::open_with_limit(root, free, MAX_CONCURRENT_DOWNLOADS)
    }

    fn load_index(root: &Path) -> (Index, bool, bool) {
        let index_path = root.join("index.json");
        let backup_path = root.join("index.json.bak");
        match std::fs::read(&index_path) {
            Ok(bytes) => match serde_json::from_slice::<Index>(&bytes) {
                Ok(parsed) => (parsed, true, false),
                Err(_) => {
                    // Quarantine corrupt index and attempt recovery from the last good backup.
                    let _ = std::fs::rename(&index_path, root.join("index.json.corrupt"));
                    if let Ok(bak) = std::fs::read(&backup_path)
                        && let Ok(recovered) = serde_json::from_slice::<Index>(&bak)
                    {
                        return (recovered, true, true);
                    }
                    // Unrecoverable corruption: start empty but skip destructive orphan sweeping so
                    // existing downloaded media files on disk are not wiped blindly.
                    (Index::default(), false, false)
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Ok(bak) = std::fs::read(&backup_path)
                    && let Ok(recovered) = serde_json::from_slice::<Index>(&bak)
                {
                    return (recovered, true, true);
                }
                (Index::default(), true, false)
            }
            Err(_) => (Index::default(), false, false),
        }
    }

    fn open_with_limit(root: PathBuf, free: fn(&Path) -> Option<u64>, max_concurrent: usize) -> Arc<Downloads> {
        let _ = std::fs::remove_file(root.join("index.json.tmp"));
        let _ = std::fs::remove_file(root.join("index.json.bak.tmp"));
        let (index, sweep_orphans, recovered_from_backup) = Self::load_index(&root);
        let downloads = Arc::new(Downloads {
            root,
            index: Mutex::new(index),
            scheduler: Mutex::new(Scheduler::default()),
            free,
            max_concurrent: max_concurrent.max(1),
            metered: AtomicBool::new(false),
            stream_server: Mutex::new(None),
        });
        downloads.reconcile_on_startup(sweep_orphans, recovered_from_backup);
        downloads
    }

    /// Startup sweep: validates/deduplicates index entries, transitions interrupted fetches to
    /// paused, removes orphan `.tmp` files and unindexed Portico directories (never following
    /// symlinks and never sweeping unmarked user directories in custom folders), and reconciles
    /// on-disk file sizes with the index.
    fn reconcile_on_startup(&self, sweep_orphans: bool, recovered_from_backup: bool) {
        let Ok(mut index) = self.index.lock() else { return };
        let mut changed = recovered_from_backup;
        if let Some(custom) = &index.custom_folder
            && (!custom.is_absolute() || custom.to_str().is_none())
        {
            index.custom_folder = None;
            changed = true;
        }
        // Validate entry IDs/filenames and deduplicate identical keys from any corrupt index.
        let mut seen_keys = HashSet::new();
        let before_len = index.entries.len();
        index.entries.retain_mut(|entry| {
            let ids_ok = id(&entry.server_id).is_ok()
                && id(&entry.profile_id).is_ok()
                && id(&entry.download_id).is_ok()
                && id(&entry.item_id).is_ok();
            let files_ok = !entry.files.is_empty() && entry.files.iter().all(|f| is_safe_leaf_name(&f.name));
            let root_ok = entry
                .storage_root
                .as_ref()
                .is_none_or(|p| p.is_absolute() && p.to_str().is_some());
            if !ids_ok || !files_ok || !root_ok {
                return false;
            }
            let subs_before = entry.subtitles.len();
            entry.subtitles.retain(|s| is_safe_leaf_name(s));
            if entry.subtitles.len() != subs_before {
                changed = true;
            }
            seen_keys.insert((
                entry.server_id.clone(),
                entry.profile_id.clone(),
                entry.download_id.clone(),
                entry.item_id.clone(),
            ))
        });
        if index.entries.len() != before_len {
            changed = true;
        }

        let mut live_folders = HashSet::new();
        let mut roots_to_sweep = vec![self.root.clone()];
        if let Some(custom) = &index.custom_folder
            && custom != &self.root
        {
            roots_to_sweep.push(custom.clone());
        }
        for entry in &mut index.entries {
            if entry.state == "downloading" {
                entry.state = "paused".into();
                changed = true;
            }
            let folder = self.folder(entry);
            if let Some(base) = &entry.storage_root
                && !roots_to_sweep.contains(base)
            {
                roots_to_sweep.push(base.clone());
            }
            live_folders.insert(folder.clone());
            // Remove leftover .tmp regular files inside entry folders (e.g., artwork.tmp).
            if let Ok(read_dir) = std::fs::read_dir(&folder) {
                for item in read_dir.flatten() {
                    if item.file_type().is_ok_and(|ft| ft.is_file())
                        && item.path().extension().and_then(|e| e.to_str()) == Some("tmp")
                    {
                        let _ = std::fs::remove_file(item.path());
                    }
                }
            }
            // Reconcile file progress on disk (never trusting symlinks).
            if entry.state == "ready" {
                let intact = entry.files.iter().all(|f| {
                    std::fs::symlink_metadata(folder.join(&f.name))
                        .is_ok_and(|m| m.file_type().is_file() && m.len() == f.bytes)
                });
                if !intact {
                    entry.state = "failed".into();
                    for f in &mut entry.files {
                        let len = std::fs::symlink_metadata(folder.join(&f.name))
                            .ok()
                            .filter(|m| m.file_type().is_file())
                            .map(|m| m.len())
                            .unwrap_or(0);
                        f.done = len.min(f.bytes);
                    }
                    changed = true;
                }
            } else {
                for f in &mut entry.files {
                    let final_path = folder.join(&f.name);
                    let part_path = part_path_for(&final_path);
                    let regular_len = |p: &Path| {
                        std::fs::symlink_metadata(p)
                            .ok()
                            .filter(|m| m.file_type().is_file())
                            .map(|m| m.len())
                    };
                    let actual = regular_len(&final_path)
                        .or_else(|| regular_len(&part_path))
                        .map(|len| len.min(f.bytes))
                        .unwrap_or(0);
                    if actual != f.done {
                        f.done = actual;
                        changed = true;
                    }
                }
            }
        }
        if changed {
            self.save(&index);
        }
        drop(index);

        if !sweep_orphans {
            return;
        }

        // Sweep unindexed title directories under <root>/<server>/<profile>/<title>.
        // Never traverse symlinks. In non-default (user-chosen custom) roots, ONLY remove
        // directories explicitly created by Portico (containing FOLDER_MARKER) so unrelated user
        // files and folders are never touched.
        for base in roots_to_sweep {
            let is_default_root = base == self.root;
            let Ok(servers) = std::fs::read_dir(&base) else { continue };
            for server_entry in servers.flatten() {
                if !server_entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                    continue;
                }
                let server_path = server_entry.path();
                let Ok(profiles) = std::fs::read_dir(&server_path) else { continue };
                let mut removed_in_server = false;
                for profile_entry in profiles.flatten() {
                    if !profile_entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                        continue;
                    }
                    let profile_path = profile_entry.path();
                    let Ok(titles) = std::fs::read_dir(&profile_path) else { continue };
                    let mut removed_in_profile = false;
                    for title_entry in titles.flatten() {
                        let title_path = title_entry.path();
                        if live_folders.contains(&title_path) {
                            continue;
                        }
                        let Ok(ft) = title_entry.file_type() else { continue };
                        if is_default_root {
                            if ft.is_dir() {
                                if std::fs::remove_dir_all(&title_path).is_ok() {
                                    removed_in_profile = true;
                                }
                            } else if std::fs::remove_file(&title_path).is_ok() {
                                removed_in_profile = true;
                            }
                        } else if ft.is_dir()
                            && std::fs::symlink_metadata(title_path.join(FOLDER_MARKER))
                                .is_ok_and(|m| m.file_type().is_file())
                            && std::fs::remove_dir_all(&title_path).is_ok()
                        {
                            removed_in_profile = true;
                        }
                    }
                    if (is_default_root || removed_in_profile)
                        && std::fs::read_dir(&profile_path).is_ok_and(|mut it| it.next().is_none())
                        && std::fs::remove_dir(&profile_path).is_ok()
                    {
                        removed_in_server = true;
                    }
                }
                if (is_default_root || removed_in_server)
                    && std::fs::read_dir(&server_path).is_ok_and(|mut it| it.next().is_none())
                {
                    let _ = std::fs::remove_dir(&server_path);
                }
            }
        }
    }

    fn active_root(&self, index: &Index) -> PathBuf {
        index.custom_folder.clone().unwrap_or_else(|| self.root.clone())
    }

    fn folder(&self, e: &Entry) -> PathBuf {
        let base = e.storage_root.as_deref().unwrap_or(&self.root);
        base.join(&e.server_id).join(&e.profile_id).join(format!("{}-{}", e.download_id, e.item_id))
    }

    fn entry_bytes(&self, e: &Entry) -> u64 {
        let indexed: u64 = e.files.iter().map(|f| f.done).sum();
        let disk = dir_file_bytes(&self.folder(e));
        disk.max(indexed)
    }

    fn save(&self, index: &Index) {
        let _ = std::fs::create_dir_all(&self.root);
        let index_path = self.root.join("index.json");
        let temporary = self.root.join("index.json.tmp");
        let Ok(bytes) = serde_json::to_vec(index) else { return };
        let written = (|| -> std::io::Result<()> {
            let mut file = open_regular_write(&temporary, false, true)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            Ok(())
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&temporary);
            return;
        }
        // Snapshot the previous valid index.json into index.json.bak before replacing it so
        // power loss or external corruption can recover on the next launch.
        if let Ok(prev) = std::fs::read(&index_path) {
            let _ = write_atomic_file(&self.root.join("index.json.bak"), &prev);
        }
        if std::fs::rename(&temporary, &index_path).is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
    }

    fn effective_now(&self, index: &mut Index) -> u64 {
        let wall = now_ms();
        let effective = wall.max(index.clock_floor_ms);
        if effective > index.clock_floor_ms {
            let should_persist = effective.saturating_sub(index.clock_floor_ms) >= 60_000;
            index.clock_floor_ms = effective;
            if should_persist {
                self.save(index);
            }
        }
        effective
    }

    fn change(&self, key: (&str, &str, &str, &str), apply: impl FnOnce(&mut Entry)) -> Result<(), String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let entry = index
            .entries
            .iter_mut()
            .find(|e| (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) == key)
            .ok_or("download_not_found")?;
        apply(entry);
        self.save(&index);
        Ok(())
    }

    pub fn list(&self, server: &str, profile: &str) -> Result<Listing, String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let clock_floor_ms = self.effective_now(&mut index);
        let folder = self.active_root(&index);
        Ok(Listing {
            entries: index.entries.iter().filter(|e| e.server_id == server && e.profile_id == profile).cloned().collect(),
            playable_until_ms: index.playable_until_ms.get(&scope(server, profile)).copied().unwrap_or(0),
            clock_floor_ms,
            rules: index.rules.clone(),
            rules_revision: index.rules_revision,
            folder: folder.to_string_lossy().into_owned(),
        })
    }

    /// Checks whether a title needing `need` more bytes fits on disk (accounting for in-flight
    /// reserved bytes of other active downloads, the 1 GB disk margin, and any user storage limit).
    fn has_room(&self, index: &Index, exclude_key: (&str, &str, &str, &str), need: u64) -> bool {
        let reserved: u64 = index
            .entries
            .iter()
            .filter(|e| {
                e.state == "downloading"
                    && (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) != exclude_key
            })
            .map(|e| e.files.iter().map(|f| f.bytes.saturating_sub(f.done)).sum::<u64>())
            .fold(0u64, u64::saturating_add);
        let root = self.active_root(index);
        let _ = std::fs::create_dir_all(&root);
        let disk_fits = (self.free)(&root).is_none_or(|free| free >= need.saturating_add(reserved).saturating_add(MARGIN));
        if !disk_fits {
            return false;
        }
        if index.rules.limit_bytes > 0 {
            let used: u64 = index.entries.iter().map(|e| self.entry_bytes(e)).fold(0u64, u64::saturating_add);
            if used.saturating_add(reserved).saturating_add(need) > index.rules.limit_bytes {
                return false;
            }
        }
        true
    }

    /// Starts, or queues, fetching a title's files into its folder.
    pub fn fetch(self: &Arc<Self>, ask: Ask) -> Result<(), String> {
        let key = (
            id(&ask.server_id)?.to_owned(),
            id(&ask.profile_id)?.to_owned(),
            id(&ask.download_id)?.to_owned(),
            id(&ask.item_id)?.to_owned(),
        );
        if ask.files.is_empty()
            || ask.files.len() > MAX_FILES_PER_ASK
            || ask.files.iter().any(|f| f.bytes == 0 || !valid_web_url(&f.url) || !valid_sha256(&f.sha256))
            || ask.artwork.as_deref().is_some_and(|url| !valid_web_url(url))
            || ask.subtitles.iter().any(|sub| !valid_web_url(&sub.url))
            || ask.subtitles.len() > 64
        {
            return Err("invalid_command".into());
        }
        let files: Vec<File> = ask
            .files
            .iter()
            .enumerate()
            .map(|(n, f)| {
                let container = sanitize_container_ext(&f.container);
                File {
                    name: format!("{}.{container}", n + 1),
                    bytes: f.bytes,
                    done: 0,
                    sha256: f.sha256.to_ascii_lowercase(),
                    etag: String::new(),
                }
            })
            .collect();
        let label = key_label((&key.0, &key.1, &key.2, &key.3));
        let job = QueuedJob {
            label: label.clone(),
            key: key.clone(),
            urls: ask.files.into_iter().map(|f| f.url).collect(),
            artwork: ask.artwork,
            subtitles: ask.subtitles,
        };

        // If a previous worker for this key is being deleted or has different files, signal it to
        // stop and wait briefly OUTSIDE the index/scheduler locks so we never delete its folder
        // out from under it or deadlock on shutdown.
        let wait_worker: Option<ActiveWorker> = {
            let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            let scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            if let Some(worker) = scheduler.active.get(&label) {
                let same_files = index
                    .entries
                    .iter()
                    .find(|e| (&e.server_id, &e.profile_id, &e.download_id, &e.item_id) == (&key.0, &key.1, &key.2, &key.3))
                    .is_some_and(|e| e.files.iter().map(|f| (&f.name, f.bytes)).eq(files.iter().map(|f| (&f.name, f.bytes))));
                if worker.deleted.load(Ordering::Acquire) || !same_files {
                    worker.requeue.store(false, Ordering::Release);
                    worker.stop.store(true, Ordering::Release);
                    Some(worker.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(worker) = wait_worker {
            worker.wait_done(Duration::from_secs(5));
        }

        let start_now: Option<ActiveWorker> = {
            let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            let mut scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            let at = index
                .entries
                .iter()
                .position(|e| (&e.server_id, &e.profile_id, &e.download_id, &e.item_id) == (&key.0, &key.1, &key.2, &key.3));
            let active_worker = scheduler.active.get(&label).cloned();
            let active_root = index.custom_folder.clone();
            match at {
                // The same files again carry on from what is on disk; different ones start over.
                Some(n) if index.entries[n].files.iter().map(|f| (&f.name, f.bytes)).eq(files.iter().map(|f| (&f.name, f.bytes))) => {
                    if index.entries[n].state == "ready" {
                        return Ok(());
                    }
                    // Update sha256 and metadata if newly provided.
                    for (existing, incoming) in index.entries[n].files.iter_mut().zip(&files) {
                        if !incoming.sha256.is_empty() {
                            existing.sha256 = incoming.sha256.clone();
                        }
                    }
                    if !ask.chapters.is_empty() { index.entries[n].chapters = ask.chapters; }
                    if !ask.markers.is_empty() { index.entries[n].markers = ask.markers; }
                    if !ask.audio.is_empty() { index.entries[n].audio = ask.audio; }
                    if !ask.lyrics.is_empty() { index.entries[n].lyrics = ask.lyrics; }
                    if active_worker.as_ref().is_some_and(|w| !w.deleted.load(Ordering::Acquire)) {
                        self.save(&index);
                        return Ok(());
                    }
                }
                Some(n) => {
                    if active_worker.is_none() {
                        let old = self.folder(&index.entries[n]);
                        let _ = std::fs::remove_dir_all(old);
                    }
                    index.entries[n].files = files;
                    index.entries[n].received = false;
                    index.entries[n].retry_count = 0;
                    index.entries[n].retry_after_ms = 0;
                    index.entries[n].chapters = ask.chapters;
                    index.entries[n].markers = ask.markers;
                    index.entries[n].audio = ask.audio;
                    index.entries[n].lyrics = ask.lyrics;
                    index.entries[n].storage_root = active_root;
                }
                None => index.entries.push(Entry {
                    server_id: key.0.clone(),
                    account_id: id(&ask.account_id).map(str::to_owned).unwrap_or_default(),
                    profile_id: key.1.clone(),
                    download_id: key.2.clone(),
                    item_id: key.3.clone(),
                    quality: ask.quality.clone(),
                    title: ask.title.clone(),
                    files,
                    state: "queued".into(),
                    received: false,
                    added_ms: now_ms(),
                    position_ms: ask.position_ms,
                    artwork: false,
                    subtitles: vec![],
                    chapters: ask.chapters,
                    markers: ask.markers,
                    audio: ask.audio,
                    lyrics: ask.lyrics,
                    retry_count: 0,
                    retry_after_ms: 0,
                    storage_root: active_root,
                }),
            }
            let n = index
                .entries
                .iter()
                .position(|e| (&e.server_id, &e.profile_id, &e.download_id, &e.item_id) == (&key.0, &key.1, &key.2, &key.3))
                .ok_or("download_not_found")?;
            // If an old dying worker for this key is still draining its socket, enqueue the new
            // job so `pump_queue` starts it immediately once the old worker exits.
            if active_worker.is_some() {
                index.entries[n].state = "queued".into();
                self.save(&index);
                scheduler.pending.retain(|j| j.label != label);
                scheduler.pending.push_back(job);
                return Ok(());
            }
            let need: u64 = index.entries[n].files.iter().map(|f| f.bytes.saturating_sub(f.done)).sum();
            let fits = self.has_room(&index, (&key.0, &key.1, &key.2, &key.3), need);
            let blocked_by_metered = index.rules.unmetered_only && self.metered.load(Ordering::Acquire);
            if !fits || blocked_by_metered {
                index.entries[n].state = "queued".into();
                self.save(&index);
                if blocked_by_metered {
                    scheduler.pending.retain(|j| j.label != label);
                    scheduler.pending.push_back(job);
                }
                return Ok(());
            }
            scheduler.pending.retain(|j| j.label != label);
            if scheduler.active.len() >= self.max_concurrent {
                index.entries[n].state = "queued".into();
                self.save(&index);
                scheduler.pending.push_back(job);
                return Ok(());
            }
            index.entries[n].state = "downloading".into();
            self.save(&index);
            let worker = ActiveWorker::new();
            scheduler.active.insert(label.clone(), worker.clone());
            Some(worker)
        };

        if let Some(worker) = start_now {
            self.spawn_worker(job, worker);
        }
        Ok(())
    }

    fn spawn_worker(self: &Arc<Self>, job: QueuedJob, worker: ActiveWorker) {
        let downloads = self.clone();
        std::thread::spawn(move || {
            let key = (job.key.0.as_str(), job.key.1.as_str(), job.key.2.as_str(), job.key.3.as_str());
            let folder = downloads.entry(key).ok().map(|e| downloads.folder(&e));
            if !worker.stop.load(Ordering::Acquire)
                && let Some(url) = &job.artwork
            {
                downloads.keep_artwork(key, url);
            }
            if !worker.stop.load(Ordering::Acquire) {
                downloads.keep_subtitles(key, &job.subtitles, &worker.stop);
            }
            let result = if worker.stop.load(Ordering::Acquire) {
                Ok(false)
            } else {
                downloads.transfer(key, &job.urls, &worker.stop)
            };
            if worker.deleted.load(Ordering::Acquire) {
                // Only remove the folder if the entry was not re-added while this worker was exiting.
                if downloads.entry(key).is_err()
                    && let Some(folder) = folder
                {
                    let _ = std::fs::remove_dir_all(folder);
                }
            } else {
                let (state, failed_transient) = match &result {
                    Ok(true) => ("ready", false),
                    Ok(false) => ("paused", false),
                    Err(code) => ("failed", matches!(code.as_str(), "unreachable" | "short")),
                };
                let _ = downloads.change(key, |e| {
                    if e.state == "downloading" {
                        e.state = state.into();
                        if state == "ready" {
                            e.retry_count = 0;
                            e.retry_after_ms = 0;
                        } else if failed_transient {
                            // Bounded exponential backoff: 15s, 30s, 60s, 120s, 240s, 480s, capped at 15 min.
                            let shift = e.retry_count.min(6);
                            let delay_ms = (15_000u64 << shift).min(15 * 60 * 1000);
                            e.retry_count = e.retry_count.saturating_add(1);
                            e.retry_after_ms = now_ms().saturating_add(delay_ms);
                        } else {
                            e.retry_after_ms = 0;
                        }
                    }
                });
            }
            if let Ok(mut scheduler) = downloads.scheduler.lock() {
                let label = job.label.clone();
                scheduler.active.remove(&label);
                if worker.requeue.load(Ordering::Acquire)
                    && !worker.deleted.load(Ordering::Acquire)
                    && !scheduler.pending.iter().any(|j| j.label == label)
                {
                    scheduler.pending.push_front(job);
                }
            }
            worker.mark_done();
            downloads.pump_queue();
        });
    }

    /// Starts pending queued jobs when concurrency slots and disk headroom become available.
    fn pump_queue(self: &Arc<Self>) {
        let mut to_spawn: Vec<(QueuedJob, ActiveWorker)> = Vec::new();
        {
            let Ok(mut index) = self.index.lock() else { return };
            let Ok(mut scheduler) = self.scheduler.lock() else { return };
            if index.rules.unmetered_only && self.metered.load(Ordering::Acquire) {
                return;
            }
            let mut deferred = VecDeque::new();
            let mut changed = false;
            while scheduler.active.len() < self.max_concurrent {
                let Some(job) = scheduler.pending.pop_front() else { break };
                if scheduler.active.contains_key(&job.label) {
                    continue;
                }
                let pos = index.entries.iter().position(|e| {
                    (&e.server_id, &e.profile_id, &e.download_id, &e.item_id)
                        == (&job.key.0, &job.key.1, &job.key.2, &job.key.3)
                });
                let Some(n) = pos else { continue };
                if index.entries[n].state != "queued" {
                    continue;
                }
                let need: u64 = index.entries[n].files.iter().map(|f| f.bytes.saturating_sub(f.done)).sum();
                if !self.has_room(&index, (&job.key.0, &job.key.1, &job.key.2, &job.key.3), need) {
                    deferred.push_back(job);
                    continue;
                }
                index.entries[n].state = "downloading".into();
                changed = true;
                let worker = ActiveWorker::new();
                scheduler.active.insert(job.label.clone(), worker.clone());
                to_spawn.push((job, worker));
            }
            while let Some(job) = deferred.pop_back() {
                scheduler.pending.push_front(job);
            }
            if changed {
                self.save(&index);
            }
        }
        for (job, worker) in to_spawn {
            self.spawn_worker(job, worker);
        }
    }

    /// Fetches what is missing of each file into an atomic `.part` file using `Range` + `If-Range`
    /// ETag validation, verifies Content-Range, size bounds, and SHA-256, syncs to disk, then renames into place.
    fn transfer(&self, key: (&str, &str, &str, &str), urls: &[String], stop: &AtomicBool) -> Result<bool, String> {
        let entry = self.entry(key)?;
        let folder = self.folder(&entry);
        ensure_folder_with_marker(&folder)?;
        let agent = download_agent();
        for (n, (file, url)) in entry.files.iter().zip(urls).enumerate() {
            if stop.load(Ordering::Acquire) {
                return Ok(false);
            }
            let final_path = folder.join(&file.name);
            let part_path = part_path_for(&final_path);
            // Already finalized on disk from an earlier pass (regular file only, never a symlink)?
            if std::fs::symlink_metadata(&final_path).is_ok_and(|m| m.file_type().is_file() && m.len() == file.bytes) {
                if !file.sha256.is_empty() {
                    let actual = sha256_file(&final_path)?;
                    if !actual.eq_ignore_ascii_case(&file.sha256) {
                        let _ = std::fs::remove_file(&final_path);
                        self.record(key, n, 0);
                        return Err("checksum_mismatch".into());
                    }
                }
                self.record(key, n, file.bytes);
                continue;
            }
            // Migrate any legacy regular partial written directly to final_path before `.part` writes.
            if part_path.symlink_metadata().is_err()
                && std::fs::symlink_metadata(&final_path).is_ok_and(|m| m.file_type().is_file())
            {
                let _ = std::fs::rename(&final_path, &part_path);
            }
            let mut have = match std::fs::symlink_metadata(&part_path) {
                Ok(m) if m.file_type().is_file() => m.len(),
                Ok(_) => {
                    // Never write through a symlink or non-regular path.
                    let _ = std::fs::remove_file(&part_path);
                    0
                }
                Err(_) => 0,
            };
            if have > file.bytes {
                std::fs::remove_file(&part_path).map_err(|_| "storage_unavailable")?;
                have = 0;
            }
            let mut saved_etag = file.etag.clone();
            // Originals without a persisted strong ETag restart from 0 so we capture the ETag and
            // never append bytes from a modified source file onto an unverified partial.
            if have > 0 && file.sha256.is_empty() && !is_strong_etag(&saved_etag) {
                let _ = std::fs::remove_file(&part_path);
                have = 0;
            }
            if have < file.bytes {
                let range_header = (have > 0).then(|| format!("bytes={have}-"));
                let if_range = if have > 0 {
                    if is_strong_etag(&saved_etag) {
                        Some(saved_etag.clone())
                    } else if !file.sha256.is_empty() {
                        Some(format!("\"{}\"", file.sha256.to_ascii_lowercase()))
                    } else {
                        None
                    }
                } else {
                    None
                };
                let mut response = get_same_origin(agent, url.as_str(), range_header.as_deref(), if_range.as_deref())?;
                let status = response.status().as_u16();
                let resp_etag = response
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned();
                let resp_content_len = response
                    .headers()
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.trim().parse::<u64>().ok());
                if have > 0 && status == 200 {
                    have = 0;
                } else if have > 0 && status == 416 {
                    // Server rejected our partial offset (e.g., source file changed): discard `.part` so retry starts fresh.
                    let _ = std::fs::remove_file(&part_path);
                    self.record_etag(key, n, "");
                    self.record(key, n, 0);
                    return Err("unreachable".into());
                } else if have > 0 && status == 206 {
                    // Verify Content-Range matches our exact resume offset and expected file size.
                    let range_ok = response
                        .headers()
                        .get("content-range")
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_content_range)
                        .is_some_and(|(start, end, total)| {
                            start == have && end < file.bytes && total.is_none_or(|t| t == file.bytes)
                        });
                    // Verify ETag on 206 when present (checking saved_etag first, matching If-Range).
                    let etag_ok = if resp_etag.is_empty() {
                        true
                    } else if is_strong_etag(&saved_etag) {
                        resp_etag == saved_etag
                    } else if !file.sha256.is_empty() {
                        resp_etag.eq_ignore_ascii_case(&format!("\"{}\"", file.sha256))
                    } else {
                        false
                    };
                    if !range_ok || !etag_ok {
                        let _ = std::fs::remove_file(&part_path);
                        self.record_etag(key, n, "");
                        self.record(key, n, 0);
                        return Err("unreachable".into());
                    }
                } else if status != 200 {
                    return Err("refused".into());
                }
                // Reject responses whose declared Content-Length exceeds remaining expected bytes.
                if let Some(cl) = resp_content_len
                    && have.saturating_add(cl) > file.bytes
                {
                    let _ = std::fs::remove_file(&part_path);
                    self.record_etag(key, n, "");
                    self.record(key, n, 0);
                    return Err("refused".into());
                }
                if is_strong_etag(&resp_etag) && (have == 0 || !is_strong_etag(&saved_etag)) {
                    saved_etag = resp_etag;
                    self.record_etag(key, n, &saved_etag);
                }
                let mut out = open_regular_write(&part_path, have > 0, have == 0)
                    .map_err(|_| "storage_unavailable")?;
                let mut body = response.body_mut().as_reader();
                let mut buffer = vec![0u8; 1 << 20];
                let mut since_saved = 0u64;
                loop {
                    if stop.load(Ordering::Acquire) {
                        let _ = out.sync_all();
                        self.record(key, n, have);
                        return Ok(false);
                    }
                    let read = match body.read(&mut buffer) {
                        Ok(read) => read,
                        Err(_) => {
                            let _ = out.sync_all();
                            self.record(key, n, have);
                            return Err("unreachable".into());
                        }
                    };
                    if read == 0 {
                        break;
                    }
                    // Never allow a broken or malicious server to write past expected `file.bytes`.
                    if have.saturating_add(read as u64) > file.bytes {
                        drop(out);
                        let _ = std::fs::remove_file(&part_path);
                        self.record_etag(key, n, "");
                        self.record(key, n, 0);
                        return Err("refused".into());
                    }
                    if out.write_all(&buffer[..read]).is_err() {
                        let _ = out.sync_all();
                        self.record(key, n, have);
                        return Err("storage_full".into());
                    }
                    have += read as u64;
                    since_saved += read as u64;
                    if since_saved >= 8 << 20 {
                        self.record(key, n, have);
                        since_saved = 0;
                    }
                }
                out.sync_all().map_err(|_| "storage_unavailable")?;
            }
            self.record(key, n, have);
            if have != file.bytes {
                return Err("short".into());
            }
            if !file.sha256.is_empty() {
                let actual = sha256_file(&part_path)?;
                if !actual.eq_ignore_ascii_case(&file.sha256) {
                    let _ = std::fs::remove_file(&part_path);
                    self.record_etag(key, n, "");
                    self.record(key, n, 0);
                    return Err("checksum_mismatch".into());
                }
            }
            std::fs::rename(&part_path, &final_path).map_err(|_| "storage_unavailable")?;
        }
        Ok(true)
    }

    /// The title's picture, once: a raster image of at most 4 MB, or none (the list then shows its
    /// plain tile). A picture that can't be fetched never holds up the download.
    fn keep_artwork(&self, key: (&str, &str, &str, &str), url: &str) {
        let Ok(entry) = self.entry(key) else { return };
        let (folder, limit) = (self.folder(&entry), MAX_ARTWORK_BYTES);
        if folder.join("artwork").symlink_metadata().is_ok() || ensure_folder_with_marker(&folder).is_err() {
            return;
        }
        let Ok(mut response) = get_same_origin(metadata_agent(), url, None, None) else { return };
        let image = response.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| {
            let mime = v.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
            mime.starts_with("image/") && !mime.contains("svg")
        });
        if response.status().as_u16() != 200 || !image {
            return;
        }
        let mut bytes = Vec::new();
        if response.body_mut().as_reader().take(limit + 1).read_to_end(&mut bytes).is_err() || bytes.is_empty() || bytes.len() as u64 > limit {
            return;
        }
        if write_atomic_file(&folder.join("artwork"), &bytes).is_ok() {
            let _ = self.change(key, |e| e.artwork = true);
        }
    }

    /// The title's subtitle files, each at most 10 MB, named `sub-N.<language>.<format>` so mpv
    /// shows each one's language. One that can't be fetched is left out, never holding up the title.
    fn keep_subtitles(&self, key: (&str, &str, &str, &str), subtitles: &[Subtitle], stop: &AtomicBool) {
        let Ok(entry) = self.entry(key) else { return };
        let (folder, limit) = (self.folder(&entry), 10u64 << 20);
        if subtitles.is_empty() || entry.subtitles.len() == subtitles.len() || ensure_folder_with_marker(&folder).is_err() {
            return;
        }
        let word = |text: &str, most: usize| text.chars().filter(|c| c.is_ascii_alphanumeric()).take(most).collect::<String>().to_ascii_lowercase();
        let mut kept = Vec::new();
        for (n, subtitle) in subtitles.iter().enumerate() {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let language = word(&subtitle.language, 8);
            let Some(format) = sanitize_subtitle_ext(&subtitle.format) else { continue };
            let name = if language.is_empty() {
                format!("sub-{}.{format}", n + 1)
            } else {
                format!("sub-{}.{language}.{format}", n + 1)
            };
            let Ok(mut response) = get_same_origin(metadata_agent(), subtitle.url.as_str(), None, None) else { continue };
            let mut bytes = Vec::new();
            if response.status().as_u16() != 200 || response.body_mut().as_reader().take(limit + 1).read_to_end(&mut bytes).is_err() || bytes.is_empty() || bytes.len() as u64 > limit {
                continue;
            }
            if write_atomic_file(&folder.join(&name), &bytes).is_ok() {
                kept.push(name);
            }
        }
        if !kept.is_empty() {
            let _ = self.change(key, |e| e.subtitles = kept);
        }
    }

    /// The title's kept subtitle files with their languages (from their names), for mpv.
    pub fn subtitles(&self, key: (&str, &str, &str, &str)) -> Result<Vec<(PathBuf, String)>, String> {
        let entry = self.entry(key)?;
        Ok(entry
            .subtitles
            .iter()
            .filter(|name| is_safe_leaf_name(name))
            .map(|name| {
                let parts: Vec<&str> = name.split('.').collect();
                (self.folder(&entry).join(name), if parts.len() == 3 { parts[1].to_owned() } else { String::new() })
            })
            .collect())
    }

    /// The title's kept picture (regular file only, capped at 4 MiB).
    pub fn artwork(&self, key: (&str, &str, &str, &str)) -> Result<Vec<u8>, String> {
        let entry = self.entry(key)?;
        let file = open_regular_read(&self.folder(&entry).join("artwork")).map_err(|_| "artwork_unavailable".to_string())?;
        let mut bytes = Vec::new();
        file.take(MAX_ARTWORK_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "artwork_unavailable".to_string())?;
        if bytes.is_empty() || bytes.len() as u64 > MAX_ARTWORK_BYTES {
            return Err("artwork_unavailable".into());
        }
        Ok(bytes)
    }

    /// Classification of a downloaded entry (Video, Audio, or Book).
    pub fn media_kind(&self, key: (&str, &str, &str, &str)) -> Result<MediaKind, String> {
        let entry = self.entry(key)?;
        Ok(classify_media(&entry.title, &entry.files))
    }

    /// The display title of a downloaded entry, if present.
    pub fn title_name(&self, key: (&str, &str, &str, &str)) -> Result<Option<String>, String> {
        let entry = self.entry(key)?;
        Ok(entry.title.get("title").and_then(Value::as_str).map(str::to_owned))
    }

    /// Validates that a downloaded file is a ready, permitted, non-symlink safe book document
    /// before passing it to the OS default viewer (`downloads_open_file`).
    pub fn openable_book_file(&self, key: (&str, &str, &str, &str), file_index: usize) -> Result<PathBuf, String> {
        if self.media_kind(key)? != MediaKind::Book {
            return Err("forbidden".into());
        }
        let files = self.files(key)?;
        let path = files.get(file_index).ok_or("download_not_found")?;
        if !is_openable_book_ext(path) {
            return Err("forbidden".into());
        }
        let meta = std::fs::symlink_metadata(path).map_err(|_| "storage_unavailable".to_string())?;
        if !meta.file_type().is_file() {
            return Err("forbidden".into());
        }
        Ok(path.clone())
    }

    /// Reads one finished file's bytes for in-webview playback (regular file only, capped at 64 MiB).
    pub fn read_file(&self, key: (&str, &str, &str, &str), file_index: usize) -> Result<Vec<u8>, String> {
        let files = self.files(key)?;
        let path = files.get(file_index).ok_or("download_not_found")?;
        let file = open_regular_read(path).map_err(|_| "storage_unavailable".to_string())?;
        if file.metadata().map_err(|_| "storage_unavailable".to_string())?.len() > MAX_READ_FILE_BYTES {
            return Err("file_too_large".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_READ_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "storage_unavailable".to_string())?;
        if bytes.len() as u64 > MAX_READ_FILE_BYTES {
            return Err("file_too_large".into());
        }
        Ok(bytes)
    }

    /// Reads an exact byte slice `[start, end)` from a ready downloaded file (capped at 8 MiB per call)
    /// so offline books and large assets stream without loading whole files into RAM.
    pub fn read_file_range(&self, key: (&str, &str, &str, &str), file_index: usize, start: u64, end: u64) -> Result<Vec<u8>, String> {
        let files = self.files(key)?;
        let path = files.get(file_index).ok_or("download_not_found")?;
        let mut file = open_regular_read(path).map_err(|_| "storage_unavailable".to_string())?;
        let total = file.metadata().map_err(|_| "storage_unavailable".to_string())?.len();
        if start >= total || end <= start {
            return Ok(Vec::new());
        }
        let clamped_end = end.min(total);
        let len = (clamped_end - start).min(8 << 20) as usize;
        file.seek(SeekFrom::Start(start)).map_err(|_| "storage_unavailable".to_string())?;
        let mut buf = vec![0u8; len];
        let mut offset = 0usize;
        while offset < len {
            let n = file.read(&mut buf[offset..]).map_err(|_| "storage_unavailable".to_string())?;
            if n == 0 {
                buf.truncate(offset);
                break;
            }
            offset += n;
        }
        Ok(buf)
    }

    /// Writes an FFMETADATA1 chapters sidecar for mpv's `chapters-file` property when the
    /// downloaded title persisted chapters from the server.
    pub fn chapters_file(&self, key: (&str, &str, &str, &str)) -> Result<Option<PathBuf>, String> {
        let entry = self.entry(key)?;
        if entry.chapters.is_empty() {
            return Ok(None);
        }
        let mut out = String::from(";FFMETADATA1\n");
        let mut wrote = false;
        for ch in &entry.chapters {
            let start_ms = ch
                .get("startMs")
                .and_then(Value::as_f64)
                .or_else(|| ch.get("startSeconds").and_then(Value::as_f64).map(|s| s * 1000.0));
            let end_ms = ch
                .get("endMs")
                .and_then(Value::as_f64)
                .or_else(|| ch.get("endSeconds").and_then(Value::as_f64).map(|s| s * 1000.0))
                .or(start_ms);
            let (Some(s), Some(e)) = (start_ms, end_ms) else { continue };
            if !s.is_finite() || !e.is_finite() {
                continue;
            }
            let title: String = ch
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .map(|c| if c == '\n' || c == '\r' { ' ' } else { c })
                .filter(|c| !c.is_control())
                .collect::<String>()
                .replace('\\', "\\\\")
                .replace('=', "\\=")
                .replace(';', "\\;")
                .replace('#', "\\#");
            let start_i = s.max(0.0) as u64;
            let end_i = e.max(s).max(0.0) as u64;
            out.push_str(&format!("[CHAPTER]\nTIMEBASE=1/1000\nSTART={start_i}\nEND={end_i}\ntitle={title}\n"));
            wrote = true;
        }
        if !wrote {
            return Ok(None);
        }
        let folder = self.folder(&entry);
        ensure_folder_with_marker(&folder)?;
        let path = folder.join("chapters.ffmeta");
        write_atomic_file(&path, out.as_bytes())?;
        Ok(Some(path))
    }

    /// Returns a loopback-only HTTP Range streaming URL (`http://127.0.0.1:<port>/stream/<token>`)
    /// for a ready downloaded file so in-webview audio/audiobooks stream without loading into RAM.
    pub fn media_url(self: &Arc<Self>, key: (&str, &str, &str, &str), file_index: usize) -> Result<String, String> {
        let files = self.files(key)?;
        let path = files.get(file_index).ok_or("download_not_found")?;
        let mime = mime_for_file(path).to_owned();
        let server = self.ensure_stream_server()?;
        static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);
        let seq = TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
        use std::hash::{BuildHasher, Hasher};
        let rand_a = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let rand_b = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let mut hasher = Sha256::new();
        hasher.update(&rand_a.to_le_bytes());
        hasher.update(&rand_b.to_le_bytes());
        hasher.update(&now_ms().to_le_bytes());
        hasher.update(&seq.to_le_bytes());
        hasher.update(&std::process::id().to_le_bytes());
        hasher.update(key.0.as_bytes());
        hasher.update(key.1.as_bytes());
        hasher.update(key.2.as_bytes());
        hasher.update(key.3.as_bytes());
        let token = hasher.finalize_hex();
        let grant = StreamGrant {
            key: (key.0.to_owned(), key.1.to_owned(), key.2.to_owned(), key.3.to_owned()),
            file_index,
            mime,
        };
        if let Ok(mut grants) = server.grants.lock() {
            grants.insert(token.clone(), grant);
        }
        Ok(format!("http://127.0.0.1:{}/stream/{token}", server.port))
    }

    fn ensure_stream_server(self: &Arc<Self>) -> Result<Arc<LocalStreamServer>, String> {
        let mut slot = self.stream_server.lock().map_err(|_| "stream_unavailable".to_string())?;
        if let Some(existing) = slot.as_ref() {
            return Ok(existing.clone());
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|_| "stream_unavailable".to_string())?;
        let port = listener.local_addr().map_err(|_| "stream_unavailable".to_string())?.port();
        let grants: Arc<Mutex<GrantStore>> = Arc::new(Mutex::new(GrantStore::default()));
        let active_conns = Arc::new(AtomicUsize::new(0));
        let server_grants = grants.clone();
        let server_conns = active_conns.clone();
        let store = self.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let prev = server_conns.fetch_add(1, Ordering::AcqRel);
                if prev >= MAX_STREAM_CONNECTIONS {
                    server_conns.fetch_sub(1, Ordering::AcqRel);
                    let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    continue;
                }
                let grants = server_grants.clone();
                let store = store.clone();
                let conns = server_conns.clone();
                std::thread::spawn(move || {
                    struct ConnGuard(Arc<AtomicUsize>);
                    impl Drop for ConnGuard {
                        fn drop(&mut self) {
                            self.0.fetch_sub(1, Ordering::AcqRel);
                        }
                    }
                    let _guard = ConnGuard(conns);
                    serve_local_range_connection(stream, &store, &grants);
                });
            }
        });
        let server = Arc::new(LocalStreamServer { port, grants });
        *slot = Some(server.clone());
        Ok(server)
    }

    fn revoke_stream_key(&self, key: (&str, &str, &str, &str)) {
        if let Ok(slot) = self.stream_server.lock()
            && let Some(server) = slot.as_ref()
            && let Ok(mut grants) = server.grants.lock()
        {
            grants.revoke_key(key);
        }
    }

    fn revoke_stream_scope(&self, server_id: &str, profile_id: Option<&str>) {
        if let Ok(slot) = self.stream_server.lock()
            && let Some(server) = slot.as_ref()
            && let Ok(mut grants) = server.grants.lock()
        {
            grants.revoke_scope(server_id, profile_id);
        }
    }

    fn entry(&self, key: (&str, &str, &str, &str)) -> Result<Entry, String> {
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        index
            .entries
            .iter()
            .find(|e| (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) == key)
            .cloned()
            .ok_or_else(|| "download_not_found".into())
    }

    fn record(&self, key: (&str, &str, &str, &str), file: usize, done: u64) {
        let _ = self.change(key, |e| {
            if let Some(f) = e.files.get_mut(file) {
                f.done = done;
            }
        });
    }

    fn record_etag(&self, key: (&str, &str, &str, &str), file: usize, etag: &str) {
        let _ = self.change(key, |e| {
            if let Some(f) = e.files.get_mut(file) {
                f.etag = etag.to_owned();
            }
        });
    }

    pub fn pause(self: &Arc<Self>, key: (&str, &str, &str, &str)) -> Result<(), String> {
        let label = key_label(key);
        {
            let mut scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            scheduler.pending.retain(|j| j.label != label);
            if let Some(worker) = scheduler.active.get(&label) {
                worker.requeue.store(false, Ordering::Release);
                worker.stop.store(true, Ordering::Release);
            }
        }
        let result = self.change(key, |e| {
            if e.state == "downloading" || e.state == "queued" {
                e.state = "paused".into();
            }
        });
        self.pump_queue();
        result
    }

    pub fn remove(self: &Arc<Self>, key: (&str, &str, &str, &str)) -> Result<(), String> {
        let label = key_label(key);
        self.revoke_stream_key(key);
        let worker = {
            let mut scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            scheduler.pending.retain(|j| j.label != label);
            if let Some(worker) = scheduler.active.get(&label) {
                worker.requeue.store(false, Ordering::Release);
                worker.deleted.store(true, Ordering::Release);
                worker.stop.store(true, Ordering::Release);
                Some(worker.clone())
            } else {
                None
            }
        };
        let folder = {
            let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            if let Some(n) = index
                .entries
                .iter()
                .position(|e| (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) == key)
            {
                let entry = index.entries.remove(n);
                self.save(&index);
                Some(self.folder(&entry))
            } else {
                None
            }
        };
        // Wait for the worker to close file handles before unlinking (prevents Windows lock leaks).
        if let Some(worker) = worker {
            worker.wait_done(Duration::from_secs(5));
        }
        if let Some(folder) = folder {
            let _ = std::fs::remove_dir_all(folder);
        }
        self.pump_queue();
        Ok(())
    }

    pub fn received(&self, key: (&str, &str, &str, &str)) -> Result<(), String> {
        self.change(key, |e| e.received = true)
    }

    /// Keeps a play to send, and where the title's next Play starts (the beginning again after
    /// one played to the end). Validates IDs, deduplicates `play_id`, and bounds queue growth.
    pub fn record_play(&self, play: Play, ended: bool) -> Result<(), String> {
        id(&play.server_id)?;
        id(&play.profile_id)?;
        id(&play.item_id)?;
        id(&play.play_id)?;
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        for e in index.entries.iter_mut().filter(|e| (&e.server_id, &e.profile_id, &e.item_id) == (&play.server_id, &play.profile_id, &play.item_id)) {
            e.position_ms = if ended { 0 } else { play.position_ms };
        }
        index.plays.retain(|existing| existing.play_id != play.play_id);
        index.plays.push(play);
        if index.plays.len() > MAX_PLAYS_STORED {
            let excess = index.plays.len() - MAX_PLAYS_STORED;
            index.plays.drain(0..excess);
        }
        self.save(&index);
        Ok(())
    }

    /// The plays not yet sent for a server and profile.
    pub fn plays(&self, server: &str, profile: &str) -> Result<Vec<Play>, String> {
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        Ok(index.plays.iter().filter(|p| p.server_id == server && p.profile_id == profile).cloned().collect())
    }

    /// Forgets plays the server now has.
    pub fn sent(&self, play_ids: &[String]) -> Result<(), String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        index.plays.retain(|p| !play_ids.contains(&p.play_id));
        self.save(&index);
        Ok(())
    }

    pub fn folder_root(&self) -> PathBuf {
        let root = self
            .index
            .lock()
            .ok()
            .map(|index| self.active_root(&index))
            .unwrap_or_else(|| self.root.clone());
        let _ = std::fs::create_dir_all(&root);
        root
    }

    /// Sets a user-picked downloads folder (validated absolute, UTF-8, and writable on disk).
    /// Existing entries retain their recorded folder so switching locations never breaks already-downloaded titles.
    pub fn set_folder(&self, folder: PathBuf) -> Result<String, String> {
        let Some(display) = folder.to_str() else {
            return Err("folder_unavailable".into());
        };
        if !folder.is_absolute() || !folder.is_dir() {
            return Err("folder_unavailable".into());
        }
        let probe = folder.join(format!(".portico-write-test-{}", std::process::id()));
        std::fs::write(&probe, b"ok").map_err(|_| "folder_unavailable".to_string())?;
        let _ = std::fs::remove_file(&probe);
        let display = display.to_owned();
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        index.custom_folder = Some(folder);
        self.save(&index);
        Ok(display)
    }

    /// Gracefully stops active download workers on app exit so partial files and index state flush cleanly.
    pub fn shutdown(&self) {
        let workers: Vec<ActiveWorker> = {
            let Ok(mut scheduler) = self.scheduler.lock() else { return };
            scheduler.pending.clear();
            let list: Vec<ActiveWorker> = scheduler.active.values().cloned().collect();
            for worker in &list {
                worker.requeue.store(false, Ordering::Release);
                worker.stop.store(true, Ordering::Release);
            }
            list
        };
        let deadline = Instant::now() + Duration::from_secs(2);
        for worker in workers {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else { break };
            worker.wait_done(left);
        }
    }

    /// Updates whether the current network connection is metered; enforces `rules.unmetered_only`.
    pub fn set_metered(self: &Arc<Self>, metered: bool) {
        let was = self.metered.swap(metered, Ordering::AcqRel);
        if was == metered {
            return;
        }
        if metered {
            self.pause_active_for_metered();
        } else {
            self.pump_queue();
        }
    }

    fn pause_active_for_metered(&self) {
        let Ok(mut index) = self.index.lock() else { return };
        if !index.rules.unmetered_only {
            return;
        }
        if let Ok(scheduler) = self.scheduler.lock() {
            for worker in scheduler.active.values() {
                worker.requeue.store(true, Ordering::Release);
                worker.stop.store(true, Ordering::Release);
            }
        }
        let mut changed = false;
        for e in &mut index.entries {
            if e.state == "downloading" {
                e.state = "queued".into();
                changed = true;
            }
        }
        if changed {
            self.save(&index);
        }
    }

    /// Updates download rules with compare-and-swap on `expected_revision`.
    pub fn set_rules(self: &Arc<Self>, expected_revision: u64, rules: Rules) -> Result<u64, String> {
        let enforce_metered = rules.unmetered_only && self.metered.load(Ordering::Acquire);
        let next = {
            let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            if index.rules_revision != expected_revision {
                return Err("conflict".into());
            }
            index.rules = rules;
            index.rules_revision = index.rules_revision.saturating_add(1);
            let next = index.rules_revision;
            self.save(&index);
            next
        };
        if enforce_metered {
            self.pause_active_for_metered();
        } else {
            self.pump_queue();
        }
        Ok(next)
    }

    pub fn permission(&self, server: &str, profile: &str, until_ms: u64) -> Result<(), String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let effective = self.effective_now(&mut index);
        if effective > index.clock_floor_ms {
            index.clock_floor_ms = effective;
        }
        index.playable_until_ms.insert(scope(id(server)?, id(profile)?), until_ms);
        self.save(&index);
        Ok(())
    }

    /// Removes every local download and offline permission for a signed-out server (optionally scoped to one profile).
    pub fn remove_scope(self: &Arc<Self>, server: &str, profile: Option<&str>) -> Result<usize, String> {
        let server = id(server)?.to_owned();
        let profile = match profile {
            Some(p) if !p.is_empty() => Some(id(p)?.to_owned()),
            _ => None,
        };
        self.revoke_stream_scope(&server, profile.as_deref());
        let matches = |e: &Entry| e.server_id == server && profile.as_deref().is_none_or(|p| e.profile_id == p);
        let gone: Vec<Entry> = {
            let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            let (gone, kept) = std::mem::take(&mut index.entries).into_iter().partition(|e| matches(e));
            index.entries = kept;
            if let Some(p) = &profile {
                index.playable_until_ms.remove(&scope(&server, p));
                index.plays.retain(|play| !(play.server_id == server && play.profile_id == *p));
            } else {
                let prefix = format!("{server}/");
                index.playable_until_ms.retain(|k, _| !k.starts_with(&prefix));
                index.plays.retain(|play| play.server_id != server);
            }
            self.save(&index);
            gone
        };
        let mut workers = Vec::new();
        if let Ok(mut scheduler) = self.scheduler.lock() {
            for e in &gone {
                let label = key_label((&e.server_id, &e.profile_id, &e.download_id, &e.item_id));
                scheduler.pending.retain(|j| j.label != label);
                if let Some(worker) = scheduler.active.get(&label) {
                    worker.deleted.store(true, Ordering::Release);
                    worker.stop.store(true, Ordering::Release);
                    workers.push(worker.clone());
                }
            }
        }
        for worker in workers {
            worker.wait_done(Duration::from_secs(5));
        }
        let count = gone.len();
        for e in gone {
            let _ = std::fs::remove_dir_all(self.folder(&e));
        }
        self.pump_queue();
        Ok(count)
    }

    /// Where the title's Play starts.
    pub fn position(&self, key: (&str, &str, &str, &str)) -> Result<u64, String> {
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        index
            .entries
            .iter()
            .find(|e| (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) == key)
            .map(|e| e.position_ms)
            .ok_or_else(|| "download_not_found".into())
    }

    pub fn storage(&self, server: &str, account: &str, profile: &str) -> Result<Storage, String> {
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let root = self.active_root(&index);
        let _ = std::fs::create_dir_all(&root);
        let used_bytes = index.entries.iter().map(|e| self.entry_bytes(e)).fold(0u64, u64::saturating_add);
        let other_downloads_bytes = index
            .entries
            .iter()
            .filter(|e| other(e, server, account, profile))
            .map(|e| self.entry_bytes(e))
            .fold(0u64, u64::saturating_add);
        Ok(Storage {
            total_bytes: crate::disk::total(&root).unwrap_or(0),
            free_bytes: (self.free)(&root).unwrap_or(0),
            used_bytes,
            other_downloads_bytes,
        })
    }

    /// The other profiles' downloads now, named by a token that changes when any of them does.
    pub fn others(&self, server: &str, account: &str, profile: &str) -> Result<Others, String> {
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        Ok(self.others_in(&index, server, account, profile))
    }

    fn others_in(&self, index: &Index, server: &str, account: &str, profile: &str) -> Others {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::hash::DefaultHasher::new();
        let mut bytes = 0u64;
        for e in index.entries.iter().filter(|e| other(e, server, account, profile)) {
            (&e.profile_id, &e.download_id, &e.item_id, &e.state).hash(&mut hasher);
            for f in &e.files {
                (f.bytes, f.done).hash(&mut hasher);
            }
            bytes = bytes.saturating_add(self.entry_bytes(e));
        }
        Others { snapshot_token: format!("{:016x}", hasher.finish()), bytes }
    }

    /// Removes exactly the other profiles' downloads the person was shown (`others`); if any
    /// changed since, nothing is removed. On this computer only: the server is never told on
    /// another profile's behalf.
    pub fn remove_others(self: &Arc<Self>, server: &str, account: &str, profile: &str, token: &str) -> Result<(), String> {
        let gone: Vec<Entry> = {
            let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            if self.others_in(&index, server, account, profile).snapshot_token != token {
                return Err("conflict".into());
            }
            let (gone, kept) = std::mem::take(&mut index.entries).into_iter().partition(|e| other(e, server, account, profile));
            index.entries = kept;
            self.save(&index);
            gone
        };
        for e in &gone {
            self.revoke_stream_key((&e.server_id, &e.profile_id, &e.download_id, &e.item_id));
        }
        let mut workers = Vec::new();
        {
            if let Ok(mut scheduler) = self.scheduler.lock() {
                for e in &gone {
                    let label = key_label((&e.server_id, &e.profile_id, &e.download_id, &e.item_id));
                    scheduler.pending.retain(|j| j.label != label);
                    if let Some(worker) = scheduler.active.get(&label) {
                        worker.requeue.store(false, Ordering::Release);
                        worker.deleted.store(true, Ordering::Release);
                        worker.stop.store(true, Ordering::Release);
                        workers.push(worker.clone());
                    }
                }
            }
        }
        for worker in workers {
            worker.wait_done(Duration::from_secs(5));
        }
        for e in gone {
            let _ = std::fs::remove_dir_all(self.folder(&e));
        }
        self.pump_queue();
        Ok(())
    }

    /// The finished files of a title, in order, for playing it here.
    pub fn files(&self, key: (&str, &str, &str, &str)) -> Result<Vec<PathBuf>, String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let effective = self.effective_now(&mut index);
        let entry = index
            .entries
            .iter()
            .find(|e| (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) == key)
            .ok_or("download_not_found")?;
        if entry.state != "ready" {
            return Err("download_not_ready".into());
        }
        let until = index.playable_until_ms.get(&scope(&entry.server_id, &entry.profile_id)).copied().unwrap_or(0);
        if until < effective {
            return Err("needs_check_in".into());
        }
        Ok(entry.files.iter().map(|f| self.folder(entry).join(&f.name)).collect())
    }
}

fn allowed_stream_origin(origin: &str) -> bool {
    matches!(origin, "tauri://localhost" | "http://tauri.localhost")
        || (cfg!(debug_assertions) && origin == "http://127.0.0.1:5174")
}

fn read_http_head(stream: &mut std::net::TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let mut found_end = false;
    while buf.len() < 8192 {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    found_end = true;
                    break;
                }
            }
            Err(_) => return None,
        }
    }
    if buf.is_empty() || !found_end {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn serve_local_range_connection(
    mut stream: std::net::TcpStream,
    store: &Downloads,
    grants: &Mutex<GrantStore>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let Some(req) = read_http_head(&mut stream) else { return };
    let mut lines = req.lines();
    let Some(first) = lines.next() else { return };
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    if method != "GET" && method != "HEAD" {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    }
    let mut range_header: Option<String> = None;
    let mut origin_header: Option<String> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("range") {
                range_header = Some(val.trim().to_owned());
            } else if name.eq_ignore_ascii_case("origin") {
                origin_header = Some(val.trim().to_owned());
            }
        }
    }
    let token = path.strip_prefix("/stream/").unwrap_or("").split('?').next().unwrap_or("");
    let grant = grants.lock().ok().and_then(|g| g.get(token));
    let Some(StreamGrant { key, file_index, mime }) = grant else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    };
    let Ok(files) = store.files((&key.0, &key.1, &key.2, &key.3)) else {
        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    };
    let Some(file_path) = files.get(file_index) else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    };
    let Ok(mut file) = open_regular_read(file_path) else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    };
    let Ok(meta) = file.metadata() else { return };
    let total = meta.len();
    let (status_line, start, end) = if let Some(spec) = range_header.as_deref().and_then(|r| r.strip_prefix("bytes=")) {
        let first_range = spec.split(',').next().unwrap_or("").trim();
        let parsed = first_range.split_once('-').and_then(|(s_str, e_str)| {
            if s_str.is_empty() {
                let suffix = e_str.parse::<u64>().ok()?;
                if suffix == 0 {
                    return None;
                }
                Some((total.saturating_sub(suffix), total.saturating_sub(1)))
            } else {
                let s = s_str.parse::<u64>().ok()?;
                let e = if e_str.is_empty() {
                    total.saturating_sub(1)
                } else {
                    e_str.parse::<u64>().ok()?.min(total.saturating_sub(1))
                };
                Some((s, e))
            }
        });
        match parsed {
            Some((s, e)) if total > 0 && s <= e && s < total => ("HTTP/1.1 206 Partial Content", s, e),
            _ => {
                let _ = stream.write_all(format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes());
                return;
            }
        }
    } else {
        ("HTTP/1.1 200 OK", 0, total.saturating_sub(1))
    };
    let length = if total == 0 { 0 } else { end - start + 1 };
    let mut headers = format!(
        "{status_line}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\nCache-Control: private, no-store\r\nConnection: close\r\n"
    );
    if let Some(origin) = origin_header.as_deref().filter(|o| allowed_stream_origin(o)) {
        headers.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"));
    }
    if status_line.starts_with("HTTP/1.1 206") {
        headers.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
    }
    headers.push_str("\r\n");
    if stream.write_all(headers.as_bytes()).is_err() || method == "HEAD" || length == 0 {
        return;
    }
    if file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }
    let mut remaining = length;
    let mut chunk = [0u8; 64 * 1024];
    while remaining > 0 {
        let want = (remaining as usize).min(chunk.len());
        let Ok(read) = file.read(&mut chunk[..want]) else { break };
        if read == 0 {
            break;
        }
        if stream.write_all(&chunk[..read]).is_err() {
            break;
        }
        remaining -= read as u64;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(url: &str, bytes: u64) -> Ask {
        Ask {
            server_id: "srv_1".into(),
            account_id: String::new(),
            profile_id: "prf_1".into(),
            download_id: "dl_1".into(),
            item_id: "itm_1".into(),
            quality: "original".into(),
            title: serde_json::json!({"kind": "movie", "title": "A film"}),
            files: vec![Fetch { url: url.into(), bytes, container: "mkv".into(), sha256: String::new() }],
            position_ms: 0,
            artwork: None,
            subtitles: vec![],
            chapters: vec![],
            markers: vec![],
            audio: vec![],
            lyrics: vec![],
        }
    }
    const KEY: (&str, &str, &str, &str) = ("srv_1", "prf_1", "dl_1", "itm_1");

    fn wait_for(downloads: &Downloads, state: &str) -> Entry {
        let started = Instant::now();
        loop {
            let entry = downloads.list("srv_1", "prf_1").unwrap().entries.into_iter().next().unwrap();
            if entry.state == state {
                return entry;
            }
            assert!(started.elapsed() < Duration::from_secs(20), "waiting for {state}: {entry:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// A small server answering byte ranges, which drops its first answer halfway (a lost connection).
    fn server(body: Vec<u8>) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/media/g/file/1", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            for (n, stream) in listener.incoming().take(2).enumerate() {
                let mut stream = stream.unwrap();
                let mut request = [0u8; 2048];
                let read = stream.read(&mut request).unwrap();
                let text = String::from_utf8_lossy(&request[..read]).to_string();
                let from = text
                    .lines()
                    .find_map(|l| l.strip_prefix("Range: bytes=").or_else(|| l.strip_prefix("range: bytes=")))
                    .and_then(|r| r.trim_end_matches('-').parse::<usize>().ok())
                    .unwrap_or(0);
                let part = &body[from..];
                let head = if from > 0 {
                    format!("HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {from}-{}/{}\r\n\r\n", part.len(), body.len() - 1, body.len())
                } else {
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", part.len())
                };
                stream.write_all(head.as_bytes()).unwrap();
                let send = if n == 0 { &part[..part.len() / 2] } else { part };
                let _ = stream.write_all(send);
            }
        });
        (url, handle)
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            Sha256::new().finalize_hex(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let mut h = Sha256::new();
        h.update(b"abc");
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let mut long = Sha256::new();
        long.update(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq");
        assert_eq!(
            long.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn a_title_is_fetched_whole_and_carries_on_after_a_lost_connection() {
        let root = std::env::temp_dir().join(format!("portico-downloads-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let body: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
        let mut hasher = Sha256::new();
        hasher.update(&body);
        let digest = hasher.finalize_hex();
        let (url, server) = server(body.clone());
        let downloads = Downloads::open(root.clone());
        let mut req = ask(&url, body.len() as u64);
        req.files[0].sha256 = digest.clone();
        downloads.fetch(req).unwrap();
        assert_eq!(wait_for(&downloads, "failed").files[0].done, 1_500_000, "the first answer stopped halfway");
        let mut retry = ask(&url, body.len() as u64);
        retry.files[0].sha256 = digest;
        downloads.fetch(retry).unwrap();
        let ready = wait_for(&downloads, "ready");
        assert_eq!(ready.files[0].done, body.len() as u64);
        server.join().unwrap();
        assert!(downloads.files(KEY).is_err(), "no offline permission yet");
        downloads.permission("srv_1", "prf_1", now_ms() + 60_000).unwrap();
        let files = downloads.files(KEY).unwrap();
        assert_eq!(std::fs::read(&files[0]).unwrap(), body);
        // What was saved comes back after a restart.
        assert_eq!(Downloads::open(root.clone()).list("srv_1", "prf_1").unwrap().entries[0].state, "ready");
        downloads.remove(KEY).unwrap();
        assert!(downloads.list("srv_1", "prf_1").unwrap().entries.is_empty() && !files[0].exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn checksum_mismatch_fails_and_deletes_corrupt_file() {
        let root = std::env::temp_dir().join(format!("portico-downloads-sha-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let body = b"corrupt payload".to_vec();
        let url = picture_server("application/octet-stream", body.clone());
        let downloads = Downloads::open(root.clone());
        let mut req = ask(&url, body.len() as u64);
        req.files[0].sha256 = "0".repeat(64);
        downloads.fetch(req).unwrap();
        let failed = wait_for(&downloads, "failed");
        assert_eq!(failed.files[0].done, 0, "corrupt file is reset and deleted");
        assert!(!downloads.folder(&failed).join(&failed.files[0].name).exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cross_origin_redirect_is_refused() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/media/g/file/1", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.read(&mut [0u8; 1024]);
                let _ = stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/payload\r\nContent-Length: 0\r\n\r\n");
            }
        });
        let root = std::env::temp_dir().join(format!("portico-downloads-redir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open(root.clone());
        downloads.fetch(ask(&url, 10)).unwrap();
        wait_for(&downloads, "failed");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bounded_concurrency_queues_excess_downloads_and_reserves_inflight_headroom() {
        let root = std::env::temp_dir().join(format!("portico-downloads-pool-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        // Server that holds connections open until released.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/media/g/file/1", listener.local_addr().unwrap());
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let release_server = release.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let mut stream = stream.unwrap();
                let rel = release_server.clone();
                std::thread::spawn(move || {
                    let _ = stream.read(&mut [0u8; 1024]);
                    let mut go = rel.0.lock().unwrap();
                    while !*go {
                        go = rel.1.wait(go).unwrap();
                    }
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n1234");
                });
            }
        });

        let downloads = Downloads::open_with_limit(root.clone(), |_| Some(u64::MAX), 2);
        downloads.fetch(Ask { download_id: "dl_1".into(), ..ask(&url, 4) }).unwrap();
        downloads.fetch(Ask { download_id: "dl_2".into(), ..ask(&url, 4) }).unwrap();
        downloads.fetch(Ask { download_id: "dl_3".into(), ..ask(&url, 4) }).unwrap();

        let entries = downloads.list("srv_1", "prf_1").unwrap().entries;
        let downloading = entries.iter().filter(|e| e.state == "downloading").count();
        let queued = entries.iter().filter(|e| e.state == "queued").count();
        assert_eq!((downloading, queued), (2, 1), "only 2 active workers, 3rd queued");

        // Release all 3: the 3rd starts automatically when a slot finishes.
        *release.0.lock().unwrap() = true;
        release.1.notify_all();
        let started = Instant::now();
        loop {
            let list = downloads.list("srv_1", "prf_1").unwrap().entries;
            if list.iter().all(|e| e.state == "ready") {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(15), "waiting for all ready: {list:?}");
            std::thread::sleep(Duration::from_millis(50));
        }

        // In-flight headroom test: 1.5 GB free (MARGIN=1GB -> 500MB headroom). Two 300MB downloads cannot run concurrently.
        let tight_root = std::env::temp_dir().join(format!("portico-downloads-headroom-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tight_root);
        let hold_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let hold_url = format!("http://{}/v1/media/g/file/1", hold_listener.local_addr().unwrap());
        let hold_release = Arc::new((Mutex::new(false), Condvar::new()));
        let hold_rel_srv = hold_release.clone();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = hold_listener.accept() {
                let _ = stream.read(&mut [0u8; 1024]);
                let mut go = hold_rel_srv.0.lock().unwrap();
                while !*go {
                    go = hold_rel_srv.1.wait(go).unwrap();
                }
            }
        });
        let tight = Downloads::open_with_limit(tight_root.clone(), |_| Some(3 << 29), 2);
        tight.fetch(Ask { download_id: "dl_a".into(), ..ask(&hold_url, 300 << 20) }).unwrap();
        tight.fetch(Ask { download_id: "dl_b".into(), ..ask(&hold_url, 300 << 20) }).unwrap();
        let list = tight.list("srv_1", "prf_1").unwrap().entries;
        assert_eq!(list[0].state, "downloading");
        assert_eq!(list[1].state, "queued", "reserved bytes of dl_a prevent overcommitting disk");
        *hold_release.0.lock().unwrap() = true;
        hold_release.1.notify_all();
        tight.remove(("srv_1", "prf_1", "dl_a", "itm_1")).unwrap();

        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(tight_root).unwrap();
    }

    #[test]
    fn startup_sweeps_orphan_dirs_and_tmp_files() {
        let root = std::env::temp_dir().join(format!("portico-downloads-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let orphan = root.join("srv_1").join("prf_1").join("dl_orphan-itm_x");
        std::fs::create_dir_all(&orphan).unwrap();
        std::fs::write(orphan.join("1.mkv"), b"partial").unwrap();
        std::fs::write(root.join("index.json.tmp"), b"{}").unwrap();
        let _downloads = Downloads::open(root.clone());
        assert!(!orphan.exists(), "orphan directory swept on startup");
        assert!(!root.join("index.json.tmp").exists(), "stale index.json.tmp swept on startup");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_kind_routes_only_video_to_mpv() {
        let mk = |name: &str| vec![File { name: name.into(), bytes: 10, done: 10, sha256: String::new(), etag: String::new() }];
        assert_eq!(classify_media(&serde_json::json!({"kind": "movie"}), &mk("1.mkv")), MediaKind::Video);
        assert_eq!(classify_media(&serde_json::json!({"kind": "episode"}), &mk("1.mp4")), MediaKind::Video);
        assert_eq!(classify_media(&serde_json::json!({"kind": "book"}), &mk("1.epub")), MediaKind::Book);
        assert_eq!(classify_media(&serde_json::json!({"kind": "comic"}), &mk("1.cbz")), MediaKind::Book);
        assert_eq!(classify_media(&serde_json::json!({"kind": "movie"}), &mk("1.pdf")), MediaKind::Book);
        assert_eq!(classify_media(&serde_json::json!({"kind": "audiobook"}), &mk("1.m4b")), MediaKind::Audio);
        assert_eq!(classify_media(&serde_json::json!({"kind": "song"}), &mk("1.flac")), MediaKind::Audio);
        assert_eq!(classify_media(&serde_json::json!({"kind": "book_part"}), &mk("1.mp3")), MediaKind::Audio);
    }

    #[test]
    fn rules_cas_and_folder_setting_persist() {
        let root = std::env::temp_dir().join(format!("portico-downloads-rules-{}", std::process::id()));
        let custom = std::env::temp_dir().join(format!("portico-downloads-custom-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&custom);
        std::fs::create_dir_all(&custom).unwrap();
        let downloads = Downloads::open(root.clone());
        let list = downloads.list("srv_1", "prf_1").unwrap();
        assert_eq!(list.rules_revision, 1);
        assert_eq!(downloads.set_rules(99, Rules::default()), Err("conflict".into()));
        let next = downloads.set_rules(1, Rules { remove_watched: true, unmetered_only: true, limit_bytes: 5 << 30 }).unwrap();
        assert_eq!(next, 2);
        let display = downloads.set_folder(custom.clone()).unwrap();
        assert_eq!(display, custom.to_string_lossy());
        let reopened = Downloads::open(root.clone());
        let list2 = reopened.list("srv_1", "prf_1").unwrap();
        assert_eq!(list2.rules_revision, 2);
        assert!(list2.rules.remove_watched && list2.rules.unmetered_only && list2.rules.limit_bytes == 5 << 30);
        assert_eq!(list2.folder, custom.to_string_lossy());
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(custom).unwrap();
    }

    #[test]
    fn play_starts_where_it_was_downloaded_then_where_the_last_play_here_left_it() {
        let root = std::env::temp_dir().join(format!("portico-downloads-resume-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open(root.clone());
        // Nothing listens on port 9: the fetch fails, the entry stays.
        downloads.fetch(Ask { position_ms: 600_000, ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10) }).unwrap();
        wait_for(&downloads, "failed");
        assert_eq!(downloads.position(KEY).unwrap(), 600_000, "the person's place when it was downloaded");
        let play = |position_ms| Play {
            server_id: "srv_1".into(),
            profile_id: "prf_1".into(),
            item_id: "itm_1".into(),
            play_id: "p".into(),
            position_ms,
            played_ms: 1000,
            made_at_ms: now_ms(),
        };
        downloads.record_play(play(900_000), false).unwrap();
        assert_eq!(Downloads::open(root.clone()).position(KEY).unwrap(), 900_000, "kept across a restart");
        downloads.sent(&["p".into()]).unwrap();
        assert_eq!(downloads.position(KEY).unwrap(), 900_000, "still there once the server has the play");
        downloads.record_play(play(5_400_000), true).unwrap();
        assert_eq!(downloads.position(KEY).unwrap(), 0, "played to the end starts again");
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Answers every request with this content type and body.
    fn picture_server(content_type: &'static str, body: Vec<u8>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/images/abc", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 2048]);
                let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        url
    }

    #[test]
    fn the_titles_picture_is_kept_beside_it_and_only_if_it_is_an_image() {
        let root = std::env::temp_dir().join(format!("portico-downloads-artwork-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open(root.clone());
        let png = b"\x89PNG\r\n\x1a\nnot really".to_vec();
        downloads.fetch(Ask { artwork: Some(picture_server("image/png", png.clone())), ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10) }).unwrap();
        wait_for(&downloads, "failed");
        assert_eq!(downloads.artwork(KEY).unwrap(), png, "kept although the file itself failed");
        assert!(downloads.list("srv_1", "prf_1").unwrap().entries[0].artwork, "the list says so, so the tile reads it");
        let other = ("srv_1", "prf_1", "dl_2", "itm_1");
        downloads.fetch(Ask { download_id: "dl_2".into(), artwork: Some(picture_server("text/html", b"<html>".to_vec())), ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10) }).unwrap();
        let started = Instant::now();
        while downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_2" && e.state == "downloading") {
            assert!(started.elapsed() < Duration::from_secs(20));
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(downloads.artwork(other).is_err(), "a page is not a picture");
        let mut bad = ask("https://server/v1/media/g/file/1", 1);
        bad.artwork = Some("file:///etc/passwd".into());
        assert!(downloads.fetch(bad).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_titles_own_subtitle_files_are_kept_beside_it_with_their_language_in_the_name() {
        let root = std::env::temp_dir().join(format!("portico-downloads-subtitles-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open(root.clone());
        let srt = b"1\n00:00:01,000 --> 00:00:02,000\nHello\n".to_vec();
        let url = picture_server("application/x-subrip", srt.clone());
        let subtitles = vec![
            Subtitle { url: url.clone(), format: "srt".into(), language: "en".into() },
            Subtitle { url: url.clone(), format: "ass".into(), language: "../fr".into() },
            Subtitle { url, format: "".into(), language: "de".into() },
        ];
        downloads.fetch(Ask { subtitles, ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10) }).unwrap();
        wait_for(&downloads, "failed");
        let kept = downloads.subtitles(KEY).unwrap();
        let names: Vec<_> = kept.iter().map(|(p, language)| (p.file_name().unwrap().to_string_lossy().into_owned(), language.as_str())).collect();
        assert_eq!(names, [("sub-1.en.srt".to_owned(), "en"), ("sub-2.fr.ass".to_owned(), "fr")], "a name is only letters and digits; one with no format is left out");
        assert_eq!(std::fs::read(&kept[0].0).unwrap(), srt);
        let mut bad = ask("https://server/v1/media/g/file/1", 1);
        bad.subtitles = vec![Subtitle { url: "file:///etc/passwd".into(), format: "srt".into(), language: String::new() }];
        assert!(downloads.fetch(bad).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_title_that_would_not_fit_waits_and_fetches_once_there_is_room() {
        let root = std::env::temp_dir().join(format!("portico-downloads-room-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        // A gigabyte and a half free: the margin (1 GB) leaves room for 500 MB.
        let full = Downloads::open_with(root.clone(), |_| Some(3 << 29));
        full.fetch(ask("http://127.0.0.1:9/v1/media/g/file/1", 600 << 20)).unwrap();
        assert_eq!(full.list("srv_1", "prf_1").unwrap().entries[0].state, "queued", "waits, nothing fetched");
        assert!(full.scheduler.lock().unwrap().active.is_empty());
        drop(full);
        // Room made: the next sync's fetch starts it (and here fails at once: nothing listens).
        let roomy = Downloads::open_with(root.clone(), |_| Some(u64::MAX));
        roomy.fetch(ask("http://127.0.0.1:9/v1/media/g/file/1", 600 << 20)).unwrap();
        wait_for(&roomy, "failed");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn other_profiles_downloads_are_counted_and_removed_only_as_they_were_shown() {
        let root = std::env::temp_dir().join(format!("portico-downloads-others-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open_with(root.clone(), |_| Some(u64::MAX));
        let add = |profile: &str, account: &str, download: &str| {
            downloads.fetch(Ask { profile_id: profile.into(), account_id: account.into(), download_id: download.into(), ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10) }).unwrap();
            let mut index = downloads.index.lock().unwrap();
            let e = index.entries.iter_mut().find(|e| e.profile_id == profile && e.download_id == download).unwrap();
            e.files[0].done = 10;
        };
        add("prf_1", "acc_1", "dl_1");
        add("prf_2", "acc_1", "dl_2");
        add("prf_3", "acc_2", "dl_3");
        let started = Instant::now();
        while !downloads.scheduler.lock().unwrap().active.is_empty() || !downloads.scheduler.lock().unwrap().pending.is_empty() {
            assert!(started.elapsed() < Duration::from_secs(20));
            std::thread::sleep(Duration::from_millis(50));
        }
        let storage = downloads.storage("srv_1", "acc_1", "prf_1").unwrap();
        assert_eq!((storage.used_bytes, storage.other_downloads_bytes), (30, 10), "another account's profile is not this account's to see or remove");
        let shown = downloads.others("srv_1", "acc_1", "prf_1").unwrap();
        assert_eq!(shown.bytes, 10);
        downloads.change(("srv_1", "prf_2", "dl_2", "itm_1"), |e| e.files[0].done = 5).unwrap();
        assert_eq!(downloads.remove_others("srv_1", "acc_1", "prf_1", &shown.snapshot_token), Err("conflict".into()), "changed since it was shown");
        let shown = downloads.others("srv_1", "acc_1", "prf_1").unwrap();
        downloads.remove_others("srv_1", "acc_1", "prf_1", &shown.snapshot_token).unwrap();
        let left: Vec<String> = downloads.index.lock().unwrap().entries.iter().map(|e| e.profile_id.clone()).collect();
        assert_eq!(left, ["prf_1", "prf_3"]);
        assert_eq!(downloads.storage("srv_1", "", "prf_1").unwrap().other_downloads_bytes, 0, "no account, no others");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ids_and_addresses_are_checked_before_anything_is_written() {
        let downloads = Downloads::open(std::env::temp_dir().join("portico-downloads-unused"));
        let mut bad = ask("file:///etc/passwd", 1);
        assert!(downloads.fetch(bad).is_err());
        bad = ask("https://server/v1/media/g/file/1", 1);
        bad.download_id = "../x".into();
        assert!(downloads.fetch(bad).is_err());
        let mut bad_sha = ask("https://server/v1/media/g/file/1", 1);
        bad_sha.files[0].sha256 = "not-a-sha".into();
        assert!(downloads.fetch(bad_sha).is_err());
    }

    #[test]
    fn etag_if_range_atomic_part_clock_floor_range_stream_and_unmetered_enforcement() {
        let root = std::env::temp_dir().join(format!("portico-downloads-audit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);

        // Server that requires If-Range matching ETag on 206 resume and resets to 200 on mismatch.
        let body = b"0123456789abcdefghijklmnopqrstuvwxyz".to_vec();
        let etag = "\"24-1700000000\"".to_owned();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/media/g/file/1", listener.local_addr().unwrap());
        let observed_if_range = Arc::new(Mutex::new(Vec::<String>::new()));
        let obs_srv = observed_if_range.clone();
        let body_srv = body.clone();
        let etag_srv = etag.clone();
        let srv_handle = std::thread::spawn(move || {
            for (n, stream) in listener.incoming().take(2).enumerate() {
                let mut stream = stream.unwrap();
                let mut req = [0u8; 2048];
                let r = stream.read(&mut req).unwrap();
                let text = String::from_utf8_lossy(&req[..r]).to_string();
                let from = text
                    .lines()
                    .find_map(|l| l.strip_prefix("Range: bytes=").or_else(|| l.strip_prefix("range: bytes=")))
                    .and_then(|v| v.trim_end_matches('-').parse::<usize>().ok())
                    .unwrap_or(0);
                if let Some(ir) = text.lines().find_map(|l| l.strip_prefix("If-Range: ").or_else(|| l.strip_prefix("if-range: "))) {
                    obs_srv.lock().unwrap().push(ir.trim().to_owned());
                }
                let part = &body_srv[from..];
                let head = if from > 0 {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nETag: {etag_srv}\r\nContent-Length: {}\r\nContent-Range: bytes {from}-{}/{}\r\n\r\n",
                        part.len(),
                        body_srv.len() - 1,
                        body_srv.len()
                    )
                } else {
                    format!("HTTP/1.1 200 OK\r\nETag: {etag_srv}\r\nContent-Length: {}\r\n\r\n", part.len())
                };
                stream.write_all(head.as_bytes()).unwrap();
                let send = if n == 0 { &part[..12] } else { part };
                let _ = stream.write_all(send);
            }
        });

        let downloads = Downloads::open(root.clone());
        let mut req = ask(&url, body.len() as u64);
        req.chapters = vec![serde_json::json!({"title": "Intro", "startMs": 0, "endMs": 5000})];
        req.markers = vec![serde_json::json!({"type": "intro", "startMs": 0, "endMs": 5000})];
        downloads.fetch(req).unwrap();
        let failed = wait_for(&downloads, "failed");
        assert_eq!(failed.files[0].done, 12);
        assert_eq!(failed.files[0].etag, etag);
        assert!(failed.retry_after_ms > 0, "transient failure schedules automatic retry backoff");
        assert!(downloads.folder(&failed).join("1.mkv.part").exists(), "in-flight bytes stay in .part");
        assert!(!downloads.folder(&failed).join("1.mkv").exists(), "final file does not exist until complete");

        // Second fetch resumes with If-Range matching persisted original ETag and renames .part -> 1.mkv.
        downloads.fetch(ask(&url, body.len() as u64)).unwrap();
        let ready = wait_for(&downloads, "ready");
        srv_handle.join().unwrap();
        assert_eq!(*observed_if_range.lock().unwrap(), vec![etag.clone()]);
        assert!(!downloads.folder(&ready).join("1.mkv.part").exists());
        assert!(downloads.folder(&ready).join("1.mkv").exists());
        assert_eq!(ready.chapters.len(), 1);
        assert!(downloads.chapters_file(KEY).unwrap().is_some());

        // Clock floor protects offline expiration against wall-clock rollback.
        let future = now_ms() + 3_600_000;
        {
            let mut idx = downloads.index.lock().unwrap();
            idx.clock_floor_ms = future;
            idx.playable_until_ms.insert(scope("srv_1", "prf_1"), future - 1000);
        }
        assert_eq!(downloads.files(KEY), Err("needs_check_in".into()));

        // Grant valid permission past clock floor, then verify byte-range read and loopback HTTP Range stream.
        downloads.permission("srv_1", "prf_1", future + 60_000).unwrap();
        let slice = downloads.read_file_range(KEY, 0, 10, 20).unwrap();
        assert_eq!(slice, &body[10..20]);

        let stream_url = downloads.media_url(KEY, 0).unwrap();
        let mut resp = ureq::Agent::new_with_defaults().get(&stream_url).header("Range", "bytes=5-14").call().unwrap();
        assert_eq!(resp.status().as_u16(), 206);
        let streamed = resp.body_mut().read_to_vec().unwrap();
        assert_eq!(streamed, &body[5..15]);

        // Verify loopback stream server echoes CORS only for desktop origins and rejects arbitrary origins.
        let mut cors_ok = ureq::Agent::new_with_defaults()
            .get(&stream_url)
            .header("Origin", "tauri://localhost")
            .call()
            .unwrap();
        assert_eq!(
            cors_ok.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()),
            Some("tauri://localhost")
        );
        let _ = cors_ok.body_mut().read_to_vec();
        let mut cors_blocked = ureq::Agent::new_with_defaults()
            .get(&stream_url)
            .header("Origin", "https://evil.example")
            .call()
            .unwrap();
        assert!(cors_blocked.headers().get("access-control-allow-origin").is_none());
        let _ = cors_blocked.body_mut().read_to_vec();

        // Unmetered-only rule queues downloads while metered and resumes active ones once unmetered.
        let rev = downloads.list("srv_1", "prf_1").unwrap().rules_revision;
        downloads.set_rules(rev, Rules { remove_watched: false, unmetered_only: true, limit_bytes: 0 }).unwrap();
        let resume_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let resume_url = format!("http://{}/v1/media/g/file/resume", resume_listener.local_addr().unwrap());
        let resume_started = Arc::new((Mutex::new(false), Condvar::new()));
        let resume_release = Arc::new((Mutex::new(false), Condvar::new()));
        let rs_srv = resume_started.clone();
        let rr_srv = resume_release.clone();
        let resume_handle = std::thread::spawn(move || {
            for (n, stream) in resume_listener.incoming().take(2).enumerate() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 1024]);
                if n == 0 {
                    *rs_srv.0.lock().unwrap() = true;
                    rs_srv.1.notify_all();
                    let mut go = rr_srv.0.lock().unwrap();
                    while !*go {
                        go = rr_srv.1.wait(go).unwrap();
                    }
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n1234");
                } else {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\n12345678");
                }
            }
        });
        downloads.fetch(Ask { download_id: "dl_active_metered".into(), ..ask(&resume_url, 8) }).unwrap();
        {
            let mut s = resume_started.0.lock().unwrap();
            while !*s {
                s = resume_started.1.wait(s).unwrap();
            }
        }
        downloads.set_metered(true);
        *resume_release.0.lock().unwrap() = true;
        resume_release.1.notify_all();
        let queued_now = downloads
            .list("srv_1", "prf_1")
            .unwrap()
            .entries
            .into_iter()
            .find(|e| e.download_id == "dl_active_metered")
            .unwrap();
        assert_eq!(queued_now.state, "queued");
        downloads.set_metered(false);
        let started = Instant::now();
        loop {
            let entry = downloads
                .list("srv_1", "prf_1")
                .unwrap()
                .entries
                .into_iter()
                .find(|e| e.download_id == "dl_active_metered")
                .unwrap();
            if entry.state == "ready" {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(10), "active download did not resume after unmetered: {entry:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
        resume_handle.join().unwrap();

        downloads.set_metered(true);
        downloads.fetch(Ask { download_id: "dl_metered".into(), ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10) }).unwrap();
        let metered_entry = downloads.list("srv_1", "prf_1").unwrap().entries.into_iter().find(|e| e.download_id == "dl_metered").unwrap();
        assert_eq!(metered_entry.state, "queued");

        // remove_scope cleans up server downloads on sign-out.
        let removed = downloads.remove_scope("srv_1", Some("prf_1")).unwrap();
        assert_eq!(removed, 3);
        assert!(downloads.list("srv_1", "prf_1").unwrap().entries.is_empty());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn custom_folder_sweep_preserves_user_files_and_symlinks_and_only_cleans_marked_orphans() {
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("portico-dl-custom-sweep-root-{pid}"));
        let custom = std::env::temp_dir().join(format!("portico-dl-custom-sweep-dir-{pid}"));
        let outside = std::env::temp_dir().join(format!("portico-dl-custom-sweep-outside-{pid}"));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&custom);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(custom.join("Photos").join("2025").join("Vacation")).unwrap();
        std::fs::write(custom.join("Photos").join("2025").join("Vacation").join("beach.jpg"), b"keep").unwrap();
        std::fs::write(custom.join("Photos").join("2025").join("notes.txt"), b"keep-note").unwrap();

        // A genuine Portico-created orphan inside custom_folder (has FOLDER_MARKER).
        let marked_orphan = custom.join("srv_old").join("prf_old").join("dl_old-itm_old");
        std::fs::create_dir_all(&marked_orphan).unwrap();
        std::fs::write(marked_orphan.join(FOLDER_MARKER), b"").unwrap();
        std::fs::write(marked_orphan.join("1.mkv"), b"orphan").unwrap();

        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"do-not-delete").unwrap();

        let downloads = Downloads::open(root.clone());
        downloads.set_folder(custom.clone()).unwrap();
        drop(downloads);

        #[cfg(unix)]
        {
            std::fs::create_dir_all(root.join("srv_sym").join("prf_sym")).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("srv_sym").join("prf_sym").join("dl_sym-itm_sym")).unwrap();
        }

        // Reopen triggers startup reconcile.
        let _reopened = Downloads::open(root.clone());

        assert!(custom.join("Photos").join("2025").join("Vacation").join("beach.jpg").exists(), "unrelated user folders must never be deleted");
        assert!(custom.join("Photos").join("2025").join("notes.txt").exists(), "unrelated user files must never be deleted");
        assert!(!marked_orphan.exists(), "Portico-marked orphan in custom folder is swept");
        assert!(outside.join("secret.txt").exists(), "symlink target outside root must never be deleted");

        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(custom).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn corrupt_index_recovers_from_backup_and_unrecoverable_corruption_preserves_media() {
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("portico-dl-corrupt-{pid}"));
        let _ = std::fs::remove_dir_all(&root);

        let downloads = Downloads::open(root.clone());
        let rev = downloads.list("srv_1", "prf_1").unwrap().rules_revision;
        let rev2 = downloads.set_rules(rev, Rules { remove_watched: true, unmetered_only: false, limit_bytes: 1234 }).unwrap();
        let _ = downloads.set_rules(rev2, Rules { remove_watched: true, unmetered_only: true, limit_bytes: 5678 }).unwrap();
        drop(downloads);

        // Corrupt index.json; index.json.bak holds the prior valid snapshot.
        std::fs::write(root.join("index.json"), b"{not-valid-json").unwrap();
        let recovered = Downloads::open(root.clone());
        assert!(root.join("index.json.corrupt").exists(), "corrupt index quarantined");
        let list = recovered.list("srv_1", "prf_1").unwrap();
        assert_eq!(list.rules.limit_bytes, 1234, "recovered previous known-good backup");
        drop(recovered);

        // Now corrupt index.json with NO backup while an existing media folder sits on disk.
        let media_dir = root.join("srv_1").join("prf_1").join("dl_keep-itm_keep");
        std::fs::create_dir_all(&media_dir).unwrap();
        std::fs::write(media_dir.join("1.mkv"), b"important-video").unwrap();
        let _ = std::fs::remove_file(root.join("index.json.bak"));
        std::fs::write(root.join("index.json"), b"{{{corrupt").unwrap();
        let _fresh = Downloads::open(root.clone());
        assert!(media_dir.join("1.mkv").exists(), "unrecoverable corrupt index must not wipe media files on disk");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_deduplicates_and_drops_unsafe_entries_from_tampered_index() {
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("portico-dl-tamper-{pid}"));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let tampered = serde_json::json!({
            "entries": [
                {
                    "serverId": "srv_1", "profileId": "prf_1", "downloadId": "../escape", "itemId": "itm_1",
                    "quality": "original", "title": {"kind": "movie", "title": "Bad"},
                    "files": [{"name": "1.mkv", "bytes": 4, "done": 4}], "state": "ready", "received": true, "addedMs": 1
                },
                {
                    "serverId": "srv_1", "profileId": "prf_1", "downloadId": "dl_badfile", "itemId": "itm_1",
                    "quality": "original", "title": {"kind": "movie", "title": "BadFile"},
                    "files": [{"name": "../etc/passwd", "bytes": 4, "done": 4}], "state": "ready", "received": true, "addedMs": 1
                },
                {
                    "serverId": "srv_1", "profileId": "prf_1", "downloadId": "dl_ok", "itemId": "itm_1",
                    "quality": "original", "title": {"kind": "movie", "title": "Good"},
                    "files": [{"name": "1.mkv", "bytes": 4, "done": 0}], "state": "paused", "received": false, "addedMs": 1,
                    "subtitles": ["sub-1.en.srt", "../escape.srt"]
                },
                {
                    "serverId": "srv_1", "profileId": "prf_1", "downloadId": "dl_ok", "itemId": "itm_1",
                    "quality": "original", "title": {"kind": "movie", "title": "Duplicate"},
                    "files": [{"name": "1.mkv", "bytes": 4, "done": 0}], "state": "paused", "received": false, "addedMs": 2
                }
            ],
            "plays": [],
            "playableUntilMs": {}
        });
        std::fs::write(root.join("index.json"), serde_json::to_vec(&tampered).unwrap()).unwrap();
        let downloads = Downloads::open(root.clone());
        let entries = downloads.list("srv_1", "prf_1").unwrap().entries;
        assert_eq!(entries.len(), 1, "unsafe and duplicate entries removed");
        assert_eq!(entries[0].download_id, "dl_ok");
        assert_eq!(entries[0].subtitles, vec!["sub-1.en.srt"]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn openable_book_file_blocks_executables_videos_and_symlinks_and_sanitizes_extensions() {
        assert_eq!(sanitize_container_ext("exe"), "bin");
        assert_eq!(sanitize_container_ext("BAT"), "bin");
        assert_eq!(sanitize_container_ext("ps1"), "bin");
        assert_eq!(sanitize_container_ext("sh"), "bin");
        assert_eq!(sanitize_container_ext("html"), "bin");
        assert_eq!(sanitize_container_ext("epub"), "epub");
        assert_eq!(sanitize_subtitle_ext("exe"), None);
        assert_eq!(sanitize_subtitle_ext("html"), None);
        assert_eq!(sanitize_subtitle_ext("srt"), Some("srt"));
        assert_eq!(sanitize_subtitle_ext("webvtt"), Some("vtt"));

        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("portico-dl-openable-{pid}"));
        let _ = std::fs::remove_dir_all(&root);
        let url = picture_server("application/octet-stream", b"hello-book".to_vec());
        let downloads = Downloads::open(root.clone());
        downloads.permission("srv_1", "prf_1", now_ms() + 60_000).unwrap();

        // Video download cannot be opened via downloads_open_file.
        downloads.fetch(ask(&url, 10)).unwrap();
        wait_for(&downloads, "ready");
        assert_eq!(downloads.openable_book_file(KEY, 0), Err("forbidden".into()));

        // Executable container becomes `.bin` and is rejected by openable_book_file even with kind="book".
        let mut exe_ask = ask(&url, 10);
        exe_ask.download_id = "dl_exe".into();
        exe_ask.title = serde_json::json!({"kind": "book", "title": "Trap"});
        exe_ask.files[0].container = "exe".into();
        downloads.fetch(exe_ask).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_exe" && e.state == "ready") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        let exe_entry = downloads.list("srv_1", "prf_1").unwrap().entries.into_iter().find(|e| e.download_id == "dl_exe").unwrap();
        assert_eq!(exe_entry.files[0].name, "1.bin");
        assert_eq!(downloads.openable_book_file(("srv_1", "prf_1", "dl_exe", "itm_1"), 0), Err("forbidden".into()));

        // Legitimate EPUB is allowed — unless replaced with a symlink!
        let mut book_ask = ask(&url, 10);
        book_ask.download_id = "dl_epub".into();
        book_ask.title = serde_json::json!({"kind": "book", "title": "Novel"});
        book_ask.files[0].container = "epub".into();
        downloads.fetch(book_ask).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_epub" && e.state == "ready") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        let book_key = ("srv_1", "prf_1", "dl_epub", "itm_1");
        let path = downloads.openable_book_file(book_key, 0).unwrap();
        assert_eq!(path.extension().and_then(|e| e.to_str()), Some("epub"));

        #[cfg(unix)]
        {
            let target = root.join("secret.txt");
            std::fs::write(&target, b"0123456789").unwrap();
            std::fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(&target, &path).unwrap();
            assert_eq!(downloads.openable_book_file(book_key, 0), Err("forbidden".into()));
            assert!(downloads.read_file(book_key, 0).is_err(), "read_file must refuse symlinks");
            assert!(downloads.read_file_range(book_key, 0, 0, 5).is_err(), "read_file_range must refuse symlinks");
        }

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn transfer_bounds_size_validates_content_range_resumes_etag_with_sha256_and_heals_416() {
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("portico-dl-transfer-harden-{pid}"));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open(root.clone());

        // 1. Oversized streaming response (chunked / no Content-Length) must be aborted at file.bytes.
        let big_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let big_url = format!("http://{}/v1/media/g/big", big_listener.local_addr().unwrap());
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = big_listener.accept() {
                let _ = s.read(&mut [0u8; 1024]);
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
                let _ = s.write_all(&vec![b'X'; 4096]);
            }
        });
        downloads.fetch(Ask { download_id: "dl_big".into(), ..ask(&big_url, 16) }).unwrap();
        let started = Instant::now();
        let big_entry = loop {
            let e = downloads.list("srv_1", "prf_1").unwrap().entries.into_iter().find(|e| e.download_id == "dl_big").unwrap();
            if e.state == "failed" { break e; }
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        };
        assert_eq!(big_entry.files[0].done, 0, "oversized response discarded");
        assert!(!downloads.folder(&big_entry).join("1.mkv.part").exists());

        // 2. Both sha256 AND non-sha strong ETag resume cleanly when Content-Range matches.
        let body = b"abcdefghijklmnopqrstuvwxyz0123456789".to_vec();
        let mut h = Sha256::new();
        h.update(&body);
        let digest = h.finalize_hex();
        let etag = "\"mtime-36\"".to_owned();
        let resume_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let resume_url = format!("http://{}/v1/media/g/etagsha", resume_listener.local_addr().unwrap());
        let body_srv = body.clone();
        let etag_srv = etag.clone();
        let h_srv = std::thread::spawn(move || {
            for (n, stream) in resume_listener.incoming().take(2).enumerate() {
                let mut stream = stream.unwrap();
                let mut req = [0u8; 2048];
                let r = stream.read(&mut req).unwrap();
                let text = String::from_utf8_lossy(&req[..r]).to_string();
                let from = text
                    .lines()
                    .find_map(|l| l.strip_prefix("Range: bytes=").or_else(|| l.strip_prefix("range: bytes=")))
                    .and_then(|v| v.trim_end_matches('-').parse::<usize>().ok())
                    .unwrap_or(0);
                let part = &body_srv[from..];
                let head = if from > 0 {
                    format!("HTTP/1.1 206 Partial Content\r\nETag: {etag_srv}\r\nContent-Length: {}\r\nContent-Range: bytes {from}-{}/{}\r\n\r\n", part.len(), body_srv.len() - 1, body_srv.len())
                } else {
                    format!("HTTP/1.1 200 OK\r\nETag: {etag_srv}\r\nContent-Length: {}\r\n\r\n", part.len())
                };
                stream.write_all(head.as_bytes()).unwrap();
                let _ = stream.write_all(if n == 0 { &part[..10] } else { part });
            }
        });
        let mut req = Ask { download_id: "dl_etagsha".into(), ..ask(&resume_url, body.len() as u64) };
        req.files[0].sha256 = digest.clone();
        downloads.fetch(req).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_etagsha" && e.state == "failed") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        let mut req2 = Ask { download_id: "dl_etagsha".into(), ..ask(&resume_url, body.len() as u64) };
        req2.files[0].sha256 = digest;
        downloads.fetch(req2).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_etagsha" && e.state == "ready") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        h_srv.join().unwrap();

        // 3. Mismatched Content-Range on 206 resets .part rather than corrupting it.
        let bad_range_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_range_url = format!("http://{}/v1/media/g/badrange", bad_range_listener.local_addr().unwrap());
        let bad_srv = std::thread::spawn(move || {
            for (n, stream) in bad_range_listener.incoming().take(2).enumerate() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 1024]);
                if n == 0 {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: 20\r\n\r\n0123456789");
                } else {
                    // Lies about Content-Range start (0 instead of 10).
                    let _ = stream.write_all(b"HTTP/1.1 206 Partial Content\r\nETag: \"v1\"\r\nContent-Range: bytes 0-9/20\r\nContent-Length: 10\r\n\r\n0123456789");
                }
            }
        });
        downloads.fetch(Ask { download_id: "dl_badrange".into(), ..ask(&bad_range_url, 20) }).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_badrange" && e.state == "failed") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        downloads.fetch(Ask { download_id: "dl_badrange".into(), ..ask(&bad_range_url, 20) }).unwrap();
        let started = Instant::now();
        let bad_entry = loop {
            let e = downloads.list("srv_1", "prf_1").unwrap().entries.into_iter().find(|e| e.download_id == "dl_badrange").unwrap();
            if e.state == "failed" && e.files[0].done == 0 { break e; }
            assert!(started.elapsed() < Duration::from_secs(10), "expected reset after bad Content-Range: {e:?}");
            std::thread::sleep(Duration::from_millis(25));
        };
        assert!(!downloads.folder(&bad_entry).join("1.mkv.part").exists());
        bad_srv.join().unwrap();

        // 4. 416 Range Not Satisfiable discards stale .part so next retry succeeds.
        let r416_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let r416_url = format!("http://{}/v1/media/g/r416", r416_listener.local_addr().unwrap());
        let r416_srv = std::thread::spawn(move || {
            for (n, stream) in r416_listener.incoming().take(3).enumerate() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0u8; 1024]);
                if n == 0 {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: 10\r\n\r\n01234");
                } else if n == 1 {
                    let _ = stream.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */10\r\nContent-Length: 0\r\n\r\n");
                } else {
                    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nETag: \"v2\"\r\nContent-Length: 10\r\n\r\n0123456789");
                }
            }
        });
        downloads.fetch(Ask { download_id: "dl_416".into(), ..ask(&r416_url, 10) }).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_416" && e.state == "failed") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        downloads.fetch(Ask { download_id: "dl_416".into(), ..ask(&r416_url, 10) }).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_416" && e.state == "failed" && e.files[0].done == 0) {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        downloads.fetch(Ask { download_id: "dl_416".into(), ..ask(&r416_url, 10) }).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_416" && e.state == "ready") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        r416_srv.join().unwrap();

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn record_play_validates_dedups_and_caps_and_artwork_rejects_svg_and_chapters_escape_cr() {
        let pid = std::process::id();
        let root = std::env::temp_dir().join(format!("portico-dl-misc-harden-{pid}"));
        let _ = std::fs::remove_dir_all(&root);
        let downloads = Downloads::open(root.clone());

        // Invalid play_id rejected.
        assert!(downloads.record_play(Play {
            server_id: "srv_1".into(), profile_id: "prf_1".into(), item_id: "itm_1".into(),
            play_id: "../bad".into(), position_ms: 10, played_ms: 10, made_at_ms: 1,
        }, false).is_err());

        // Deduplicates identical play_id.
        let mk_play = |pid_str: &str, pos: u64| Play {
            server_id: "srv_1".into(), profile_id: "prf_1".into(), item_id: "itm_1".into(),
            play_id: pid_str.into(), position_ms: pos, played_ms: 10, made_at_ms: 1,
        };
        downloads.record_play(mk_play("p_dup", 100), false).unwrap();
        downloads.record_play(mk_play("p_dup", 200), false).unwrap();
        assert_eq!(downloads.plays("srv_1", "prf_1").unwrap().len(), 1);
        assert_eq!(downloads.plays("srv_1", "prf_1").unwrap()[0].position_ms, 200);

        // SVG artwork rejected; uppercase IMAGE/PNG accepted.
        downloads.fetch(Ask {
            download_id: "dl_svg".into(),
            artwork: Some(picture_server("image/svg+xml", b"<svg/>".to_vec())),
            ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10)
        }).unwrap();
        downloads.fetch(Ask {
            download_id: "dl_upper".into(),
            artwork: Some(picture_server("IMAGE/PNG; charset=binary", b"\x89PNG\r\n\x1a\n123".to_vec())),
            chapters: vec![
                serde_json::json!({"title": "Intro\r[CHAPTER]\nEvil=1;2#3", "startMs": 0, "endMs": 5000}),
                serde_json::json!({"title": "Bad", "startMs": "not-a-number"}),
            ],
            ..ask("http://127.0.0.1:9/v1/media/g/file/1", 10)
        }).unwrap();
        let started = Instant::now();
        while downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.state == "downloading" || e.state == "queued") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(downloads.artwork(("srv_1", "prf_1", "dl_svg", "itm_1")).is_err(), "SVG artwork must be refused");
        assert!(downloads.artwork(("srv_1", "prf_1", "dl_upper", "itm_1")).is_ok(), "uppercase IMAGE/PNG accepted");

        let ch_path = downloads.chapters_file(("srv_1", "prf_1", "dl_upper", "itm_1")).unwrap().unwrap();
        let ch_text = std::fs::read_to_string(ch_path).unwrap();
        assert!(!ch_text.contains('\r'), "CR must be stripped from FFMETADATA1");
        assert!(ch_text.contains(r"title=Intro [CHAPTER] Evil\=1\;2\#3"));

        // Stream server rejects malformed Range header with 416 and revokes grants on remove().
        let url = picture_server("audio/mpeg", b"0123456789".to_vec());
        let mut audio_ask = ask(&url, 10);
        audio_ask.download_id = "dl_stream".into();
        audio_ask.files[0].container = "mp3".into();
        downloads.fetch(audio_ask).unwrap();
        let started = Instant::now();
        while !downloads.list("srv_1", "prf_1").unwrap().entries.iter().any(|e| e.download_id == "dl_stream" && e.state == "ready") {
            assert!(started.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(25));
        }
        downloads.permission("srv_1", "prf_1", now_ms() + 60_000).unwrap();
        let stream_url = downloads.media_url(("srv_1", "prf_1", "dl_stream", "itm_1"), 0).unwrap();
        let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
        let bad_resp = agent.get(&stream_url).header("Range", "bytes=0-abc").call().unwrap();
        assert_eq!(bad_resp.status().as_u16(), 416);

        downloads.remove(("srv_1", "prf_1", "dl_stream", "itm_1")).unwrap();
        let gone_resp = agent.get(&stream_url).call().unwrap();
        assert_eq!(gone_resp.status().as_u16(), 404, "removed download stream grant is revoked");

        #[cfg(unix)]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;
            let non_utf8 = PathBuf::from(OsStr::from_bytes(b"/tmp/portico-\xff-bad"));
            assert_eq!(downloads.set_folder(non_utf8), Err("folder_unavailable".into()));
        }

        // Shutdown stops cleanly even when idle.
        downloads.shutdown();
        std::fs::remove_dir_all(root).unwrap();
    }
}
