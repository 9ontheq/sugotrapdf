// A small log file for diagnosing crashes on users' machines:
//   Windows: %LOCALAPPDATA%\SugotraPDF\sugotra.log
//   else:    ~/.local/state/sugotrapdf/sugotra.log
// Each run starts a fresh file (the previous one is kept as sugotra.prev.log).
// Lines are appended and flushed one by one, so the last line before a crash
// survives it. The C++ side writes its crash line to the same file.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Instant;

static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
static START: OnceLock<Instant> = OnceLock::new();

fn log_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        return std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("SugotraPDF"));
    }
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))?;
    Some(base.join("sugotrapdf"))
}

pub fn path() -> Option<&'static PathBuf> {
    PATH.get().and_then(|p| p.as_ref())
}

// starts the log: rotates the old one, writes the header, hooks panics
pub fn init() {
    START.get_or_init(Instant::now);
    let path = log_dir().and_then(|dir| {
        fs::create_dir_all(&dir).ok()?;
        let p = dir.join("sugotra.log");
        let _ = fs::rename(&p, dir.join("sugotra.prev.log"));
        Some(p)
    });
    let _ = PATH.set(path);

    line(&format!(
        "start: SugotraPDF {} ({} {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    ));

    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        line(&format!("panic in thread {thread}: {info}"));
        line(&format!("{}", std::backtrace::Backtrace::force_capture()));
        default(info);
    }));
}

pub fn line(msg: &str) {
    let Some(p) = path() else { return };
    let ms = START.get().map(|s| s.elapsed().as_millis()).unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(p) {
        let _ = writeln!(f, "[{ms:>7} ms] {msg}");
    }
}
