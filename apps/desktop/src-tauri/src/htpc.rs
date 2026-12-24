//! Persistent HTPC / 10-foot mode and HDMI audio passthrough preferences for Portico Desktop.
//!
//! Preferences are stored in `htpc.json` inside the application local data directory using an
//! atomic, symlink-safe write. Launching with `--htpc` or `PORTICO_HTPC=1` activates HTPC mode
//! automatically for living-room and handheld gaming sessions.
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::mpv::{self, AudioOptions};

const PREFS_FILE: &str = "htpc.json";
const MAX_PREFS_BYTES: u64 = 64 * 1024;

/// Default bitstream codecs enabled when HDMI audio passthrough is turned on.
pub fn default_passthrough_codecs() -> Vec<String> {
    mpv::ALLOWED_PASSTHROUGH_CODECS
        .iter()
        .map(|codec| (*codec).to_owned())
        .collect()
}

fn default_true() -> bool {
    true
}

/// Persisted HTPC display and HDMI audio passthrough preferences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtpcPrefs {
    #[serde(default)]
    pub htpc_mode: bool,
    #[serde(default = "default_true")]
    pub start_fullscreen: bool,
    #[serde(default)]
    pub audio_passthrough: bool,
    #[serde(default = "default_passthrough_codecs")]
    pub passthrough_codecs: Vec<String>,
    #[serde(default)]
    pub audio_exclusive: bool,
}

impl Default for HtpcPrefs {
    fn default() -> Self {
        Self {
            htpc_mode: false,
            start_fullscreen: true,
            audio_passthrough: false,
            passthrough_codecs: default_passthrough_codecs(),
            audio_exclusive: false,
        }
    }
}

impl HtpcPrefs {
    /// Normalizes codec names against the explicit mpv bitstream allowlist.
    pub fn sanitized(mut self) -> Self {
        self.passthrough_codecs = mpv::sanitize_passthrough_codecs(&self.passthrough_codecs);
        self
    }

    /// Projects persisted preferences into mpv's audio output configuration.
    pub fn to_audio_options(&self) -> AudioOptions {
        let codecs = mpv::sanitize_passthrough_codecs(&self.passthrough_codecs);
        AudioOptions {
            passthrough: self.audio_passthrough && !codecs.is_empty(),
            passthrough_codecs: if self.audio_passthrough { codecs } else { Vec::new() },
            audio_exclusive: self.audio_exclusive,
        }
    }
}

/// Partial update payload accepted by `desktop_htpc_set_prefs`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HtpcPrefsPatch {
    pub htpc_mode: Option<bool>,
    pub start_fullscreen: Option<bool>,
    pub audio_passthrough: Option<bool>,
    pub passthrough_codecs: Option<Vec<String>>,
    pub audio_exclusive: Option<bool>,
}

fn parse_truthy(raw: Option<&str>) -> bool {
    raw.is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// Returns true when CLI arguments request HTPC mode (`--htpc`, `--htpc=1`, `--htpc=true`).
/// Arguments after `--` are ignored.
pub fn cli_requests_htpc<S: AsRef<str>>(args: &[S]) -> bool {
    for raw in args {
        let arg = raw.as_ref().trim();
        if arg == "--" {
            break;
        }
        if arg == "--htpc" {
            return true;
        }
        if let Some(value) = arg.strip_prefix("--htpc=")
            && parse_truthy(Some(value))
        {
            return true;
        }
    }
    false
}

/// Returns true when CLI flags or `PORTICO_HTPC` request HTPC mode at launch.
pub fn launch_requests_htpc<S: AsRef<str>>(args: &[S], env_htpc: Option<&str>) -> bool {
    cli_requests_htpc(args) || parse_truthy(env_htpc)
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|_| "storage_unavailable".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn open_regular_read(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(not(unix))]
    {
        let meta = std::fs::symlink_metadata(path)?;
        if !meta.file_type().is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
        }
    }
    let file = opts.open(path)?;
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

fn open_private_new_write(path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW).mode(0o600);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "not a regular file"));
    }
    Ok(file)
}

fn write_atomic_private(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        ensure_private_dir(parent)?;
    }
    static WRITE_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dest.with_file_name(format!(
        ".{}.{}-{seq}.tmp",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("htpc"),
        std::process::id()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut file = open_private_new_write(&tmp)?;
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

fn load_prefs_file(path: &Path) -> Option<HtpcPrefs> {
    let file = open_regular_read(path).ok()?;
    let mut raw = String::new();
    file.take(MAX_PREFS_BYTES + 1).read_to_string(&mut raw).ok()?;
    if raw.len() as u64 > MAX_PREFS_BYTES {
        return None;
    }
    let parsed: HtpcPrefs = serde_json::from_str(&raw).ok()?;
    Some(parsed.sanitized())
}

/// Thread-safe holder for desktop HTPC and audio passthrough preferences.
pub struct HtpcStore {
    data_dir: PathBuf,
    prefs: Mutex<HtpcPrefs>,
}

impl HtpcStore {
    /// Opens preferences from `data_dir/htpc.json`, applying `--htpc`, `PORTICO_HTPC`,
    /// `PORTICO_MPV_AUDIO_SPDIF`, and `PORTICO_MPV_AUDIO_EXCLUSIVE` launch environment defaults.
    pub fn open(data_dir: PathBuf) -> Self {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let env_htpc = std::env::var("PORTICO_HTPC").ok();
        let env_spdif = std::env::var("PORTICO_MPV_AUDIO_SPDIF").ok();
        let env_exclusive = std::env::var("PORTICO_MPV_AUDIO_EXCLUSIVE").ok();
        Self::open_with(
            data_dir,
            &args,
            env_htpc.as_deref(),
            env_spdif.as_deref(),
            env_exclusive.as_deref(),
        )
    }

    pub fn open_with<S: AsRef<str>>(
        data_dir: PathBuf,
        cli_args: &[S],
        env_htpc: Option<&str>,
        env_spdif: Option<&str>,
        env_exclusive: Option<&str>,
    ) -> Self {
        let path = data_dir.join(PREFS_FILE);
        let mut prefs = match load_prefs_file(&path) {
            Some(loaded) => loaded,
            None => {
                let mut defaults = HtpcPrefs::default();
                if let Some(spdif_raw) = env_spdif {
                    let env_codecs = mpv::sanitize_passthrough_codecs(
                        &spdif_raw.split(',').collect::<Vec<_>>(),
                    );
                    if !env_codecs.is_empty() {
                        defaults.audio_passthrough = true;
                        defaults.passthrough_codecs = env_codecs;
                    }
                }
                if parse_truthy(env_exclusive) {
                    defaults.audio_exclusive = true;
                }
                defaults
            }
        };
        if launch_requests_htpc(cli_args, env_htpc) {
            prefs.htpc_mode = true;
        }
        Self {
            data_dir,
            prefs: Mutex::new(prefs),
        }
    }

    pub fn prefs(&self) -> HtpcPrefs {
        self.prefs
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    pub fn audio_options(&self) -> AudioOptions {
        self.prefs().to_audio_options()
    }

    pub fn should_start_fullscreen(&self) -> bool {
        let current = self.prefs();
        current.htpc_mode && current.start_fullscreen
    }

    /// Applies `patch`, persists `htpc.json` atomically, and returns `(previous, next)`.
    pub fn set_prefs(&self, patch: HtpcPrefsPatch) -> Result<(HtpcPrefs, HtpcPrefs), String> {
        let mut guard = self.prefs.lock().map_err(|_| "htpc_unavailable".to_string())?;
        let previous = guard.clone();
        let mut next = previous.clone();
        if let Some(htpc_mode) = patch.htpc_mode {
            next.htpc_mode = htpc_mode;
        }
        if let Some(start_fullscreen) = patch.start_fullscreen {
            next.start_fullscreen = start_fullscreen;
        }
        if let Some(audio_passthrough) = patch.audio_passthrough {
            next.audio_passthrough = audio_passthrough;
        }
        if let Some(passthrough_codecs) = patch.passthrough_codecs {
            next.passthrough_codecs = mpv::sanitize_passthrough_codecs(&passthrough_codecs);
        }
        if let Some(audio_exclusive) = patch.audio_exclusive {
            next.audio_exclusive = audio_exclusive;
        }
        let encoded = serde_json::to_vec_pretty(&next).map_err(|_| "storage_unavailable".to_string())?;
        write_atomic_private(&self.data_dir.join(PREFS_FILE), &encoded)?;
        *guard = next.clone();
        Ok((previous, next))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        use std::hash::{BuildHasher, Hasher};
        let rand = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let dir = std::env::temp_dir().join(format!("portico-htpc-{label}-{rand:016x}"));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn cli_and_env_htpc_detection_parses_flags_strictly() {
        assert!(cli_requests_htpc(&["--htpc"]));
        assert!(cli_requests_htpc(&["--foo", "--htpc=1"]));
        assert!(cli_requests_htpc(&["--htpc=true"]));
        assert!(cli_requests_htpc(&["--htpc=YES"]));
        assert!(!cli_requests_htpc(&["--htpc=0"]));
        assert!(!cli_requests_htpc(&["--htpc=false"]));
        assert!(!cli_requests_htpc(&["--", "--htpc"]));
        assert!(!cli_requests_htpc(&["--other"]));

        assert!(launch_requests_htpc::<&str>(&[], Some("1")));
        assert!(launch_requests_htpc::<&str>(&[], Some("true")));
        assert!(launch_requests_htpc::<&str>(&[], Some("yes")));
        assert!(!launch_requests_htpc::<&str>(&[], Some("0")));
        assert!(!launch_requests_htpc::<&str>(&[], None));
    }

    #[test]
    fn store_persists_prefs_atomically_and_sanitizes_codecs() {
        let dir = temp_dir("persist");
        let store = HtpcStore::open_with::<&str>(dir.clone(), &[], None, None, None);
        assert_eq!(store.prefs(), HtpcPrefs::default());
        assert!(!store.should_start_fullscreen());

        let (prev, next) = store
            .set_prefs(HtpcPrefsPatch {
                htpc_mode: Some(true),
                start_fullscreen: Some(true),
                audio_passthrough: Some(true),
                passthrough_codecs: Some(vec![
                    "AC3".into(),
                    "truehd".into(),
                    "ac3".into(),
                    "eac3;rm -rf /".into(),
                    "dts-hd".into(),
                ]),
                audio_exclusive: Some(true),
            })
            .unwrap();
        assert!(!prev.htpc_mode);
        assert!(next.htpc_mode);
        assert!(next.audio_passthrough);
        assert!(next.audio_exclusive);
        assert_eq!(next.passthrough_codecs, vec!["ac3", "truehd", "dts-hd"]);
        assert!(store.should_start_fullscreen());

        // Reloading from disk recovers the exact persisted preferences with no stray temp files.
        let reloaded = HtpcStore::open_with::<&str>(dir.clone(), &[], None, None, None);
        assert_eq!(reloaded.prefs(), next);
        let entries: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(entries, vec![std::ffi::OsString::from("htpc.json")]);

        // Toggling passthrough off clears active mpv audio options while preserving codec selection.
        let (_, disabled) = reloaded
            .set_prefs(HtpcPrefsPatch {
                audio_passthrough: Some(false),
                ..HtpcPrefsPatch::default()
            })
            .unwrap();
        assert_eq!(disabled.passthrough_codecs, vec!["ac3", "truehd", "dts-hd"]);
        assert_eq!(
            reloaded.audio_options(),
            AudioOptions {
                passthrough: false,
                passthrough_codecs: vec![],
                audio_exclusive: true,
            }
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_htpc_flag_auto_enables_htpc_mode_and_env_seeds_first_run_audio() {
        let dir = temp_dir("launch");
        let store = HtpcStore::open_with(
            dir.clone(),
            &["--htpc"],
            None,
            Some("ac3, dts-hd, bogus"),
            Some("1"),
        );
        let prefs = store.prefs();
        assert!(prefs.htpc_mode);
        assert!(prefs.start_fullscreen);
        assert!(prefs.audio_passthrough);
        assert!(prefs.audio_exclusive);
        assert_eq!(prefs.passthrough_codecs, vec!["ac3", "dts-hd"]);
        assert!(store.should_start_fullscreen());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_htpc_json_falls_back_to_safe_defaults() {
        let dir = temp_dir("corrupt");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(PREFS_FILE), "{not-valid-json").unwrap();
        let store = HtpcStore::open_with::<&str>(dir.clone(), &[], None, None, None);
        assert_eq!(store.prefs(), HtpcPrefs::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
