//! Downloads kept inside the app (downloads rule 3): each title's files in a folder of its own
//! under the app's data folder, and one index of what is there. Files are fetched here, by byte
//! range, so a lost connection or a restart carries on where it stopped; the page never handles
//! the bytes. What to fetch, and when to remove, comes from the server (`/v1/downloads/sync`).
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Maximum concurrent download workers active at once.
pub const MAX_CONCURRENT_DOWNLOADS: usize = 2;

/// HTTP timeouts so stalled connections never wedge download workers forever.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SAME_ORIGIN_REDIRECTS: usize = 5;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct File {
    pub name: String,
    pub bytes: u64,
    pub done: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sha256: String,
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
    /// Optional custom root captured when this entry was created so folder changes never orphan it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_root: Option<PathBuf>,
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
    pub rules: Rules,
    pub rules_revision: u64,
    pub folder: String,
}

#[derive(Clone)]
struct ActiveWorker {
    stop: Arc<AtomicBool>,
    deleted: Arc<AtomicBool>,
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl ActiveWorker {
    fn new() -> Self {
        Self {
            stop: Arc::new(AtomicBool::new(false)),
            deleted: Arc::new(AtomicBool::new(false)),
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

pub struct Downloads {
    root: PathBuf,
    index: Mutex<Index>,
    scheduler: Mutex<Scheduler>,
    /// The disk's free room (`disk::free`; a test gives its own).
    free: fn(&Path) -> Option<u64>,
    max_concurrent: usize,
}

fn id(value: &str) -> Result<&str, String> {
    if value.is_empty() || value.len() > 128 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err("invalid_command".into());
    }
    Ok(value)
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
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Performs an HTTP GET following only same-origin redirects (up to `MAX_SAME_ORIGIN_REDIRECTS`).
/// Cross-origin redirects are rejected so grant URLs and tokens never leave the media server.
fn get_same_origin(agent: &ureq::Agent, url: &str, range: Option<&str>) -> Result<ureq::http::Response<ureq::Body>, String> {
    let mut current = tauri::Url::parse(url).map_err(|_| "invalid_command".to_string())?;
    for _ in 0..=MAX_SAME_ORIGIN_REDIRECTS {
        let mut request = agent.get(current.as_str());
        if let Some(range) = range {
            request = request.header("Range", range);
        }
        let response = request.call().map_err(|_| "unreachable".to_string())?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let Some(location) = response.headers().get("location").and_then(|v| v.to_str().ok()) else {
                return Err("refused".into());
            };
            let next = current.join(location).map_err(|_| "refused".to_string())?;
            if !matches!(next.scheme(), "http" | "https") || !same_origin(&current, &next) {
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

/// Sums actual bytes of every regular file in a title's folder.
fn dir_file_bytes(folder: &Path) -> u64 {
    let Ok(read_dir) = std::fs::read_dir(folder) else { return 0 };
    read_dir
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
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
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(Self::K[i]).wrapping_add(w[i]);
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
        let mut chunks = data.chunks_exact(64);
        for chunk in &mut chunks {
            let block: &[u8; 64] = chunk.try_into().expect("64 bytes");
            Self::compress(&mut self.state, block);
        }
        let rem = chunks.remainder();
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
    let mut file = std::fs::File::open(path).map_err(|_| "storage_unavailable".to_string())?;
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

    fn open_with_limit(root: PathBuf, free: fn(&Path) -> Option<u64>, max_concurrent: usize) -> Arc<Downloads> {
        let _ = std::fs::remove_file(root.join("index.json.tmp"));
        let index = std::fs::read(root.join("index.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Index>(&bytes).ok())
            .unwrap_or_default();
        let downloads = Arc::new(Downloads {
            root,
            index: Mutex::new(index),
            scheduler: Mutex::new(Scheduler::default()),
            free,
            max_concurrent: max_concurrent.max(1),
        });
        downloads.reconcile_on_startup();
        downloads
    }

    /// Startup sweep: transitions interrupted fetches to paused, removes orphan partial files
    /// and unindexed directories, and reconciles on-disk file sizes with the index.
    fn reconcile_on_startup(&self) {
        let Ok(mut index) = self.index.lock() else { return };
        let mut changed = false;
        let mut live_folders = HashSet::new();
        let mut roots_to_sweep = vec![self.root.clone()];
        if let Some(custom) = &index.custom_folder {
            if custom != &self.root {
                roots_to_sweep.push(custom.clone());
            }
        }
        for entry in &mut index.entries {
            if entry.state == "downloading" {
                entry.state = "paused".into();
                changed = true;
            }
            let folder = self.folder(entry);
            if let Some(base) = &entry.storage_root {
                if !roots_to_sweep.contains(base) {
                    roots_to_sweep.push(base.clone());
                }
            }
            live_folders.insert(folder.clone());
            // Remove leftover .tmp files inside entry folders (e.g., artwork.tmp).
            if let Ok(read_dir) = std::fs::read_dir(&folder) {
                for item in read_dir.flatten() {
                    if item.path().extension().and_then(|e| e.to_str()) == Some("tmp") {
                        let _ = std::fs::remove_file(item.path());
                    }
                }
            }
            // Reconcile file progress on disk.
            if entry.state == "ready" {
                let intact = entry.files.iter().all(|f| {
                    std::fs::metadata(folder.join(&f.name)).is_ok_and(|m| m.len() == f.bytes)
                });
                if !intact {
                    entry.state = "failed".into();
                    for f in &mut entry.files {
                        let len = std::fs::metadata(folder.join(&f.name)).map(|m| m.len()).unwrap_or(0);
                        f.done = len.min(f.bytes);
                    }
                    changed = true;
                }
            } else {
                for f in &mut entry.files {
                    if let Ok(meta) = std::fs::metadata(folder.join(&f.name)) {
                        let actual = meta.len().min(f.bytes);
                        if actual != f.done {
                            f.done = actual;
                            changed = true;
                        }
                    }
                }
            }
        }
        if changed {
            self.save(&index);
        }
        drop(index);

        // Sweep unindexed title directories under <root>/<server>/<profile>/<title>.
        for base in roots_to_sweep {
            let Ok(servers) = std::fs::read_dir(&base) else { continue };
            for server_entry in servers.flatten() {
                let server_path = server_entry.path();
                if !server_path.is_dir() {
                    continue;
                }
                let Ok(profiles) = std::fs::read_dir(&server_path) else { continue };
                for profile_entry in profiles.flatten() {
                    let profile_path = profile_entry.path();
                    if !profile_path.is_dir() {
                        continue;
                    }
                    let Ok(titles) = std::fs::read_dir(&profile_path) else { continue };
                    for title_entry in titles.flatten() {
                        let title_path = title_entry.path();
                        if !live_folders.contains(&title_path) {
                            if title_path.is_dir() {
                                let _ = std::fs::remove_dir_all(&title_path);
                            } else {
                                let _ = std::fs::remove_file(&title_path);
                            }
                        }
                    }
                    // Clean empty profile directory if nothing remains.
                    if std::fs::read_dir(&profile_path).is_ok_and(|mut it| it.next().is_none()) {
                        let _ = std::fs::remove_dir(&profile_path);
                    }
                }
                if std::fs::read_dir(&server_path).is_ok_and(|mut it| it.next().is_none()) {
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
        let temporary = self.root.join("index.json.tmp");
        if let Ok(bytes) = serde_json::to_vec(index) {
            if std::fs::write(&temporary, bytes).is_ok() {
                let _ = std::fs::rename(&temporary, self.root.join("index.json"));
            }
        }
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
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let folder = self.active_root(&index);
        Ok(Listing {
            entries: index.entries.iter().filter(|e| e.server_id == server && e.profile_id == profile).cloned().collect(),
            playable_until_ms: index.playable_until_ms.get(&scope(server, profile)).copied().unwrap_or(0),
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
        let web = |url: &str| matches!(tauri::Url::parse(url).map(|u| u.scheme().to_owned()).as_deref(), Ok("http" | "https"));
        if ask.files.is_empty()
            || ask.files.iter().any(|f| !web(&f.url) || !valid_sha256(&f.sha256))
            || ask.artwork.as_deref().is_some_and(|url| !web(url))
            || ask.subtitles.iter().any(|sub| !web(&sub.url))
            || ask.subtitles.len() > 64
        {
            return Err("invalid_command".into());
        }
        let files: Vec<File> = ask
            .files
            .iter()
            .enumerate()
            .map(|(n, f)| {
                let container: String = f.container.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
                File {
                    name: format!("{}.{}", n + 1, if container.is_empty() { "bin".into() } else { container }),
                    bytes: f.bytes,
                    done: 0,
                    sha256: f.sha256.to_ascii_lowercase(),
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

        let start_now: Option<ActiveWorker> = {
            let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
            let mut scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            let at = index
                .entries
                .iter()
                .position(|e| (&e.server_id, &e.profile_id, &e.download_id, &e.item_id) == (&key.0, &key.1, &key.2, &key.3));
            let active_root = index.custom_folder.clone();
            match at {
                // The same files again carry on from what is on disk; different ones start over.
                Some(n) if index.entries[n].files.iter().map(|f| (&f.name, f.bytes)).eq(files.iter().map(|f| (&f.name, f.bytes))) => {
                    if index.entries[n].state == "ready" {
                        return Ok(());
                    }
                    // Update sha256 if newly provided.
                    for (existing, incoming) in index.entries[n].files.iter_mut().zip(&files) {
                        if !incoming.sha256.is_empty() {
                            existing.sha256 = incoming.sha256.clone();
                        }
                    }
                }
                Some(n) => {
                    let old = self.folder(&index.entries[n]);
                    let _ = std::fs::remove_dir_all(old);
                    index.entries[n].files = files;
                    index.entries[n].received = false;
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
                    storage_root: active_root,
                }),
            }
            if scheduler.active.contains_key(&label) {
                return Ok(());
            }
            let n = index
                .entries
                .iter()
                .position(|e| (&e.server_id, &e.profile_id, &e.download_id, &e.item_id) == (&key.0, &key.1, &key.2, &key.3))
                .ok_or("download_not_found")?;
            let need: u64 = index.entries[n].files.iter().map(|f| f.bytes.saturating_sub(f.done)).sum();
            let fits = self.has_room(&index, (&key.0, &key.1, &key.2, &key.3), need);
            if !fits {
                index.entries[n].state = "queued".into();
                self.save(&index);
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
            if !worker.stop.load(Ordering::Acquire) {
                if let Some(url) = &job.artwork {
                    downloads.keep_artwork(key, url);
                }
            }
            if !worker.stop.load(Ordering::Acquire) {
                downloads.keep_subtitles(key, &job.subtitles);
            }
            let result = if worker.stop.load(Ordering::Acquire) {
                Ok(false)
            } else {
                downloads.transfer(key, &job.urls, &worker.stop)
            };
            if worker.deleted.load(Ordering::Acquire) {
                if let Some(folder) = folder {
                    let _ = std::fs::remove_dir_all(folder);
                }
            } else {
                let state = match result {
                    Ok(true) => "ready",
                    Ok(false) => "paused",
                    Err(_) => "failed",
                };
                let _ = downloads.change(key, |e| {
                    if e.state == "downloading" {
                        e.state = state.into();
                    }
                });
            }
            if let Ok(mut scheduler) = downloads.scheduler.lock() {
                scheduler.active.remove(&job.label);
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

    /// Fetches what is missing of each file, verifying SHA-256 when provided. Ok(false) when stopped.
    fn transfer(&self, key: (&str, &str, &str, &str), urls: &[String], stop: &AtomicBool) -> Result<bool, String> {
        let entry = self.entry(key)?;
        let folder = self.folder(&entry);
        std::fs::create_dir_all(&folder).map_err(|_| "storage_unavailable")?;
        let agent = download_agent();
        for (n, (file, url)) in entry.files.iter().zip(urls).enumerate() {
            if stop.load(Ordering::Acquire) {
                return Ok(false);
            }
            let path = folder.join(&file.name);
            let mut have = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            if have > file.bytes {
                std::fs::remove_file(&path).map_err(|_| "storage_unavailable")?;
                have = 0;
            }
            if have < file.bytes {
                let range_header = (have > 0).then(|| format!("bytes={have}-"));
                let mut response = get_same_origin(agent, url.as_str(), range_header.as_deref())?;
                let status = response.status().as_u16();
                if have > 0 && status == 200 {
                    have = 0;
                } else if !(status == 200 || status == 206) {
                    return Err("refused".into());
                }
                let mut out = std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .append(have > 0)
                    .truncate(have == 0)
                    .open(&path)
                    .map_err(|_| "storage_unavailable")?;
                let mut body = response.body_mut().as_reader();
                let mut buffer = vec![0u8; 1 << 20];
                let mut since_saved = 0u64;
                loop {
                    if stop.load(Ordering::Acquire) {
                        self.record(key, n, have);
                        return Ok(false);
                    }
                    let read = match body.read(&mut buffer) {
                        Ok(read) => read,
                        Err(_) => {
                            self.record(key, n, have);
                            return Err("unreachable".into());
                        }
                    };
                    if read == 0 {
                        break;
                    }
                    if out.write_all(&buffer[..read]).is_err() {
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
                let actual = sha256_file(&path)?;
                if !actual.eq_ignore_ascii_case(&file.sha256) {
                    let _ = std::fs::remove_file(&path);
                    self.record(key, n, 0);
                    return Err("checksum_mismatch".into());
                }
            }
        }
        Ok(true)
    }

    /// The title's picture, once: an image of at most 4 MB, or none (the list then shows its
    /// plain tile). A picture that can't be fetched never holds up the download.
    fn keep_artwork(&self, key: (&str, &str, &str, &str), url: &str) {
        let Ok(entry) = self.entry(key) else { return };
        let (folder, limit) = (self.folder(&entry), 4u64 << 20);
        if folder.join("artwork").exists() || std::fs::create_dir_all(&folder).is_err() {
            return;
        }
        let Ok(mut response) = get_same_origin(metadata_agent(), url, None) else { return };
        let image = response.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("image/"));
        if response.status().as_u16() != 200 || !image {
            return;
        }
        let mut bytes = Vec::new();
        if response.body_mut().as_reader().take(limit + 1).read_to_end(&mut bytes).is_err() || bytes.is_empty() || bytes.len() as u64 > limit {
            return;
        }
        let temporary = folder.join("artwork.tmp");
        if std::fs::write(&temporary, &bytes).is_ok() && std::fs::rename(&temporary, folder.join("artwork")).is_ok() {
            let _ = self.change(key, |e| e.artwork = true);
        }
    }

    /// The title's subtitle files, each at most 10 MB, named `sub-N.<language>.<format>` so mpv
    /// shows each one's language. One that can't be fetched is left out, never holding up the title.
    fn keep_subtitles(&self, key: (&str, &str, &str, &str), subtitles: &[Subtitle]) {
        let Ok(entry) = self.entry(key) else { return };
        let (folder, limit) = (self.folder(&entry), 10u64 << 20);
        if subtitles.is_empty() || entry.subtitles.len() == subtitles.len() || std::fs::create_dir_all(&folder).is_err() {
            return;
        }
        let word = |text: &str, most: usize| text.chars().filter(|c| c.is_ascii_alphanumeric()).take(most).collect::<String>().to_ascii_lowercase();
        let mut kept = Vec::new();
        for (n, subtitle) in subtitles.iter().enumerate() {
            let (language, format) = (word(&subtitle.language, 8), word(&subtitle.format, 8));
            let name = match (language.is_empty(), format.is_empty()) {
                (_, true) => continue,
                (true, false) => format!("sub-{}.{format}", n + 1),
                (false, false) => format!("sub-{}.{language}.{format}", n + 1),
            };
            let Ok(mut response) = get_same_origin(metadata_agent(), subtitle.url.as_str(), None) else { continue };
            let mut bytes = Vec::new();
            if response.status().as_u16() != 200 || response.body_mut().as_reader().take(limit + 1).read_to_end(&mut bytes).is_err() || bytes.is_empty() || bytes.len() as u64 > limit {
                continue;
            }
            if std::fs::write(folder.join(&name), &bytes).is_ok() {
                kept.push(name);
            }
        }
        let _ = self.change(key, |e| e.subtitles = kept);
    }

    /// The title's kept subtitle files with their languages (from their names), for mpv.
    pub fn subtitles(&self, key: (&str, &str, &str, &str)) -> Result<Vec<(PathBuf, String)>, String> {
        let entry = self.entry(key)?;
        Ok(entry
            .subtitles
            .iter()
            .map(|name| {
                let parts: Vec<&str> = name.split('.').collect();
                (self.folder(&entry).join(name), if parts.len() == 3 { parts[1].to_owned() } else { String::new() })
            })
            .collect())
    }

    /// The title's kept picture.
    pub fn artwork(&self, key: (&str, &str, &str, &str)) -> Result<Vec<u8>, String> {
        let entry = self.entry(key)?;
        std::fs::read(self.folder(&entry).join("artwork")).map_err(|_| "artwork_unavailable".into())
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

    /// Reads one finished file's bytes for in-webview playback (offline audio/books).
    pub fn read_file(&self, key: (&str, &str, &str, &str), file_index: usize) -> Result<Vec<u8>, String> {
        let files = self.files(key)?;
        let path = files.get(file_index).ok_or("download_not_found")?;
        std::fs::read(path).map_err(|_| "storage_unavailable".into())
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

    pub fn pause(self: &Arc<Self>, key: (&str, &str, &str, &str)) -> Result<(), String> {
        let label = key_label(key);
        {
            let mut scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            scheduler.pending.retain(|j| j.label != label);
            if let Some(worker) = scheduler.active.get(&label) {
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
        let worker = {
            let mut scheduler = self.scheduler.lock().map_err(|_| "downloads_unavailable")?;
            scheduler.pending.retain(|j| j.label != label);
            if let Some(worker) = scheduler.active.get(&label) {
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
    /// one played to the end).
    pub fn record_play(&self, play: Play, ended: bool) -> Result<(), String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        for e in index.entries.iter_mut().filter(|e| (&e.server_id, &e.profile_id, &e.item_id) == (&play.server_id, &play.profile_id, &play.item_id)) {
            e.position_ms = if ended { 0 } else { play.position_ms };
        }
        index.plays.push(play);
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

    /// Sets a user-picked downloads folder (validated writable on disk). Existing entries retain
    /// their recorded folder so switching locations never breaks already-downloaded titles.
    pub fn set_folder(&self, folder: PathBuf) -> Result<String, String> {
        if !folder.is_absolute() || !folder.is_dir() {
            return Err("folder_unavailable".into());
        }
        let probe = folder.join(format!(".portico-write-test-{}", std::process::id()));
        std::fs::write(&probe, b"ok").map_err(|_| "folder_unavailable".to_string())?;
        let _ = std::fs::remove_file(&probe);
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        index.custom_folder = Some(folder.clone());
        self.save(&index);
        Ok(folder.to_string_lossy().into_owned())
    }

    /// Updates download rules with compare-and-swap on `expected_revision`.
    pub fn set_rules(self: &Arc<Self>, expected_revision: u64, rules: Rules) -> Result<u64, String> {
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
        self.pump_queue();
        Ok(next)
    }

    pub fn permission(&self, server: &str, profile: &str, until_ms: u64) -> Result<(), String> {
        let mut index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        index.playable_until_ms.insert(scope(id(server)?, id(profile)?), until_ms);
        self.save(&index);
        Ok(())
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
        let mut workers = Vec::new();
        {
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
        let index = self.index.lock().map_err(|_| "downloads_unavailable")?;
        let entry = index
            .entries
            .iter()
            .find(|e| (e.server_id.as_str(), e.profile_id.as_str(), e.download_id.as_str(), e.item_id.as_str()) == key)
            .ok_or("download_not_found")?;
        if entry.state != "ready" {
            return Err("download_not_ready".into());
        }
        let until = index.playable_until_ms.get(&scope(&entry.server_id, &entry.profile_id)).copied().unwrap_or(0);
        if until < now_ms() {
            return Err("needs_check_in".into());
        }
        Ok(entry.files.iter().map(|f| self.folder(entry).join(&f.name)).collect())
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
        let mk = |name: &str| vec![File { name: name.into(), bytes: 10, done: 10, sha256: String::new() }];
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
}
