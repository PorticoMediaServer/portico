//! mpv in its own window, for the presentations the server plans for mpv (playback rule 15 as
//! ruled 18 Nov: only where it saves converting or a burn). mpv draws HDR and passes surround
//! through itself, which a picture inside the page cannot. The app starts mpv when first needed,
//! idle, and drives it over mpv's JSON IPC, one request at a time.
use serde::Serialize;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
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
#[derive(Default)]
pub struct Mpv {
    running: Mutex<Option<Running>>,
    opening: AtomicU64,
    wake: (Mutex<u64>, Condvar),
    final_reading: Mutex<Option<(u64, f64, bool)>>,
}

/// What the player screen needs to follow mpv.
#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    /// `idle` (nothing loaded or the window was closed), `loading`, `playing`, `paused`,
    /// `buffering` or `ended`.
    pub state: &'static str,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub rate: f64,
    pub volume: f64,
    pub muted: bool,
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

/// Batch all state property reads into a single pipelined IPC write/drain instead of 9 serial RTTs.
/// Propagates IPC errors so callers can reap a hung or closed mpv child rather than reporting `loading`.
fn read_state(running: &mut Running) -> Result<Reading, String> {
    const PROPS: [&str; 9] = [
        "idle-active",
        "time-pos",
        "eof-reached",
        "paused-for-cache",
        "pause",
        "duration",
        "speed",
        "volume",
        "mute",
    ];
    let commands: Vec<Value> = PROPS.iter().map(|name| json!(["get_property", name])).collect();
    let values = Mpv::request_batch(running, &commands, IPC_TIMEOUT)?;
    let flag = |idx: usize| values.get(idx).and_then(|v| v.as_ref()).and_then(Value::as_bool).unwrap_or(false);
    let number = |idx: usize| values.get(idx).and_then(|v| v.as_ref()).and_then(Value::as_f64);
    let idle = flag(0);
    let position = number(1);
    Ok(Reading {
        state: if idle {
            "idle"
        } else if flag(2) {
            "ended"
        } else if position.is_none() {
            "loading"
        } else if flag(3) {
            "buffering"
        } else if flag(4) {
            "paused"
        } else {
            "playing"
        },
        position_ms: position.unwrap_or(0.0) * 1000.0,
        duration_ms: number(5).unwrap_or(0.0) * 1000.0,
        rate: number(6).unwrap_or(1.0),
        volume: number(7).unwrap_or(100.0),
        muted: flag(8),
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

/// Validates an optional S/PDIF/HDMI bitstream passthrough codec list.
fn sanitize_spdif_codecs(raw: &str) -> Option<String> {
    const ALLOWED: &[&str] = &["ac3", "eac3", "dts", "dts-hd", "truehd"];
    let codecs: Vec<String> = raw
        .split(',')
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| ALLOWED.contains(&token.as_str()))
        .collect();
    if codecs.is_empty() { None } else { Some(codecs.join(",")) }
}

impl Mpv {
    fn notify_followers(&self) {
        if let Ok(mut seq) = self.wake.0.lock() {
            *seq = seq.wrapping_add(1);
            self.wake.1.notify_all();
        }
    }

    fn start_args(address: &str, extra: &[&str]) -> Vec<String> {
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
        let spdif_env = std::env::var("PORTICO_MPV_AUDIO_SPDIF").ok();
        let exclusive_env = std::env::var("PORTICO_MPV_AUDIO_EXCLUSIVE").ok();
        let (spdif_clean, options) = audio_options_from(spdif_env.as_deref(), exclusive_env.as_deref());
        if let Some(clean) = spdif_clean {
            args.push(format!("--audio-spdif={clean}"));
        }
        if options.audio_exclusive {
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

    fn start(extra: &[&str]) -> Result<Running, String> {
        let (address, folder) = ipc_address()?;
        let mut cmd = command(&binary());
        cmd.args(Self::start_args(&address, extra))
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
                return Ok(Running { child, writer, reader: BufReader::new(reader), next: 0, folder });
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

    /// One command and its answer with bounded timeout. Unsolicited events mpv sends meanwhile are skipped.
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
            let Some(req_id) = value.get("request_id").and_then(Value::as_u64) else { continue };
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
        if held.as_mut().is_some_and(|running| running.child.try_wait().ok().flatten().is_some()) {
            *held = None;
        }
        let running = match held.as_mut() {
            Some(running) => running,
            None => {
                if !start {
                    return Err("mpv_closed".into());
                }
                held.insert(Self::start(extra)?)
            }
        };
        let result = run(running);
        if result.as_ref().err().is_some_and(|error| error == "mpv_closed") {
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

    /// Opens the presentation at `start_ms`, playing or paused, with optional title and fullscreen state.
    #[cfg(test)]
    pub fn load(&self, url: &str, start_ms: f64, autoplay: bool, extra: &[&str]) -> Result<(), String> {
        self.load_with_options(url, start_ms, autoplay, None, None, extra)
    }

    pub fn load_with_options(
        &self,
        url: &str,
        start_ms: f64,
        autoplay: bool,
        title: Option<&str>,
        fullscreen: Option<bool>,
        extra: &[&str],
    ) -> Result<(), String> {
        let url = media_url(url)?;
        let start_secs = if start_ms.is_finite() { start_ms.max(0.0) / 1000.0 } else { 0.0 };
        self.opened();
        self.with(true, extra, |running| {
            // `start`, `pause`, `chapters-file`, title and optional fullscreen are set before `loadfile`.
            Self::request(running, json!(["set_property", "start", format!("{start_secs:.3}")]))?;
            Self::request(running, json!(["set_property", "pause", !autoplay]))?;
            let _ = Self::request(running, json!(["set_property", "chapters-file", ""]));
            Self::apply_title(running, title);
            if let Some(fs) = fullscreen {
                let _ = Self::request(running, json!(["set_property", "fullscreen", fs]));
            }
            Self::request(running, json!(["loadfile", url, "replace"]))?;
            Ok(())
        })
    }

    /// Opens a downloaded title's own files (the download store gives the paths; never the page),
    /// its parts in order, at `start_ms`.
    /// Answers which opening this is ([`Mpv::opening`] moves on when anything else is opened).
    /// `subtitles` are the download's own subtitle files with their languages, offered (not
    /// chosen) beside the file's own once it is open; they belong to that file alone.
    #[cfg(test)]
    pub fn load_files(
        &self,
        files: &[std::path::PathBuf],
        subtitles: &[(std::path::PathBuf, String)],
        start_ms: f64,
        extra: &[&str],
    ) -> Result<u64, String> {
        self.load_files_with_title(files, subtitles, start_ms, None, None, extra)
    }

    pub fn load_files_with_title(
        &self,
        files: &[std::path::PathBuf],
        subtitles: &[(std::path::PathBuf, String)],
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
        let start_secs = if start_ms.is_finite() { start_ms.max(0.0) / 1000.0 } else { 0.0 };
        let opening = self.opened();
        self.with(true, extra, |running| {
            Self::request(running, json!(["set_property", "start", format!("{start_secs:.3}")]))?;
            Self::request(running, json!(["set_property", "pause", false]))?;
            let _ = Self::request(running, json!(["set_property", "chapters-file", chapters_str]));
            Self::apply_title(running, title);
            Self::request(running, json!(["loadfile", first_str, "replace"]))?;
            for part in &rest_strs {
                Self::request(running, json!(["loadfile", part, "append"]))?;
            }
            if !subtitle_strs.is_empty() {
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
            if reading.state == "idle" || self.opening.load(Ordering::SeqCst) != opening {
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
                    std::env::var("PORTICO_MPV_AUDIO_SPDIF")
                        .ok()
                        .and_then(|raw| sanitize_spdif_codecs(&raw))
                        .unwrap_or_else(|| "ac3,eac3,dts,dts-hd,truehd".to_owned())
                } else {
                    String::new()
                };
                json!(["set_property", "audio-spdif", codecs])
            }
            "audio-exclusive" => json!(["set_property", "audio-exclusive", value != 0.0]),
            "stop" => json!(["stop"]),
            _ => return Err("invalid_command".into()),
        };
        match self.with(false, &[], |running| Self::request(running, command).map(|_| ())) {
            // Pausing or stopping a closed window is already done.
            Err(error) if error == "mpv_closed" && matches!(action, "pause" | "stop") => Ok(()),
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
        self.with(false, &[], read_state)
            .unwrap_or(Reading { state: "idle", rate: 1.0, volume: 100.0, ..Reading::default() })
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
        let mut running = Running { child, writer, reader: BufReader::new(reader), next: 0, folder: Some(dir.clone()) };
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
            mpv.load_files_with_title(&[bad_path], &[], 0.0, None, None, &[]),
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
        });
        // Drop the peer so read immediately sees EOF (hung/broken IPC).
        drop(_peer);
        let reading = mpv.observe();
        assert_eq!(reading.state, "idle", "broken IPC must report idle, never stuck loading");
        assert!(mpv.running.lock().unwrap().is_none(), "broken Running instance dropped");
        assert!(!dir.exists(), "socket folder removed when hung child reaped");
        assert_ne!(unsafe { libc::kill(pid as libc::pid_t, 0) }, 0, "hung child reaped on observe error");
    }

    #[cfg(unix)]
    #[test]
    fn chapters_file_is_managed_via_ipc_and_cleared_for_subsequent_stream() {
        use std::os::unix::net::UnixListener;
        let (sock, folder) = ipc_address().unwrap();
        let dir = folder.unwrap();
        let listener = UnixListener::bind(&sock).unwrap();
        let recorded = std::sync::Arc::new(Mutex::new(Vec::<Value>::new()));
        let rec_srv = recorded.clone();
        let srv = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Ok(req) = serde_json::from_str::<Value>(&line) {
                    let id = req["request_id"].as_u64().unwrap_or(0);
                    rec_srv.lock().unwrap().push(req["command"].clone());
                    let resp = json!({"request_id": id, "error": "success", "data": null}).to_string() + "\n";
                    let _ = stream.write_all(resp.as_bytes());
                }
                line.clear();
            }
        });
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        let (writer, reader) = connect(&sock).unwrap();
        let mpv = Mpv::default();
        *mpv.running.lock().unwrap() = Some(Running {
            child,
            writer,
            reader: BufReader::new(reader),
            next: 0,
            folder: Some(dir),
        });
        let chapters = std::path::Path::new("/tmp/test-chapters.ffmeta");
        mpv.load_files_with_title(&[std::path::PathBuf::from("/tmp/1.mkv")], &[], 0.0, Some("Film"), Some(chapters), &[])
            .unwrap();
        mpv.load_with_options("https://server.example/v1/media/g/file/1", 0.0, true, Some("Stream"), None, &[])
            .unwrap();
        mpv.quit();
        let _ = srv.join();
        let cmds = recorded.lock().unwrap();
        let chapter_sets: Vec<&Value> = cmds
            .iter()
            .filter(|c| c.get(0) == Some(&json!("set_property")) && c.get(1) == Some(&json!("chapters-file")))
            .collect();
        assert_eq!(chapter_sets.len(), 2);
        assert_eq!(chapter_sets[0], &json!(["set_property", "chapters-file", "/tmp/test-chapters.ffmeta"]));
        assert_eq!(chapter_sets[1], &json!(["set_property", "chapters-file", ""]));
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
