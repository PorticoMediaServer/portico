//! What the app itself failed on, kept in one small file beside the app's data. A panic in here has
//! nowhere else to show: a release build on Windows has no console, and the page is often gone.
//! The page is told once when the last one happened (`Earlier`), so the app log can say so; the text
//! stays on this computer.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const FILE: &str = "crash.log";
/// Older failures make way for newer ones past this size.
const MOST_BYTES: u64 = 64 << 10;

fn note(path: &Path, at_ms: u128, what: &str) {
    let long = std::fs::metadata(path).is_ok_and(|file| file.len() > MOST_BYTES);
    let Ok(mut file) = crate::downloads::open_regular_write(path, !long, long) else { return };
    let _ = writeln!(file, "{at_ms} portico-desktop {} {}", env!("CARGO_PKG_VERSION"), what.replace(['\n', '\r'], " "));
    let _ = file.sync_all();
}

/// Writes every panic from here on to `path`, then lets it carry on as it would have.
pub fn keep_in(path: PathBuf) {
    if let Some(folder) = path.parent() {
        let _ = std::fs::create_dir_all(folder);
    }
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        let at_ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis());
        let thread = std::thread::current();
        note(&path, at_ms, &format!("thread '{}' {panic}", thread.name().unwrap_or("unnamed")));
        before(panic);
    }));
}

/// When the app last failed before this start, in milliseconds since 1970; told once.
#[derive(Default)]
pub struct Earlier(std::sync::Mutex<Option<u64>>);

impl Earlier {
    /// Sets aside what earlier runs wrote (`crash.log.1`, replacing an older one), so that no
    /// later start tells of the same failure again.
    pub fn set_aside(path: &Path) -> Self {
        let at = last(path);
        if at.is_some() {
            let _ = std::fs::rename(path, path.with_extension("log.1"));
        }
        Self(std::sync::Mutex::new(at))
    }
    pub fn take(&self) -> Option<u64> {
        self.0.lock().ok()?.take()
    }
}

fn last(path: &Path) -> Option<u64> {
    let text = std::fs::read_to_string(path).ok()?;
    text.lines().rev().find_map(|line| line.split(' ').next()?.parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_is_one_line_with_its_time_and_the_file_stays_small() {
        let path = std::env::temp_dir().join(format!("portico-crash-{}.log", std::process::id()));
        let _ = std::fs::remove_file(&path);
        assert_eq!(last(&path), None);
        note(&path, 1000, "thread 'main' panicked at src/main.rs:1:1:\nindex out of bounds");
        note(&path, 2000, "again");
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 2, "{text}");
        assert!(text.contains("src/main.rs:1:1: index out of bounds"), "{text}");
        assert_eq!(last(&path), Some(2000));
        note(&path, 3000, &"x".repeat(MOST_BYTES as usize + 1));
        note(&path, 4000, "after a long one");
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 1);
        let earlier = Earlier::set_aside(&path);
        assert_eq!((earlier.take(), earlier.take()), (Some(4000), None), "told once");
        assert_eq!(Earlier::set_aside(&path).take(), None, "and not again by the next start");
        std::fs::remove_file(path.with_extension("log.1")).unwrap();
    }
}
