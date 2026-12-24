//! mpv in its own window, for presentations the server plans for mpv (only where using mpv
//! avoids transcoding or subtitle burn-in). mpv draws HDR and passes surround
//! through itself, which a picture inside the page cannot. The app starts mpv when first needed,
//! idle, and drives it over mpv's JSON IPC, one request at a time.
use serde::Serialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

#[cfg(unix)]
type Pipe = std::os::unix::net::UnixStream;
#[cfg(windows)]
mod win_pipe {
    use std::io::{self, Read, Write};
    use std::os::windows::io::AsRawHandle;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    const PIPE_NOWAIT: u32 = 0x0000_0001;
    const ERROR_BROKEN_PIPE: i32 = 109;
    const ERROR_PIPE_BUSY: i32 = 231;
    const ERROR_NO_DATA: i32 = 232;

    unsafe extern "system" {
        fn PeekNamedPipe(
            h_named_pipe: *mut core::ffi::c_void,
            lp_buffer: *mut core::ffi::c_void,
            n_buffer_size: u32,
            lp_bytes_read: *mut u32,
            lp_total_bytes_avail: *mut u32,
            lp_bytes_left_this_message: *mut u32,
        ) -> i32;
        fn SetNamedPipeHandleState(
            h_named_pipe: *mut core::ffi::c_void,
            lp_mode: *const u32,
            lp_max_collection_count: *const u32,
            lp_collect_data_timeout: *const u32,
        ) -> i32;
    }

    pub struct WindowsPipe {
        file: std::fs::File,
        timeout_ms: AtomicU64,
    }

    impl WindowsPipe {
        pub fn new(file: std::fs::File, timeout: Duration) -> io::Result<Self> {
            let mode = PIPE_NOWAIT;
            // Best-effort non-blocking mode so writes cannot block forever if mpv hangs.
            unsafe {
                let _ = SetNamedPipeHandleState(file.as_raw_handle(), &mode, core::ptr::null(), core::ptr::null());
            }
            Ok(Self {
                file,
                timeout_ms: AtomicU64::new(timeout.as_millis().min(u64::MAX as u128) as u64),
            })
        }

        pub fn set_timeout(&self, timeout: Duration) {
            self.timeout_ms.store(timeout.as_millis().min(u64::MAX as u128) as u64, Ordering::Relaxed);
        }

        pub fn try_clone(&self) -> io::Result<Self> {
            Ok(Self {
                file: self.file.try_clone()?,
                timeout_ms: AtomicU64::new(self.timeout_ms.load(Ordering::Relaxed)),
            })
        }

        fn deadline(&self) -> Instant {
            Instant::now() + Duration::from_millis(self.timeout_ms.load(Ordering::Relaxed).max(1))
        }
    }

    impl Read for WindowsPipe {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let deadline = self.deadline();
            loop {
                let mut avail: u32 = 0;
                let ok = unsafe {
                    PeekNamedPipe(
                        self.file.as_raw_handle(),
                        core::ptr::null_mut(),
                        0,
                        core::ptr::null_mut(),
                        &mut avail,
                        core::ptr::null_mut(),
                    )
                };
                if ok == 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() == Some(ERROR_BROKEN_PIPE) {
                        return Ok(0);
                    }
                    return Err(err);
                }
                if avail > 0 {
                    let limit = buf.len().min(avail as usize);
                    return self.file.read(&mut buf[..limit]);
                }
                if Instant::now() >= deadline {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "mpv pipe read timed out"));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    impl Write for WindowsPipe {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let deadline = self.deadline();
            loop {
                match self.file.write(buf) {
                    Ok(n) => return Ok(n),
                    Err(err)
                        if err.kind() == io::ErrorKind::WouldBlock
                            || matches!(err.raw_os_error(), Some(ERROR_PIPE_BUSY | ERROR_NO_DATA)) =>
                    {
                        if Instant::now() >= deadline {
                            return Err(io::Error::new(io::ErrorKind::TimedOut, "mpv pipe write timed out"));
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(err) => return Err(err),
                }
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            self.file.flush()
        }
    }
}
#[cfg(windows)]
type Pipe = win_pipe::WindowsPipe;

/// Bound every IPC call so a hung mpv process can never deadlock the mutex.
const IPC_TIMEOUT: Duration = Duration::from_secs(3);
/// Grace period for `quit` before forcing termination.
const QUIT_TIMEOUT: Duration = Duration::from_millis(1500);

struct Running {
    child: Child,
    writer: Pipe,
    reader: BufReader<Pipe>,
    next: u64,
    folder: Option<std::path::PathBuf>,
    open: Open,
}

/// What mpv has been asked to open and what its events have said about it since. `loadfile` only
/// queues a file, so its success says nothing about whether the file could be opened: that comes
/// later, as `start-file` and `end-file` events carrying the playlist entry they belong to.
#[derive(Default)]
struct Open {
    /// The playlist entries of the current opening, in order (empty where mpv gives no ids).
    entries: Vec<i64>,
    /// Where each part of a title in several files starts within the title, in milliseconds.
    offsets: Vec<f64>,
    started: Option<i64>,
    /// Longest duration mpv has reported for the current entry, in milliseconds: some demuxers
    /// shrink `duration` down to the truncated end when an HTTP stream drops mid-playback.
    known_duration_ms: f64,
    /// Why the entry mpv last gave up on could not be played.
    failed: Option<(Option<i64>, String)>,
}

impl Open {
    fn owns(&self, entry: Option<i64>) -> bool {
        self.entries.is_empty() || entry.is_none_or(|id| self.entries.contains(&id))
    }

    fn note(&mut self, message: &Value) {
        let entry = message.get("playlist_entry_id").and_then(Value::as_i64);
        match message.get("event").and_then(Value::as_str) {
            Some("start-file") => {
                self.started = entry;
                self.known_duration_ms = 0.0;
                self.failed = None;
            }
            Some("end-file") if message.get("reason").and_then(Value::as_str) == Some("error") => {
                let why = message.get("file_error").and_then(Value::as_str).unwrap_or("unknown error");
                self.failed = Some((entry, why.to_owned()));
            }
            _ => {}
        }
    }

    /// The previous file is still on its way out: mpv's properties describe that one, not ours.
    fn waiting(&self) -> bool {
        !self.entries.is_empty() && self.failure().is_none() && !self.started.is_some_and(|id| self.entries.contains(&id))
    }

    fn failure(&self) -> Option<&str> {
        self.failed.as_ref().filter(|(entry, _)| self.owns(*entry)).map(|(_, why)| why.as_str())
    }
}

/// How far short of its stated duration a file may stop and still have played out. Containers
/// overstate their length by a little, so a small shortfall is the end of the title and not a
/// connection that was cut.
fn played_out(position_ms: f64, duration_ms: f64) -> bool {
    duration_ms <= 0.0 || position_ms >= duration_ms - (duration_ms * 0.02).max(3000.0)
}

impl Drop for Running {
    fn drop(&mut self) {
        // Never leak an orphan mpv child if an IPC error drops `Running`.
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if let Some(folder) = &self.folder {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// The one mpv this app drives, started on first use, and how many files it has been told to
/// open: whoever follows one play stops once anything else is opened or the app quits.
pub struct Mpv {
    running: Mutex<Option<Running>>,
    opening: AtomicU64,
    wake: (Mutex<u64>, Condvar),
    final_reading: Mutex<Option<(u64, f64, bool)>>,
    /// mpv stopped by failing rather than by being closed, and nobody has been told yet.
    fell: AtomicBool,
    /// Current audio passthrough & exclusive output settings applied on launch and live updates.
    audio: Mutex<AudioOptions>,
}

impl Default for Mpv {
    fn default() -> Self {
        Self {
            running: Mutex::new(None),
            opening: AtomicU64::new(0),
            wake: (Mutex::new(0), Condvar::new()),
            final_reading: Mutex::new(None),
            fell: AtomicBool::new(false),
            audio: Mutex::new(audio_options()),
        }
    }
}

/// Whether mpv ended by failing. Its window closing ends it cleanly.
fn fell_over(child: &mut Child) -> bool {
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return !status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => return false,
        }
    }
}

/// What the player screen needs to follow mpv.
#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    /// `idle` (nothing loaded or the window was closed), `loading`, `playing`, `paused`,
    /// `buffering`, `ended` or `error` (see `error`).
    pub state: &'static str,
    /// The player failure this is, in the codes the page's own player uses.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
    /// mpv's own words for it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub rate: f64,
    pub volume: f64,
    pub muted: bool,
    pub fullscreen: bool,
    /// The person closed mpv's window (`idle`), rather than mpv having nothing to show.
    pub closed: bool,
    /// Which opening this describes (`load_with_options` answers its own): once something else was
    /// opened, the reading is about that and not about what the caller had open.
    pub opening: u64,
}

/// Only the server's own http(s) media addresses go to mpv: never a file, a playlist protocol,
/// control characters, or an option.
pub fn media_url(url: &str) -> Result<&str, String> {
    if url.chars().any(|c| c.is_control()) {
        return Err("invalid_source".into());
    }
    let parsed = tauri::Url::parse(url).map_err(|_| "invalid_source")?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("invalid_source".into());
    }
    Ok(url)
}

/// One picture or sound track of a repackaged stream in fragmented MP4: its header file, then its
/// parts and how many seconds each lasts.
#[derive(serde::Deserialize, Debug, Clone)]
pub struct FragmentedTrack {
    init: String,
    segments: Vec<(String, f64)>,
}

/// The parts of a stream as one title for mpv's own part loader (`edl://`), each address checked
/// like any other and quoted by its length, so nothing in it can be read as an instruction.
/// FFmpeg 6.1's HLS reader loses the picture after a seek in fragmented MP4; this loader does not.
fn parts_url(tracks: &[FragmentedTrack]) -> Result<String, String> {
    let quoted = |url: &str| media_url(url).map(|url| format!("%{}%{url}", url.len()));
    let mut edl = String::from("edl://");
    for (place, track) in tracks.iter().enumerate() {
        if track.segments.is_empty() {
            return Err("invalid_source".into());
        }
        if place > 0 {
            edl.push_str(";!new_stream;");
        }
        edl.push_str(&format!("!mp4_dash,init={}", quoted(&track.init)?));
        for (url, seconds) in &track.segments {
            if !seconds.is_finite() || *seconds <= 0.0 {
                return Err("invalid_source".into());
            }
            edl.push_str(&format!(";{},length={seconds:.6}", quoted(url)?));
        }
    }
    Ok(edl)
}

/// Sanitizes an optional item title for `force-media-title` and window title, defaulting to "Portico".
fn clean_title(title: Option<&str>) -> String {
    let cleaned: String = title
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(200)
        .collect();
    if cleaned.is_empty() {
        "Portico".to_owned()
    } else {
        cleaned
    }
}

/// mpv as the installer ships it: `mpv/` beside the executable (Windows, Linux), or in the app's
/// Resources (macOS); else the one on the PATH.
fn binary() -> std::path::PathBuf {
    let name = if cfg!(windows) { "mpv.exe" } else { "mpv" };
    let dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(std::path::Path::to_path_buf));
    let shipped = dir.map(|dir| if cfg!(target_os = "macos") { dir.join("../Resources/mpv") } else { dir.join("mpv") }.join(name));
    shipped.filter(|path| path.exists()).unwrap_or_else(|| name.into())
}

/// The command that starts mpv. The macOS app ships MoltenVK, the only Vulkan driver a Mac has,
/// beside its mpv; the Vulkan loader never looks there by itself, so it is told where the
/// driver's manifest is, or mpv has nothing to draw with. On Windows, `CREATE_NO_WINDOW` prevents
/// a console window from flashing behind the app or mpv's own video window.
fn command(binary: &std::path::Path) -> Command {
    let mut command = Command::new(binary);
    let manifest = binary.parent().filter(|_| binary.is_absolute()).map(|dir| dir.join("lib").join("MoltenVK_icd.json"));
    if let Some(manifest) = manifest.filter(|path| path.is_file()) {
        // VK_ICD_FILENAMES is the same setting under the name older loaders read.
        command.env("VK_DRIVER_FILES", &manifest).env("VK_ICD_FILENAMES", &manifest);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

/// Whether mpv runs here. The capability document names mpv only when it does, so a computer
/// without mpv is never sent a file only mpv could play.
pub fn available() -> bool {
    static FOUND: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *FOUND.get_or_init(|| {
        let mut cmd = command(&binary());
        cmd.arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.status().is_ok_and(|status| status.success())
    })
}

/// 96 random bits from the standard library's randomly keyed hasher.
fn random_name() -> String {
    use std::hash::{BuildHasher, Hasher};
    let part = || std::collections::hash_map::RandomState::new().build_hasher().finish();
    format!("{:016x}{:08x}", part(), part() as u32)
}

/// Where mpv listens: a socket in a folder only this account can open (the session's runtime
/// folder where there is one), or on Windows a pipe. Its name is random, so another account can't
/// claim it first, and mpv answers a client only what that client asks for.
fn ipc_address() -> Result<(String, Option<std::path::PathBuf>), String> {
    if cfg!(windows) {
        return Ok((format!(r"\\.\pipe\portico-mpv-{}", random_name()), None));
    }
    let name = format!("portico-{}", random_name());
    let candidate_base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(std::path::PathBuf::from)
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(std::env::temp_dir);
    // Keep Unix socket path below macOS's 104-byte sun_path limit.
    let base = if candidate_base.join(&name).join("mpv.sock").as_os_str().len() < 100 {
        candidate_base
    } else {
        std::path::PathBuf::from("/tmp")
    };
    let folder = base.join(&name);
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&folder).map_err(|_| "mpv_unavailable")?;
    let sock = folder.join("mpv.sock");
    let sock_str = sock.to_str().ok_or("mpv_unavailable")?.to_owned();
    Ok((sock_str, Some(folder)))
}

fn connect(address: &str) -> std::io::Result<(Pipe, Pipe)> {
    #[cfg(unix)]
    let pipe = {
        let stream = Pipe::connect(address)?;
        stream.set_read_timeout(Some(IPC_TIMEOUT))?;
        stream.set_write_timeout(Some(IPC_TIMEOUT))?;
        stream
    };
    #[cfg(windows)]
    let pipe = win_pipe::WindowsPipe::new(
        std::fs::OpenOptions::new().read(true).write(true).open(address)?,
        IPC_TIMEOUT,
    )?;
    Ok((pipe.try_clone()?, pipe))
}

#[cfg(unix)]
fn set_pipe_timeouts(running: &Running, timeout: Duration) {
    let _ = running.writer.set_write_timeout(Some(timeout));
    let _ = running.reader.get_ref().set_read_timeout(Some(timeout));
}

#[cfg(windows)]
fn set_pipe_timeouts(running: &Running, timeout: Duration) {
    running.writer.set_timeout(timeout);
    running.reader.get_ref().set_timeout(timeout);
}

/// Finds an already-loaded external subtitle track matching `path_or_url` so toggling sidecars
/// never creates duplicate entries in mpv's track list.
fn existing_external_subtitle(list: &Value, path_or_url: &str) -> Option<i64> {
    list.as_array()?.iter().find_map(|t| {
        if t["type"] == "sub" && t["external"] == true && t["external-filename"].as_str() == Some(path_or_url) {
            t.get("id").and_then(Value::as_i64)
        } else {
            None
        }
    })
}

/// Batch all state property reads into a single pipelined IPC write/drain instead of serial RTTs.
/// Propagates IPC errors so callers can reap a hung or closed mpv child rather than reporting `loading`.
fn read_state(running: &mut Running) -> Result<Reading, String> {
    const PROPS: [&str; 11] = [
        "idle-active",
        "time-pos",
        "eof-reached",
        "paused-for-cache",
        "pause",
        "duration",
        "speed",
        "volume",
        "mute",
        "playlist-pos",
        "fullscreen",
    ];
    let commands: Vec<Value> = PROPS.iter().map(|name| json!(["get_property", name])).collect();
    let values = Mpv::request_batch(running, &commands, IPC_TIMEOUT)?;
    let flag = |idx: usize| values.get(idx).and_then(|v| v.as_ref()).and_then(Value::as_bool).unwrap_or(false);
    let number = |idx: usize| values.get(idx).and_then(|v| v.as_ref()).and_then(Value::as_f64);
    let position = number(1);
    let position_ms = position.unwrap_or(0.0) * 1000.0;
    let duration_ms = number(5).unwrap_or(0.0) * 1000.0;
    if !running.open.waiting() && duration_ms > 0.0 {
        running.open.known_duration_ms = running.open.known_duration_ms.max(duration_ms);
    }
    let effective_duration_ms = running.open.known_duration_ms.max(duration_ms);
    // A title in several files is one timeline to the person watching: each part starts where the
    // one before it ended.
    let part = number(9).filter(|place| *place >= 0.0).map_or(0, |place| place as usize);
    let offset_ms = running.open.offsets.get(part).copied().unwrap_or(0.0);
    let failure = running.open.failure().map(str::to_owned);
    let (state, error, detail) = if running.open.waiting() {
        ("loading", None, None)
    } else if flag(0) {
        match failure {
            // Nothing in the file could be played: another route may still carry it.
            Some(why) if why.contains("unrecognized") || why.contains("no audio or video") => ("error", Some("source_not_supported"), Some(why)),
            Some(why) => ("error", Some("engine_error"), Some(why)),
            None => ("idle", None, None),
        }
    } else if flag(2) {
        // mpv holds the last frame it has (`--keep-open`) and says "end of file" both when the
        // title is over and when the connection was cut, so the position decides which it was.
        if position.is_none() || played_out(position_ms, effective_duration_ms) {
            ("ended", None, None)
        } else {
            ("error", Some("network_error"), Some("the stream stopped before its end".to_owned()))
        }
    } else if position.is_none() {
        ("loading", None, None)
    } else if flag(3) {
        ("buffering", None, None)
    } else if flag(4) {
        ("paused", None, None)
    } else {
        ("playing", None, None)
    };
    Ok(Reading {
        state,
        error,
        detail,
        position_ms: offset_ms + position_ms,
        duration_ms: offset_ms + duration_ms,
        rate: number(6).unwrap_or(1.0),
        volume: number(7).unwrap_or(100.0),
        muted: flag(8),
        fullscreen: flag(10),
        closed: false,
        opening: 0,
    })
}

/// Optional desktop mpv audio output configuration read from `PORTICO_MPV_AUDIO_SPDIF`
/// and `PORTICO_MPV_AUDIO_EXCLUSIVE`, surfaced to the web layer so capability negotiation
/// and `MpvPlayer` stay aligned with mpv's launch flags.
#[derive(Serialize, Debug, Clone, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioOptions {
    pub passthrough: bool,
    pub passthrough_codecs: Vec<String>,
    pub audio_exclusive: bool,
}

fn parse_env_truthy(raw: Option<&str>) -> bool {
    raw.is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

fn audio_options_from(spdif: Option<&str>, exclusive: Option<&str>) -> (Option<String>, AudioOptions) {
    let spdif_clean = spdif.and_then(sanitize_spdif_codecs);
    let passthrough_codecs: Vec<String> = spdif_clean
        .as_deref()
        .map(|s| s.split(',').map(str::to_owned).collect())
        .unwrap_or_default();
    let options = AudioOptions {
        passthrough: !passthrough_codecs.is_empty(),
        passthrough_codecs,
        audio_exclusive: parse_env_truthy(exclusive),
    };
    (spdif_clean, options)
}

pub fn audio_options() -> AudioOptions {
    let spdif = std::env::var("PORTICO_MPV_AUDIO_SPDIF").ok();
    let exclusive = std::env::var("PORTICO_MPV_AUDIO_EXCLUSIVE").ok();
    audio_options_from(spdif.as_deref(), exclusive.as_deref()).1
}

/// Explicit allowlist of HDMI/S/PDIF bitstream passthrough codecs accepted for `audio-spdif`.
pub const ALLOWED_PASSTHROUGH_CODECS: &[&str] = &["ac3", "eac3", "dts", "dts-hd", "truehd"];

/// Sanitizes and deduplicates an optional bitstream codec list against the explicit allowlist so
/// arbitrary strings can never be injected into mpv arguments or properties.
pub fn sanitize_passthrough_codecs<S: AsRef<str>>(raw: &[S]) -> Vec<String> {
    let mut out = Vec::new();
    for entry in raw {
        let token = entry.as_ref().trim().to_ascii_lowercase();
        if ALLOWED_PASSTHROUGH_CODECS.contains(&token.as_str()) && !out.contains(&token) {
            out.push(token);
        }
    }
    out
}

/// Validates an optional S/PDIF/HDMI bitstream passthrough codec list.
pub fn sanitize_spdif_codecs(raw: &str) -> Option<String> {
    let tokens: Vec<&str> = raw.split(',').collect();
    let codecs = sanitize_passthrough_codecs(&tokens);
    if codecs.is_empty() { None } else { Some(codecs.join(",")) }
}

/// Computes the sanitized `audio-spdif` value for `options` (empty when passthrough is disabled).
pub fn audio_spdif_value(options: &AudioOptions) -> String {
    if !options.passthrough {
        return String::new();
    }
    sanitize_passthrough_codecs(&options.passthrough_codecs).join(",")
}

/// Builds the mpv JSON IPC `set_property` payloads for live passthrough and exclusive audio updates.
pub fn audio_property_commands(options: &AudioOptions) -> [Value; 2] {
    let spdif = audio_spdif_value(options);
    let exclusive = if options.audio_exclusive { "yes" } else { "no" };
    [
        json!(["set_property", "audio-spdif", spdif]),
        json!(["set_property", "audio-exclusive", exclusive]),
    ]
}

impl Mpv {
    fn notify_followers(&self) {
        if let Ok(mut seq) = self.wake.0.lock() {
            *seq = seq.wrapping_add(1);
            self.wake.1.notify_all();
        }
    }

    fn current_audio_options(&self) -> AudioOptions {
        self.audio
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    /// Updates mpv's desired HDMI passthrough and exclusive audio configuration and pushes live
    /// property updates immediately to any running mpv process.
    pub fn set_audio_options(&self, options: AudioOptions) -> Result<(), String> {
        let codecs = sanitize_passthrough_codecs(&options.passthrough_codecs);
        let normalized = AudioOptions {
            passthrough: options.passthrough && !codecs.is_empty(),
            passthrough_codecs: if options.passthrough { codecs } else { Vec::new() },
            audio_exclusive: options.audio_exclusive,
        };
        if let Ok(mut guard) = self.audio.lock() {
            *guard = normalized.clone();
        }
        let commands = audio_property_commands(&normalized);
        match self.with(false, &[], |running| {
            for cmd in commands {
                Self::request(running, cmd)?;
            }
            Ok(())
        }) {
            Err(error) if error == "mpv_closed" => Ok(()),
            other => other,
        }
    }

    #[cfg(test)]
    fn start_args(address: &str, extra: &[&str]) -> Vec<String> {
        Self::start_args_with_audio(address, &audio_options(), extra)
    }

    fn start_args_with_audio(address: &str, audio: &AudioOptions, extra: &[&str]) -> Vec<String> {
        let mut args: Vec<String> = [
            "--idle=yes",
            "--force-window=no",
            "--keep-open=yes",
            "--no-config",
            "--no-terminal",
            "--ytdl=no",
            "--title=Portico",
            "--vo=gpu-next,gpu",
            "--hwdec=auto-safe",
            "--target-colorspace-hint=yes",
            // Default media controls title until a specific title is loaded.
            "--force-media-title=Portico",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        let spdif = audio_spdif_value(audio);
        if !spdif.is_empty() {
            args.push(format!("--audio-spdif={spdif}"));
        }
        if audio.audio_exclusive {
            args.push("--audio-exclusive=yes".to_owned());
        }
        args.extend(extra.iter().map(|s| (*s).to_owned()));
        args.push(format!("--input-ipc-server={address}"));
        args
    }

    /// On Linux, `PR_SET_PDEATHSIG` triggers when the *calling OS thread* exits — NOT when the
    /// process exits. Spawning mpv from a transient tokio `spawn_blocking` thread would kill mpv
    /// ~10s later when tokio reaps the idle worker thread. Routing spawns through one permanent
    /// process-lifetime thread keeps mpv alive for normal playback while still terminating it
    /// immediately if Portico crashes.
    #[cfg(target_os = "linux")]
    fn spawn_child(cmd: Command) -> std::io::Result<Child> {
        use std::os::unix::process::CommandExt;
        use std::sync::{OnceLock, mpsc};
        type Job = (Command, mpsc::SyncSender<std::io::Result<Child>>);
        static SPAWNER: OnceLock<mpsc::Sender<Job>> = OnceLock::new();
        let tx = SPAWNER.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<Job>();
            let _ = std::thread::Builder::new()
                .name("portico-mpv-spawner".into())
                .spawn(move || {
                    let parent_pid = unsafe { libc::getpid() };
                    while let Ok((mut cmd, reply)) = rx.recv() {
                        // SAFETY: only async-signal-safe syscalls (`prctl`, `getppid`, `raise`) run in `pre_exec`.
                        unsafe {
                            cmd.pre_exec(move || {
                                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                                    return Err(std::io::Error::last_os_error());
                                }
                                if libc::getppid() != parent_pid {
                                    libc::raise(libc::SIGTERM);
                                }
                                Ok(())
                            });
                        }
                        let _ = reply.send(cmd.spawn());
                    }
                });
            tx
        });
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        tx.send((cmd, reply_tx))
            .map_err(|_| std::io::Error::other("spawner_unavailable"))?;
        reply_rx
            .recv()
            .map_err(|_| std::io::Error::other("spawner_unavailable"))?
    }

    #[cfg(not(target_os = "linux"))]
    fn spawn_child(mut cmd: Command) -> std::io::Result<Child> {
        cmd.spawn()
    }

    fn start(audio: &AudioOptions, extra: &[&str]) -> Result<Running, String> {
        let (address, folder) = ipc_address()?;
        let mut cmd = command(&binary());
        cmd.args(Self::start_args_with_audio(&address, audio, extra))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let mut child = Self::spawn_child(cmd).map_err(|_| {
            if let Some(folder) = &folder {
                let _ = std::fs::remove_dir_all(folder);
            }
            "mpv_unavailable"
        })?;
        let started = Instant::now();
        loop {
            if let Ok((writer, reader)) = connect(&address) {
                return Ok(Running { child, writer, reader: BufReader::new(reader), next: 0, folder, open: Open::default() });
            }
            if started.elapsed() > Duration::from_secs(10) || child.try_wait().ok().flatten().is_some() {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(folder) = &folder {
                    let _ = std::fs::remove_dir_all(folder);
                }
                return Err("mpv_unavailable".into());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// One command and its answer with bounded timeout. Events mpv sends meanwhile are noted in `open`.
    fn request(running: &mut Running, command: Value) -> Result<Value, String> {
        Self::request_with_timeout(running, command, IPC_TIMEOUT)
    }

    fn request_batch(running: &mut Running, commands: &[Value], timeout: Duration) -> Result<Vec<Option<Value>>, String> {
        if commands.is_empty() {
            return Ok(Vec::new());
        }
        set_pipe_timeouts(running, timeout);
        let base_id = running.next + 1;
        let mut payload = String::new();
        for cmd in commands {
            running.next += 1;
            payload.push_str(&json!({"command": cmd, "request_id": running.next}).to_string());
            payload.push('\n');
        }
        running.writer.write_all(payload.as_bytes()).map_err(|_| "mpv_closed")?;
        let deadline = Instant::now() + timeout;
        let mut answers: Vec<Option<Value>> = vec![None; commands.len()];
        let mut seen = vec![false; commands.len()];
        let mut remaining = commands.len();
        let mut line = String::new();
        while remaining > 0 {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return Err("mpv_closed".into());
            };
            set_pipe_timeouts(running, left.max(Duration::from_millis(1)));
            line.clear();
            match running.reader.read_line(&mut line) {
                Ok(0) => return Err("mpv_closed".into()),
                Ok(_) => {}
                Err(_) => return Err("mpv_closed".into()),
            }
            let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
            let Some(req_id) = value.get("request_id").and_then(Value::as_u64) else {
                running.open.note(&value);
                continue;
            };
            if req_id < base_id || req_id >= base_id + commands.len() as u64 {
                continue;
            }
            let idx = (req_id - base_id) as usize;
            if !seen[idx] {
                seen[idx] = true;
                remaining -= 1;
                if value.get("error").and_then(Value::as_str) == Some("success") {
                    answers[idx] = Some(value.get("data").cloned().unwrap_or(Value::Null));
                }
            }
        }
        Ok(answers)
    }

    fn request_with_timeout(running: &mut Running, command: Value, timeout: Duration) -> Result<Value, String> {
        set_pipe_timeouts(running, timeout);
        running.next += 1;
        let id = running.next;
        let line = json!({"command": command, "request_id": id}).to_string() + "\n";
        running.writer.write_all(line.as_bytes()).map_err(|_| "mpv_closed")?;
        let deadline = Instant::now() + timeout;
        let mut answer = String::new();
        loop {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return Err("mpv_closed".into());
            };
            set_pipe_timeouts(running, left.max(Duration::from_millis(1)));
            answer.clear();
            match running.reader.read_line(&mut answer) {
                Ok(0) => return Err("mpv_closed".into()),
                Ok(_) => {}
                Err(_) => return Err("mpv_closed".into()),
            }
            let Ok(value) = serde_json::from_str::<Value>(&answer) else { continue };
            if value.get("request_id").and_then(Value::as_u64) != Some(id) {
                running.open.note(&value);
                continue;
            }
            return match value.get("error").and_then(Value::as_str) {
                Some("success") => Ok(value.get("data").cloned().unwrap_or(Value::Null)),
                _ => Err("mpv_refused".into()),
            };
        }
    }

    fn with<T>(&self, start: bool, extra: &[&str], run: impl FnOnce(&mut Running) -> Result<T, String>) -> Result<T, String> {
        let mut held = self.running.lock().map_err(|_| "mpv_unavailable")?;
        // The person may have closed mpv's window, which ends mpv: start a new one when asked to play.
        if let Some(status) = held.as_mut().and_then(|running| running.child.try_wait().ok().flatten()) {
            self.fell.store(!status.success(), Ordering::SeqCst);
            *held = None;
        }
        let running = match held.as_mut() {
            Some(running) => running,
            None => {
                if !start {
                    return Err("mpv_closed".into());
                }
                let audio = self.current_audio_options();
                held.insert(Self::start(&audio, extra)?)
            }
        };
        let result = run(running);
        if result.as_ref().err().is_some_and(|error| error == "mpv_closed") {
            if held.as_mut().is_some_and(|running| fell_over(&mut running.child)) {
                self.fell.store(true, Ordering::SeqCst);
            }
            *held = None;
        }
        result
    }

    fn apply_title(running: &mut Running, title: Option<&str>) {
        let media_title = clean_title(title);
        let window_title = if media_title == "Portico" {
            "Portico".to_owned()
        } else {
            format!("{media_title} — Portico")
        };
        let _ = Self::request(running, json!(["set_property", "force-media-title", media_title]));
        let _ = Self::request(running, json!(["set_property", "title", window_title]));
    }

    /// Queues one file with options that belong to it alone. mpv's own `start` and `chapters-file`
    /// settings would carry over to every later file. The arguments are named because their order
    /// changed between mpv releases.
    fn open_file(running: &mut Running, url: &str, flags: &str, start_ms: f64, chapters: &str) -> Result<(), String> {
        let start = format!("{:.3}", if start_ms.is_finite() { start_ms.max(0.0) / 1000.0 } else { 0.0 });
        let answer = Self::request(
            running,
            json!({"name": "loadfile", "url": url, "flags": flags, "options": {"start": start, "chapters-file": chapters}}),
        )?;
        running.open.entries.extend(answer.get("playlist_entry_id").and_then(Value::as_i64));
        Ok(())
    }

    /// Opens the presentation at `start_ms`, playing or paused, with optional title and fullscreen state.
    #[cfg(test)]
    pub fn load(&self, url: &str, start_ms: f64, autoplay: bool, extra: &[&str]) -> Result<(), String> {
        self.load_with_options(url, &[], start_ms, autoplay, None, None, extra).map(|_| ())
    }

    /// `tracks` are the stream's parts when it is fragmented MP4 ([`parts_url`]); empty otherwise.
    #[allow(clippy::too_many_arguments)]
    pub fn load_with_options(
        &self,
        url: &str,
        tracks: &[FragmentedTrack],
        start_ms: f64,
        autoplay: bool,
        title: Option<&str>,
        fullscreen: Option<bool>,
        extra: &[&str],
    ) -> Result<u64, String> {
        let address = media_url(url)?;
        let parts = if tracks.is_empty() { None } else { Some(parts_url(tracks)?) };
        let url = parts.as_deref().unwrap_or(address);
        let opening = self.opened();
        self.with(true, extra, |running| {
            // `pause`, title and optional fullscreen are set before `loadfile`.
            Self::request(running, json!(["set_property", "pause", !autoplay]))?;
            Self::apply_title(running, title);
            if let Some(fs) = fullscreen {
                let _ = Self::request(running, json!(["set_property", "fullscreen", fs]));
            }
            running.open = Open::default();
            Self::open_file(running, url, "replace", start_ms, "")
        })?;
        Ok(opening)
    }

    /// Opens a downloaded title's own files (the download store gives the paths; never the page),
    /// its parts in order, at `start_ms`.
    /// Answers which opening this is ([`Mpv::opening`] moves on when anything else is opened).
    /// `subtitles` are the download's own subtitle files with their languages, offered (not
    /// chosen) beside the file's own once it is open; they belong to that file alone.
    /// `offsets` says where each part starts within the title (empty when unknown), so that
    /// `start_ms` and every reading are places in the title and not in one of its files.
    #[cfg(test)]
    pub fn load_files(
        &self,
        files: &[std::path::PathBuf],
        subtitles: &[(std::path::PathBuf, String)],
        start_ms: f64,
        extra: &[&str],
    ) -> Result<u64, String> {
        self.load_files_with_title(files, subtitles, &[], start_ms, None, None, extra)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn load_files_with_title(
        &self,
        files: &[std::path::PathBuf],
        subtitles: &[(std::path::PathBuf, String)],
        offsets: &[f64],
        start_ms: f64,
        title: Option<&str>,
        chapters_file: Option<&std::path::Path>,
        extra: &[&str],
    ) -> Result<u64, String> {
        let (first, rest) = files.split_first().ok_or("download_not_ready")?;
        let first_str = first.to_str().ok_or("invalid_source")?;
        let rest_strs: Vec<&str> = rest.iter().map(|p| p.to_str().ok_or("invalid_source")).collect::<Result<_, _>>()?;
        let subtitle_strs: Vec<(&str, &str)> = subtitles
            .iter()
            .map(|(p, lang)| Ok((p.to_str().ok_or("invalid_source")?, lang.as_str())))
            .collect::<Result<_, String>>()?;
        let chapters_str = match chapters_file {
            Some(path) => path.to_str().ok_or("invalid_source")?,
            None => "",
        };
        let offsets = if offsets.len() == files.len() { offsets } else { &[] };
        // The part the place falls in; a place in a title whose parts are unknown is in its first.
        let part = offsets.iter().rposition(|offset| *offset <= start_ms).unwrap_or(0);
        let within_ms = start_ms - offsets.get(part).copied().unwrap_or(0.0);
        let opening = self.opened();
        self.with(true, extra, |running| {
            Self::request(running, json!(["set_property", "pause", false]))?;
            Self::apply_title(running, title);
            running.open = Open { offsets: offsets.to_vec(), ..Open::default() };
            if part == 0 {
                // Atomically replace the playlist when starting in the first part so an async
                // `stop` cannot race with `append` and `playlist-pos`.
                Self::open_file(running, first_str, "replace", within_ms, chapters_str)?;
                for file in &rest_strs {
                    Self::open_file(running, file, "append", 0.0, "")?;
                }
            } else {
                // Every part is queued before one is chosen, so resuming in a later part never shows
                // the opening of the first.
                Self::request(running, json!(["stop"]))?;
                for (place, file) in std::iter::once(first_str).chain(rest_strs.iter().copied()).enumerate() {
                    Self::open_file(running, file, "append", if place == part { within_ms } else { 0.0 }, if place == 0 { chapters_str } else { "" })?;
                }
                Self::request(running, json!(["set_property", "playlist-pos", part]))?;
            }
            if part == 0 && !subtitle_strs.is_empty() {
                // A subtitle is added to the file that is open, so wait for it (a local file: moments).
                let started = Instant::now();
                loop {
                    match Self::request(running, json!(["get_property", "path"])) {
                        Ok(val) if val == json!(first_str) => break,
                        Err(err) if err == "mpv_closed" => return Err(err),
                        _ => {}
                    }
                    if running.child.try_wait().ok().flatten().is_some() {
                        return Err("mpv_closed".into());
                    }
                    if started.elapsed() > Duration::from_secs(10) {
                        return Ok(opening);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                let list = Self::request(running, json!(["get_property", "track-list"])).unwrap_or(Value::Null);
                for (path_str, language) in &subtitle_strs {
                    if existing_external_subtitle(&list, path_str).is_some() {
                        continue;
                    }
                    let _ = Self::request(running, json!(["sub-add", path_str, "auto", "", language]));
                }
            }
            Ok(opening)
        })
    }

    fn opened(&self) -> u64 {
        let next = self.opening.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut final_reading) = self.final_reading.lock() {
            *final_reading = None;
        }
        self.fell.store(false, Ordering::SeqCst);
        self.notify_followers();
        next
    }

    #[cfg(test)]
    pub(crate) fn test_open_slot(&self) -> u64 {
        self.opened()
    }

    /// Follows one opening until its window closes, mpv quits, or mpv is given anything else,
    /// reading every `every`: where it was left, and whether it played to the end (None if it never played).
    pub fn follow(&self, opening: u64, every: Duration) -> Option<(f64, bool)> {
        let mut last = None;
        let mut seen = self.wake.0.lock().map(|g| *g).unwrap_or(0);
        loop {
            if let Ok(guard) = self.wake.0.lock() {
                let (guard, _) = self.wake.1.wait_timeout_while(guard, every, |seq| *seq == seen).unwrap_or_else(|e| e.into_inner());
                seen = *guard;
            } else {
                std::thread::sleep(every);
            }
            if let Ok(final_reading) = self.final_reading.lock()
                && let Some((op, pos, ended)) = *final_reading
                && op == opening
            {
                return Some((pos, ended));
            }
            if self.opening.load(Ordering::SeqCst) != opening {
                return last;
            }
            let reading = self.observe();
            // An error with no place (the file could not be opened) has nothing to keep either.
            if reading.state == "idle" || reading.error.is_some_and(|code| code != "network_error") || self.opening.load(Ordering::SeqCst) != opening {
                return last;
            }
            if reading.state != "loading" {
                last = Some((reading.position_ms, reading.state == "ended"));
            }
        }
    }

    /// play, pause, seek (milliseconds), rate, volume (0 to 100), mute, fullscreen, audio-spdif, audio-exclusive, stop.
    pub fn command(&self, action: &str, value: f64) -> Result<(), String> {
        let command = match action {
            "play" => json!(["set_property", "pause", false]),
            "pause" => json!(["set_property", "pause", true]),
            "seek" => {
                if !value.is_finite() {
                    return Err("invalid_command".into());
                }
                json!(["seek", value.max(0.0) / 1000.0, "absolute+exact"])
            }
            "rate" => {
                if !value.is_finite() || value <= 0.0 {
                    return Err("invalid_command".into());
                }
                json!(["set_property", "speed", value.clamp(0.1, 16.0)])
            }
            "volume" => {
                if !value.is_finite() {
                    return Err("invalid_command".into());
                }
                json!(["set_property", "volume", value.clamp(0.0, 100.0)])
            }
            "mute" => json!(["set_property", "mute", value != 0.0]),
            "fullscreen" => json!(["set_property", "fullscreen", value != 0.0]),
            "audio-spdif" => {
                let codecs = if value != 0.0 {
                    let stored = self.current_audio_options();
                    let from_stored = sanitize_passthrough_codecs(&stored.passthrough_codecs);
                    if !from_stored.is_empty() {
                        from_stored.join(",")
                    } else {
                        std::env::var("PORTICO_MPV_AUDIO_SPDIF")
                            .ok()
                            .and_then(|raw| sanitize_spdif_codecs(&raw))
                            .unwrap_or_else(|| ALLOWED_PASSTHROUGH_CODECS.join(","))
                    }
                } else {
                    String::new()
                };
                json!(["set_property", "audio-spdif", codecs])
            }
            "audio-exclusive" => json!(["set_property", "audio-exclusive", if value != 0.0 { "yes" } else { "no" }]),
            "stop" => json!(["stop"]),
            _ => return Err("invalid_command".into()),
        };
        match self.with(false, &[], |running| Self::request(running, command).map(|_| ())) {
            // A closed window is the person's own doing. Only `play` asks for it back; everything
            // else is either done already or applied again when the title is next opened.
            Err(error) if error == "mpv_closed" && action != "play" => Ok(()),
            other => other,
        }
    }

    /// Selects a sidecar subtitle (reusing its existing track id if already added) or turns subtitles off.
    pub fn subtitle(&self, url: Option<&str>) -> Result<(), String> {
        self.with(false, &[], |running| match url {
            Some(url) => {
                let url = media_url(url)?;
                if let Ok(list) = Self::request(running, json!(["get_property", "track-list"]))
                    && let Some(id) = existing_external_subtitle(&list, url)
                {
                    return Self::request(running, json!(["set_property", "sid", id])).map(|_| ());
                }
                Self::request(running, json!(["sub-add", url, "select"])).map(|_| ())
            }
            None => Self::request(running, json!(["set_property", "sid", "no"])).map(|_| ()),
        })
    }

    /// Shows the file's own audio track and subtitle the presentation names, by their place among
    /// the file's own tracks (the server's id for them): `None` leaves mpv's choice, a subtitle of
    /// -1 turns subtitles off.
    pub fn tracks(&self, audio: Option<i64>, subtitle: Option<i64>) -> Result<(), String> {
        self.with(false, &[], |running| {
            let list = Self::request(running, json!(["get_property", "track-list"]))?;
            let mut missing = false;
            if let Some(stream) = audio {
                if let Some(id) = track(&list, "audio", stream) {
                    Self::request(running, json!(["set_property", "aid", id]))?;
                } else {
                    missing = true;
                }
            }
            match subtitle {
                Some(-1) => {
                    Self::request(running, json!(["set_property", "sid", "no"]))?;
                }
                Some(stream) => {
                    if let Some(id) = track(&list, "sub", stream) {
                        Self::request(running, json!(["set_property", "sid", id]))?;
                    } else {
                        missing = true;
                    }
                }
                None => {}
            }
            if missing {
                return Err("track_unavailable".into());
            }
            Ok(())
        })
    }

    pub fn observe(&self) -> Reading {
        let mut reading = self.with(false, &[], read_state).unwrap_or_else(|_| {
            let none = Reading { state: "idle", rate: 1.0, volume: 100.0, closed: true, ..Reading::default() };
            if self.fell.swap(false, Ordering::SeqCst) {
                return Reading { state: "error", error: Some("engine_error"), detail: Some("mpv stopped".into()), ..none };
            }
            none
        });
        reading.opening = self.opening.load(Ordering::SeqCst);
        reading
    }

    /// Ends mpv cleanly with the app: captures any final offline position, requests quit with a
    /// short timeout, then forces kill + wait if mpv does not exit promptly.
    pub fn quit(&self) {
        let opening = self.opening.load(Ordering::SeqCst);
        if let Ok(mut held) = self.running.lock()
            && let Some(mut running) = held.take()
        {
            if let Ok(reading) = read_state(&mut running)
                && reading.state != "idle"
                && reading.state != "loading"
                && reading.error.is_none_or(|code| code == "network_error")
                && let Ok(mut final_reading) = self.final_reading.lock()
            {
                *final_reading = Some((opening, reading.position_ms, reading.state == "ended"));
            }
            let _ = Self::request_with_timeout(&mut running, json!(["quit"]), Duration::from_millis(500));
            let deadline = Instant::now() + QUIT_TIMEOUT;
            loop {
                if running.child.try_wait().ok().flatten().is_some() {
                    break;
                }
                if Instant::now() >= deadline {
                    let _ = running.child.kill();
                    let _ = running.child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            // `running` drops here, cleaning up the IPC socket folder (and ensuring child is reaped).
        }
        self.notify_followers();
    }

    /// Stops mpv cleanly if it is still on any of `openings`, discarding any final reading so
    /// forgotten-scope playback never records progress, and waits for the child process to exit so
    /// OS file handles are released before downloaded files are removed.
    pub fn quit_for_openings(&self, openings: &[u64]) -> bool {
        if openings.is_empty() {
            return false;
        }
        let stopped = if let Ok(mut held) = self.running.lock() {
            let current = self.opening.load(Ordering::SeqCst);
            if !openings.contains(&current) {
                false
            } else {
                self.opening.fetch_add(1, Ordering::SeqCst);
                if let Ok(mut final_reading) = self.final_reading.lock() {
                    *final_reading = None;
                }
                if let Some(mut running) = held.take() {
                    let _ = Self::request_with_timeout(&mut running, json!(["quit"]), Duration::from_millis(500));
                    let deadline = Instant::now() + QUIT_TIMEOUT;
                    loop {
                        if running.child.try_wait().ok().flatten().is_some() {
                            break;
                        }
                        if Instant::now() >= deadline {
                            let _ = running.child.kill();
                            let _ = running.child.wait();
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
                true
            }
        } else {
            false
        };
        if stopped {
            self.notify_followers();
        }
        stopped
    }
}

/// mpv's id for the server's in-file track `place`: its place among the file's video, audio and
/// subtitle streams in file order (API.md, playback-options), which is its place in mpv's list of
/// the file's own tracks ordered by stream number (`ff-index`). It must be of `kind`.
fn track(list: &Value, kind: &str, place: i64) -> Option<i64> {
    let mut own: Vec<&Value> = list.as_array()?.iter().filter(|t| t["external"] != true && t["ff-index"].is_i64()).collect();
    own.sort_by_key(|t| t["ff-index"].as_i64());
    let found = own.get(usize::try_from(place).ok()?)?;
    (found["type"] == kind).then(|| found.get("id")?.as_i64())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_args_do_not_force_fullscreen() {
        let args = Mpv::start_args("/tmp/mpv.sock", &[]);
        assert!(!args.iter().any(|arg| arg == "--fullscreen"), "windowed playback must be allowed by default");
        assert!(args.iter().any(|arg| arg == "--input-ipc-server=/tmp/mpv.sock"));
    }

    #[test]
    fn clean_title_sanitizes_control_chars_and_defaults_to_portico() {
        assert_eq!(clean_title(None), "Portico");
        assert_eq!(clean_title(Some("   \n\t ")), "Portico");
        assert_eq!(clean_title(Some("Blade\nRunner\x00 2049")), "BladeRunner 2049");
    }

    #[test]
    fn existing_external_subtitle_deduplicates_by_filename() {
        let list = json!([
            {"id": 1, "type": "sub", "external": false, "ff-index": 2},
            {"id": 2, "type": "sub", "external": true, "external-filename": "https://srv/sub/en.vtt"},
            {"id": 3, "type": "sub", "external": true, "external-filename": "/tmp/sub-1.fr.srt"}
        ]);
        assert_eq!(existing_external_subtitle(&list, "https://srv/sub/en.vtt"), Some(2));
        assert_eq!(existing_external_subtitle(&list, "/tmp/sub-1.fr.srt"), Some(3));
        assert_eq!(existing_external_subtitle(&list, "https://srv/sub/es.vtt"), None);
    }

    #[cfg(unix)]
    #[test]
    fn ipc_timeout_and_running_drop_reap_hung_process() {
        use std::os::unix::net::UnixListener;
        let (sock, folder) = ipc_address().unwrap();
        let dir = folder.unwrap();
        let listener = UnixListener::bind(&sock).unwrap();
        // Spawn a sleeping process that never responds to IPC.
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        let (writer, reader) = connect(&sock).unwrap();
        let _peer = listener.accept().unwrap();
        let mut running = Running { child, writer, reader: BufReader::new(reader), next: 0, folder: Some(dir.clone()), open: Open::default() };
        let started = Instant::now();
        let err = Mpv::request_with_timeout(&mut running, json!(["get_property", "pause"]), Duration::from_millis(150));
        assert_eq!(err, Err("mpv_closed".into()));
        assert!(started.elapsed() < Duration::from_secs(2), "IPC call must time out promptly");
        // Dropping Running kills & reaps the child and removes the socket folder.
        drop(running);
        assert!(!dir.exists(), "socket folder cleaned on drop");
        // SAFETY: kill(pid, 0) only probes whether the process still exists.
        assert_ne!(unsafe { libc::kill(pid as libc::pid_t, 0) }, 0, "hung child must be killed & reaped on drop");
    }

    #[test]
    fn the_track_is_found_by_its_place_among_the_files_own_tracks() {
        // An attached font (stream 2) is in neither the server's list nor mpv's, so places don't move.
        let list = json!([
            {"id": 2, "type": "sub", "ff-index": 5},
            {"id": 1, "type": "video", "ff-index": 0},
            {"id": 1, "type": "audio", "ff-index": 1},
            {"id": 2, "type": "audio", "ff-index": 3},
            {"id": 1, "type": "sub", "ff-index": 4},
            {"id": 3, "type": "sub", "external": true}
        ]);
        assert_eq!(track(&list, "audio", 2), Some(2), "place 2 is the second audio track, stream 3");
        assert_eq!(track(&list, "sub", 4), Some(2));
        assert_eq!(track(&list, "audio", 3), None, "place 3 is a subtitle, not audio");
        assert_eq!(track(&list, "audio", 9), None);
    }

    #[cfg(unix)]
    #[test]
    fn mpvs_socket_is_in_a_private_folder_with_a_name_nobody_can_guess() {
        use std::os::unix::fs::PermissionsExt;
        let (first, folder) = ipc_address().unwrap();
        let (second, other) = ipc_address().unwrap();
        let folder = folder.unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(first.len() < 104, "{first}");
        std::fs::remove_dir_all(folder).unwrap();
        std::fs::remove_dir_all(other.unwrap()).unwrap();
    }

    #[test]
    fn a_shipped_vulkan_driver_is_named_to_mpv_and_nothing_else_is() {
        let dir = std::env::temp_dir().join(format!("portico-mpv-test-{}", random_name()));
        std::fs::create_dir_all(dir.join("lib")).unwrap();
        let driver = |command: &Command| {
            command
                .get_envs()
                .find(|(key, _)| *key == "VK_DRIVER_FILES")
                .and_then(|(_, value)| value.map(std::path::PathBuf::from))
        };
        assert_eq!(driver(&command(&dir.join("mpv"))), None, "no manifest shipped");
        std::fs::write(dir.join("lib").join("MoltenVK_icd.json"), "{}").unwrap();
        assert_eq!(driver(&command(&dir.join("mpv"))), Some(dir.join("lib").join("MoltenVK_icd.json")));
        assert_eq!(driver(&command(std::path::Path::new("mpv"))), None, "mpv on the PATH brings its own setup");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sanitize_spdif_codecs_accepts_known_bitstreams_and_rejects_injection() {
        assert_eq!(
            sanitize_spdif_codecs("ac3,eac3,dts,dts-hd,truehd"),
            Some("ac3,eac3,dts,dts-hd,truehd".to_string())
        );
        assert_eq!(sanitize_spdif_codecs("  AC3 , TrueHD "), Some("ac3,truehd".to_string()));
        assert_eq!(sanitize_spdif_codecs(""), None);
        assert_eq!(sanitize_spdif_codecs("ac3;rm -rf /"), None);
        assert_eq!(sanitize_spdif_codecs("unknown_codec"), None);
        assert_eq!(
            sanitize_passthrough_codecs(&["AC3", "ac3", "truehd", "dts-hd", "evil=1"]),
            vec!["ac3", "truehd", "dts-hd"]
        );
    }

    #[test]
    fn start_args_and_property_commands_apply_passthrough_and_exclusive_audio() {
        let disabled = AudioOptions {
            passthrough: false,
            passthrough_codecs: vec!["ac3".into(), "truehd".into()],
            audio_exclusive: false,
        };
        let args_off = Mpv::start_args_with_audio("/tmp/mpv.sock", &disabled, &[]);
        assert!(!args_off.iter().any(|a| a.starts_with("--audio-spdif")));
        assert!(!args_off.iter().any(|a| a.starts_with("--audio-exclusive")));
        assert_eq!(
            audio_property_commands(&disabled),
            [
                json!(["set_property", "audio-spdif", ""]),
                json!(["set_property", "audio-exclusive", "no"]),
            ]
        );

        let enabled = AudioOptions {
            passthrough: true,
            passthrough_codecs: vec!["AC3".into(), "dts-hd".into(), "injected;bad".into(), "truehd".into()],
            audio_exclusive: true,
        };
        let args_on = Mpv::start_args_with_audio("/tmp/mpv.sock", &enabled, &[]);
        assert!(args_on.iter().any(|a| a == "--audio-spdif=ac3,dts-hd,truehd"));
        assert!(args_on.iter().any(|a| a == "--audio-exclusive=yes"));
        assert_eq!(
            audio_property_commands(&enabled),
            [
                json!(["set_property", "audio-spdif", "ac3,dts-hd,truehd"]),
                json!(["set_property", "audio-exclusive", "yes"]),
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn set_audio_options_pushes_live_ipc_updates_to_running_mpv() {
        let (mpv, asked, peer) = scripted(|request| done(request, Value::Null));
        mpv.set_audio_options(AudioOptions {
            passthrough: true,
            passthrough_codecs: vec!["ac3".into(), "eac3".into(), "truehd".into(), "bad".into()],
            audio_exclusive: true,
        })
        .unwrap();
        mpv.set_audio_options(AudioOptions {
            passthrough: false,
            passthrough_codecs: vec!["ac3".into()],
            audio_exclusive: false,
        })
        .unwrap();
        mpv.quit();
        let _ = peer.join();
        let asked = asked.lock().unwrap();
        assert_eq!(
            asked[0],
            json!(["set_property", "audio-spdif", "ac3,eac3,truehd"])
        );
        assert_eq!(asked[1], json!(["set_property", "audio-exclusive", "yes"]));
        assert_eq!(asked[2], json!(["set_property", "audio-spdif", ""]));
        assert_eq!(asked[3], json!(["set_property", "audio-exclusive", "no"]));
    }

    #[test]
    fn audio_options_from_reflects_valid_spdif_and_exclusive_flags() {
        let (spdif, opts) = audio_options_from(None, None);
        assert_eq!(spdif, None);
        assert_eq!(opts, AudioOptions { passthrough: false, passthrough_codecs: vec![], audio_exclusive: false });

        let (spdif, opts) = audio_options_from(Some("ac3, truehd"), Some("1"));
        assert_eq!(spdif.as_deref(), Some("ac3,truehd"));
        assert_eq!(
            opts,
            AudioOptions {
                passthrough: true,
                passthrough_codecs: vec!["ac3".into(), "truehd".into()],
                audio_exclusive: true,
            }
        );

        let (spdif, opts) = audio_options_from(Some("invalid"), Some("YES"));
        assert_eq!(spdif, None);
        assert_eq!(opts, AudioOptions { passthrough: false, passthrough_codecs: vec![], audio_exclusive: true });

        let (_, opts) = audio_options_from(Some("dts"), Some("false"));
        assert_eq!(
            opts,
            AudioOptions {
                passthrough: true,
                passthrough_codecs: vec!["dts".into()],
                audio_exclusive: false,
            }
        );
    }

    #[test]
    fn only_http_media_addresses_reach_mpv() {
        assert!(media_url("https://server.example/v1/media/g/file/1").is_ok());
        assert!(media_url("http://192.168.1.5:32500/v1/media/g/master.m3u8").is_ok());
        for refused in [
            "file:///etc/passwd",
            "https://",
            "--script=x",
            "edl://a",
            "lavfi://sine",
            "ytdl://x",
            "https://server.example/v1/media\n--script=x",
            "https://server.example/v1/media\r\nfoo",
            "https://server.example/v1/media\0x",
        ] {
            assert!(media_url(refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn a_streams_parts_are_quoted_and_only_server_addresses() {
        let track = |init: &str, part: &str, seconds: f64| FragmentedTrack { init: init.into(), segments: vec![(part.into(), seconds)] };
        assert_eq!(
            parts_url(&[track("https://s.example/i;!x", "https://s.example/v,1", 6.0), track("https://s.example/a", "https://s.example/a0", 5.5)]).unwrap(),
            "edl://!mp4_dash,init=%22%https://s.example/i;!x;%21%https://s.example/v,1,length=6.000000;!new_stream;\
             !mp4_dash,init=%19%https://s.example/a;%20%https://s.example/a0,length=5.500000"
        );
        assert!(parts_url(&[track("file:///etc/passwd", "https://s.example/v", 6.0)]).is_err());
        assert!(parts_url(&[track("https://s.example/i", "edl://a", 6.0)]).is_err());
        assert!(parts_url(&[track("https://s.example/i", "https://s.example/v", f64::NAN)]).is_err());
        assert!(parts_url(&[FragmentedTrack { init: "https://s.example/i".into(), segments: vec![] }]).is_err());
    }

    #[test]
    fn commands_reject_non_finite_and_invalid_rate_values() {
        let mpv = Mpv::default();
        assert_eq!(mpv.command("seek", f64::NAN), Err("invalid_command".into()));
        assert_eq!(mpv.command("seek", f64::INFINITY), Err("invalid_command".into()));
        assert_eq!(mpv.command("rate", f64::NAN), Err("invalid_command".into()));
        assert_eq!(mpv.command("rate", 0.0), Err("invalid_command".into()));
        assert_eq!(mpv.command("rate", -1.5), Err("invalid_command".into()));
        assert_eq!(mpv.command("volume", f64::NAN), Err("invalid_command".into()));
    }

    #[cfg(unix)]
    #[test]
    fn load_files_rejects_non_utf8_paths_without_panicking() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let mpv = Mpv::default();
        let bad_path = std::path::PathBuf::from(OsStr::from_bytes(b"/tmp/portico-\xff.mkv"));
        assert_eq!(
            mpv.load_files_with_title(&[bad_path], &[], &[], 0.0, None, None, &[]),
            Err("invalid_source".into())
        );
    }

    #[cfg(unix)]
    #[test]
    fn observe_reaps_hung_mpv_and_returns_idle_instead_of_loading() {
        use std::os::unix::net::UnixListener;
        let (sock, folder) = ipc_address().unwrap();
        let dir = folder.unwrap();
        let listener = UnixListener::bind(&sock).unwrap();
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        let (writer, reader) = connect(&sock).unwrap();
        let _peer = listener.accept().unwrap();
        let mpv = Mpv::default();
        *mpv.running.lock().unwrap() = Some(Running {
            child,
            writer,
            reader: BufReader::new(reader),
            next: 0,
            folder: Some(dir.clone()),
            open: Open::default(),
        });
        // Drop the peer so read immediately sees EOF (hung/broken IPC).
        drop(_peer);
        let reading = mpv.observe();
        assert_eq!(reading.state, "idle", "broken IPC must report idle, never stuck loading");
        assert!(mpv.running.lock().unwrap().is_none(), "broken Running instance dropped");
        assert!(!dir.exists(), "socket folder removed when hung child reaped");
        assert_ne!(unsafe { libc::kill(pid as libc::pid_t, 0) }, 0, "hung child reaped on observe error");
    }

    /// An mpv that answers every command as `answer` says and keeps what it was asked.
    #[cfg(unix)]
    fn scripted(answer: impl Fn(&Value) -> String + Send + 'static) -> (Mpv, std::sync::Arc<Mutex<Vec<Value>>>, std::thread::JoinHandle<()>) {
        let (sock, folder) = ipc_address().unwrap();
        let listener = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        let asked = std::sync::Arc::new(Mutex::new(Vec::<Value>::new()));
        let kept = asked.clone();
        let peer = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Ok(request) = serde_json::from_str::<Value>(&line) {
                    kept.lock().unwrap().push(request["command"].clone());
                    let _ = stream.write_all(answer(&request).as_bytes());
                }
                line.clear();
            }
        });
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let (writer, reader) = connect(&sock).unwrap();
        let mpv = Mpv::default();
        *mpv.running.lock().unwrap() = Some(Running { child, writer, reader: BufReader::new(reader), next: 0, folder, open: Open::default() });
        (mpv, asked, peer)
    }

    #[cfg(unix)]
    fn done(request: &Value, data: Value) -> String {
        json!({"request_id": request["request_id"], "error": "success", "data": data}).to_string() + "\n"
    }

    #[cfg(unix)]
    #[test]
    fn the_start_and_chapters_belong_to_the_part_they_were_given_for() {
        let (mpv, asked, peer) = scripted(|request| done(request, Value::Null));
        let chapters = std::path::Path::new("/tmp/test-chapters.ffmeta");
        let parts = ["/tmp/1.mkv", "/tmp/2.mkv", "/tmp/3.mkv"].map(std::path::PathBuf::from);
        // 100 seconds into a title whose second part starts at 60 seconds: 40 seconds into part two.
        mpv.load_files_with_title(&parts, &[], &[0.0, 60_000.0, 180_000.0], 100_000.0, Some("Film"), Some(chapters), &[]).unwrap();
        mpv.load_with_options("https://server.example/v1/media/g/file/1", &[], 5000.0, true, Some("Stream"), None, &[]).unwrap();
        mpv.quit();
        let _ = peer.join();
        let asked = asked.lock().unwrap();
        let opened: Vec<_> = asked
            .iter()
            .filter(|command| command["name"] == "loadfile")
            .map(|command| (command["flags"].as_str().unwrap(), command["options"]["start"].as_str().unwrap(), command["options"]["chapters-file"].as_str().unwrap()))
            .collect();
        assert_eq!(
            opened,
            [("append", "0.000", "/tmp/test-chapters.ffmeta"), ("append", "40.000", ""), ("append", "0.000", ""), ("replace", "5.000", "")]
        );
        assert!(asked.contains(&json!(["set_property", "playlist-pos", 1])));
        assert!(!asked.iter().any(|command| command[1] == "start" || command[1] == "chapters-file"), "nothing is left set for the next file");
    }

    /// Answers a state read with these property values, after sending `events`.
    #[cfg(unix)]
    fn reading_of(entries: &[i64], offsets: &[f64], events: &'static [&'static str], properties: &'static [(&'static str, &'static str)]) -> Reading {
        let sent = AtomicU64::new(0);
        let (mpv, _, peer) = scripted(move |request| {
            let mut out = String::new();
            if sent.fetch_add(1, Ordering::Relaxed) == 0 {
                events.iter().for_each(|event| out.extend([*event, "\n"]));
            }
            let name = request["command"][1].as_str().unwrap_or("");
            match properties.iter().find(|(property, _)| *property == name) {
                Some((_, value)) => out + &done(request, serde_json::from_str(value).unwrap()),
                None => out + &json!({"request_id": request["request_id"], "error": "property unavailable"}).to_string() + "\n",
            }
        });
        mpv.running.lock().unwrap().as_mut().unwrap().open = Open { entries: entries.to_vec(), offsets: offsets.to_vec(), ..Open::default() };
        let reading = mpv.observe();
        mpv.quit();
        let _ = peer.join();
        reading
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_opened_is_a_failure_and_not_a_closed_window() {
        const START: &str = r#"{"event":"start-file","playlist_entry_id":7}"#;
        let idle = &[("idle-active", "true")];
        let refused = reading_of(&[7], &[], &[START, r#"{"event":"end-file","reason":"error","playlist_entry_id":7,"file_error":"loading failed"}"#], idle);
        assert_eq!((refused.state, refused.error, refused.detail.as_deref()), ("error", Some("engine_error"), Some("loading failed")));
        let unknown = reading_of(&[7], &[], &[START, r#"{"event":"end-file","reason":"error","playlist_entry_id":7,"file_error":"unrecognized file format"}"#], idle);
        assert_eq!(unknown.error, Some("source_not_supported"));
        // The file before this one failing, or being replaced, says nothing about this one.
        let other = reading_of(&[7], &[], &[r#"{"event":"end-file","reason":"error","playlist_entry_id":6,"file_error":"loading failed"}"#, START], idle);
        assert_eq!((other.state, other.error), ("idle", None));
    }

    #[cfg(unix)]
    #[test]
    fn the_file_before_is_never_read_as_the_one_just_opened() {
        let ended = &[("idle-active", "false"), ("eof-reached", "true"), ("time-pos", "100"), ("duration", "100")];
        assert_eq!(reading_of(&[7], &[], &[r#"{"event":"start-file","playlist_entry_id":6}"#], ended).state, "loading");
        assert_eq!(reading_of(&[7], &[], &[r#"{"event":"start-file","playlist_entry_id":7}"#], ended).state, "ended");
    }

    #[cfg(unix)]
    #[test]
    fn a_stream_that_stops_far_from_its_end_was_cut_off() {
        let cut = reading_of(&[], &[], &[], &[("eof-reached", "true"), ("time-pos", "1800"), ("duration", "7200")]);
        assert_eq!((cut.state, cut.error, cut.position_ms), ("error", Some("network_error"), 1_800_000.0));
        // Containers overstate their length a little, and some state none.
        assert_eq!(reading_of(&[], &[], &[], &[("eof-reached", "true"), ("time-pos", "7100"), ("duration", "7200")]).state, "ended");
        assert_eq!(reading_of(&[], &[], &[], &[("eof-reached", "true"), ("time-pos", "1800")]).state, "ended");
    }

    #[cfg(unix)]
    #[test]
    fn a_place_in_a_later_part_is_read_as_a_place_in_the_title() {
        let reading = reading_of(&[], &[0.0, 60_000.0], &[], &[("playlist-pos", "1"), ("time-pos", "40"), ("duration", "120")]);
        assert_eq!((reading.state, reading.position_ms, reading.duration_ms), ("playing", 100_000.0, 180_000.0));
    }

    #[test]
    fn only_play_reports_a_window_the_person_closed() {
        let mpv = Mpv::default();
        for (action, value) in [("pause", 0.0), ("stop", 0.0), ("seek", 1000.0), ("rate", 1.5), ("volume", 50.0), ("mute", 1.0), ("fullscreen", 1.0)] {
            assert_eq!(mpv.command(action, value), Ok(()), "{action}");
        }
        assert_eq!(mpv.command("play", 0.0), Err("mpv_closed".into()));
    }

    #[cfg(unix)]
    #[test]
    fn a_closed_window_is_told_apart_from_mpv_falling_over() {
        for (exit, state) in [("exit 0", "idle"), ("exit 3", "error"), ("kill -SEGV $$", "error")] {
            let (ours, _theirs) = std::os::unix::net::UnixStream::pair().unwrap();
            let mpv = Mpv::default();
            let mut child = Command::new("sh").args(["-c", exit]).spawn().unwrap();
            let _ = child.wait();
            *mpv.running.lock().unwrap() = Some(Running {
                child,
                writer: ours.try_clone().unwrap(),
                reader: BufReader::new(ours),
                next: 0,
                folder: None,
                open: Open::default(),
            });
            let first = mpv.observe();
            assert_eq!((first.state, first.closed), (state, true), "{exit}");
            assert_eq!(first.error, (state == "error").then_some("engine_error"), "{exit}");
            assert_eq!(mpv.observe().state, "idle", "told once: {exit}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn quit_for_openings_stops_matching_opening_discards_reading_and_ignores_other_openings() {
        use std::os::unix::net::UnixListener;
        let (sock, folder) = ipc_address().unwrap();
        let dir = folder.unwrap();
        let listener = UnixListener::bind(&sock).unwrap();
        let srv = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else { return };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Ok(req) = serde_json::from_str::<Value>(&line) {
                    let id = req["request_id"].as_u64().unwrap_or(0);
                    let resp = json!({"request_id": id, "error": "success", "data": null}).to_string() + "\n";
                    let _ = stream.write_all(resp.as_bytes());
                }
                line.clear();
            }
        });
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        let (writer, reader) = connect(&sock).unwrap();
        let mpv = std::sync::Arc::new(Mpv::default());
        let opening = mpv.opened();
        *mpv.running.lock().unwrap() = Some(Running {
            child,
            writer,
            reader: BufReader::new(reader),
            next: 0,
            folder: Some(dir.clone()),
            open: Open::default(),
        });

        // A non-matching opening must leave the active mpv process untouched.
        assert!(!mpv.quit_for_openings(&[opening + 99]));
        assert!(mpv.running.lock().unwrap().is_some());

        // Spawn a follower waiting on a long poll interval; quit_for_openings must wake & stop it promptly.
        let follower_mpv = mpv.clone();
        let follower = std::thread::spawn(move || follower_mpv.follow(opening, Duration::from_secs(10)));
        std::thread::sleep(Duration::from_millis(50));

        let started = Instant::now();
        assert!(mpv.quit_for_openings(&[opening]));
        let result = follower.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(3), "follower must wake promptly on quit_for_openings");
        assert!(result.is_none(), "forgotten-scope stop must discard final reading");
        assert!(mpv.running.lock().unwrap().is_none(), "mpv child stopped");
        assert!(mpv.final_reading.lock().unwrap().is_none(), "final_reading cleared");
        assert!(!dir.exists(), "IPC socket dir removed");
        assert_ne!(unsafe { libc::kill(pid as libc::pid_t, 0) }, 0, "mpv child reaped");
        let _ = srv.join();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_spawn_child_survives_short_lived_caller_thread_exit() {
        let mut child = std::thread::spawn(|| {
            let mut cmd = Command::new("sleep");
            cmd.arg("30").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            Mpv::spawn_child(cmd).unwrap()
        })
        .join()
        .unwrap();
        // Caller thread has now exited; child MUST stay alive (not killed by PR_SET_PDEATHSIG).
        std::thread::sleep(Duration::from_millis(150));
        assert!(child.try_wait().unwrap().is_none(), "child must not die when transient caller thread exits");
        let _ = child.kill();
        let _ = child.wait();
    }

    /// A download's own subtitle files reach mpv with their language, and never follow into a
    /// streamed title after it. Runs where mpv is given (CI), as `PORTICO_TEST_MEDIA_URL`.
    #[test]
    fn a_downloads_subtitle_files_are_offered_and_left_behind_after() {
        let Some(url) = std::env::var("PORTICO_TEST_MEDIA_URL").ok() else { return };
        let dir = std::env::temp_dir().join(format!("portico-mpv-subs-{}", random_name()));
        std::fs::create_dir_all(&dir).unwrap();
        // Ten seconds of silence as a WAV, and one subtitle file named as the store names it.
        let (rate, seconds) = (8000u32, 10u32);
        let mut wav = Vec::new();
        for part in [
            &b"RIFF"[..],
            &(36 + rate * seconds * 2).to_le_bytes(),
            b"WAVEfmt ",
            &16u32.to_le_bytes(),
            &1u16.to_le_bytes(),
            &1u16.to_le_bytes(),
            &rate.to_le_bytes(),
            &(rate * 2).to_le_bytes(),
            &2u16.to_le_bytes(),
            &16u16.to_le_bytes(),
            b"data",
            &(rate * seconds * 2).to_le_bytes(),
        ] {
            wav.extend_from_slice(part);
        }
        wav.resize(wav.len() + (rate * seconds * 2) as usize, 0);
        std::fs::write(dir.join("1.wav"), wav).unwrap();
        std::fs::write(dir.join("sub-1.en.srt"), "1\n00:00:01,000 --> 00:00:05,000\nHello\n").unwrap();
        let mpv = Mpv::default();
        let quiet = ["--vo=null", "--ao=null", "--no-fullscreen"];
        let external = |mpv: &Mpv| {
            let started = Instant::now();
            loop {
                let list = mpv.with(false, &[], |running| Mpv::request(running, json!(["get_property", "track-list"]))).unwrap_or(Value::Null);
                if list.as_array().is_some_and(|l| !l.is_empty()) {
                    return list
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|t| t["type"] == "sub" && t["external"] == true)
                        .map(|t| t["lang"].as_str().unwrap_or("").to_owned())
                        .collect::<Vec<_>>();
                }
                assert!(started.elapsed() < Duration::from_secs(20), "no tracks");
                std::thread::sleep(Duration::from_millis(100));
            }
        };
        mpv.load_files(&[dir.join("1.wav")], &[(dir.join("sub-1.en.srt"), "en".into())], 0.0, &quiet).unwrap();
        assert_eq!(external(&mpv), ["en"], "the subtitle file is offered, its language from its name");
        mpv.load(&url, 0.0, true, &quiet).unwrap();
        let started = Instant::now();
        while mpv.with(false, &[], |running| Mpv::request(running, json!(["get_property", "path"]))).ok() != Some(json!(url)) {
            assert!(started.elapsed() < Duration::from_secs(20), "the stream never opened");
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(external(&mpv).is_empty(), "a streamed title gets none of the download's subtitles");
        mpv.quit();
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A real mpv says what went wrong: an address that has nothing, and a connection cut a third
    /// of the way in. Runs where mpv is given (CI), as `PORTICO_TEST_MEDIA_URL`.
    #[test]
    fn mpv_tells_a_missing_file_and_a_cut_connection_from_the_end() {
        let Some(url) = std::env::var("PORTICO_TEST_MEDIA_URL").ok() else { return };
        let mpv = Mpv::default();
        let quiet = ["--vo=null", "--ao=null", "--no-fullscreen"];
        let failed = |mpv: &Mpv| {
            let started = Instant::now();
            loop {
                let reading = mpv.observe();
                if reading.state == "error" {
                    return reading;
                }
                assert!(started.elapsed() < Duration::from_secs(40), "no failure, last {reading:?}");
                std::thread::sleep(Duration::from_millis(100));
            }
        };
        mpv.load(&url.replace("test.wav", "missing.wav"), 0.0, true, &quiet).unwrap();
        assert_eq!(failed(&mpv).error, Some("engine_error"));

        // Sixty seconds of sound are promised over a ranged HTTP server (matching Portico's media
        // endpoint), paced ahead of real time so probing and playback start cleanly, and the
        // network is cut once playback is under way.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/cut.wav", listener.local_addr().unwrap());
        let (rate, channels, bits) = (48_000u32, 2u16, 16u16);
        let bytes_per_sec = rate * u32::from(channels) * u32::from(bits / 8);
        let promised = bytes_per_sec * 60;
        let total = 44 + promised as usize;
        let mut header = Vec::with_capacity(44);
        for part in [
            &b"RIFF"[..],
            &(36 + promised).to_le_bytes(),
            b"WAVEfmt ",
            &16u32.to_le_bytes(),
            &1u16.to_le_bytes(),
            &channels.to_le_bytes(),
            &rate.to_le_bytes(),
            &bytes_per_sec.to_le_bytes(),
            &(channels * (bits / 8)).to_le_bytes(),
            &bits.to_le_bytes(),
            b"data",
            &promised.to_le_bytes(),
        ] {
            header.extend_from_slice(part);
        }
        let alive = std::sync::Arc::new(AtomicBool::new(true));
        let alive_server = std::sync::Arc::clone(&alive);
        let _ = listener.set_nonblocking(true);
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(40);
            while Instant::now() < deadline && alive_server.load(Ordering::Relaxed) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                if !alive_server.load(Ordering::Relaxed) {
                    drop(stream);
                    break;
                }
                let header = header.clone();
                let alive_conn = std::sync::Arc::clone(&alive_server);
                std::thread::spawn(move || {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut req_bytes = Vec::with_capacity(1024);
                    let mut chunk = [0u8; 1024];
                    while req_bytes.len() < 4096 {
                        match std::io::Read::read(&mut stream, &mut chunk) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                req_bytes.extend_from_slice(&chunk[..n]);
                                if req_bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                                    break;
                                }
                            }
                        }
                    }
                    let req = String::from_utf8_lossy(&req_bytes);
                    let parsed_range = req.lines().find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        if !name.eq_ignore_ascii_case("range") {
                            return None;
                        }
                        let spec = value.trim().strip_prefix("bytes=")?;
                        let (s, e) = spec.split_once('-')?;
                        let start = s.trim().parse::<usize>().ok()?;
                        let end = if e.trim().is_empty() { None } else { e.trim().parse::<usize>().ok() };
                        Some((start, end))
                    });
                    let (start, end, partial) = match parsed_range {
                        Some((s, _)) if s >= total => {
                            let _ = write!(
                                stream,
                                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                total
                            );
                            let _ = stream.flush();
                            return;
                        }
                        Some((s, e)) => (s, e.unwrap_or(total - 1).min(total - 1).max(s), true),
                        None => (0, total - 1, false),
                    };
                    let len = end - start + 1;
                    if partial {
                        let _ = write!(
                            stream,
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            start, end, total, len
                        );
                    } else {
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            len
                        );
                    }
                    if req.starts_with("HEAD ") {
                        let _ = stream.flush();
                        return;
                    }
                    let zeros = vec![0u8; 65_536];
                    let write_slice = |stream: &mut std::net::TcpStream, offset: usize, mut count: usize| -> bool {
                        if offset < header.len() && count > 0 {
                            let take = (header.len() - offset).min(count);
                            if stream.write_all(&header[offset..offset + take]).is_err() {
                                return false;
                            }
                            count -= take;
                        }
                        while count > 0 {
                            let take = count.min(zeros.len());
                            if stream.write_all(&zeros[..take]).is_err() {
                                return false;
                            }
                            count -= take;
                        }
                        stream.flush().is_ok()
                    };
                    // Small bounded probes and tail metadata seeks complete immediately.
                    if start >= total.saturating_sub(262_144) || len <= 262_144 {
                        let _ = write_slice(&mut stream, start, len);
                        return;
                    }
                    let burst = len.min(262_144);
                    if !write_slice(&mut stream, start, burst) {
                        return;
                    }
                    let mut sent = burst;
                    while sent < len && alive_conn.load(Ordering::Relaxed) {
                        for _ in 0..6 {
                            if !alive_conn.load(Ordering::Relaxed) {
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        let step = (len - sent).min(65_536);
                        if !write_slice(&mut stream, start + sent, step) {
                            return;
                        }
                        sent += step;
                    }
                });
            }
        });
        mpv.load(&address, 0.0, true, &quiet).unwrap();
        let started = Instant::now();
        loop {
            let reading = mpv.observe();
            if (reading.state == "playing" || reading.state == "buffering")
                && reading.duration_ms >= 50_000.0
                && reading.position_ms >= 200.0
            {
                break;
            }
            if reading.state == "error" {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(15), "stream never started playing: {reading:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
        alive.store(false, Ordering::Relaxed);
        let cut = failed(&mpv);
        assert_eq!(cut.error, Some("network_error"));
        assert!((200.0..30_000.0).contains(&cut.position_ms), "where it stopped: {cut:?}");
        mpv.quit();
    }

    /// Plays a real file through a real mpv over the IPC, with no window or sound. Runs where a
    /// test file and mpv are given (CI), as `PORTICO_TEST_MEDIA_URL`.
    #[test]
    fn mpv_plays_pauses_seeks_and_ends() {
        let Some(url) = std::env::var("PORTICO_TEST_MEDIA_URL").ok() else { return };
        let mpv = Mpv::default();
        let quiet = ["--vo=null", "--ao=null", "--no-fullscreen"];
        mpv.load(&url, 2000.0, true, &quiet).expect("load");
        let follower = std::thread::scope(|scope| {
            let follower = scope.spawn(|| mpv.follow(1, Duration::from_millis(100)));
            std::thread::sleep(Duration::from_millis(1500));
            // Something else is opened (here the same file again, at the start): the follower stops
            // with the first opening's place, never taking a reading of the second.
            mpv.load(&url, 0.0, true, &quiet).expect("second load");
            follower.join().unwrap()
        });
        let (left_at, ended) = follower.expect("the first opening played");
        assert!(left_at >= 2000.0 && !ended, "{left_at}");
        mpv.load(&url, 2000.0, true, &quiet).expect("third load");
        let wait = |want: &str| {
            let started = Instant::now();
            loop {
                let reading = mpv.observe();
                if reading.state == want {
                    return reading;
                }
                assert!(started.elapsed() < Duration::from_secs(20), "waiting for {want}, last {reading:?}");
                std::thread::sleep(Duration::from_millis(100));
            }
        };
        let playing = wait("playing");
        assert!(playing.position_ms >= 1900.0 && playing.duration_ms > 5000.0, "{playing:?}");
        let title = mpv.with(false, &[], |running| Mpv::request(running, json!(["get_property", "media-title"]))).unwrap();
        assert_eq!(title, json!("Portico"), "the media controls show the app, not the address");
        mpv.command("pause", 0.0).unwrap();
        wait("paused");
        mpv.command("seek", playing.duration_ms - 500.0).unwrap();
        mpv.command("play", 0.0).unwrap();
        wait("ended");
        mpv.quit();
        assert_eq!(mpv.observe().state, "idle");
    }
}
