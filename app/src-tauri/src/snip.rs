// Screen snips (SumatraPDF's screenshot hotkey): Windows' own snipping UI
// (ms-screenclip:) puts the region on the clipboard; we wait for it, save it
// as a PNG in Pictures\SugotraPDF and return its path to open.

#[cfg(windows)]
static SNIPPING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
struct SnipGuard;
#[cfg(windows)]
impl Drop for SnipGuard {
    fn drop(&mut self) {
        SNIPPING.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(windows)]
fn explorer_exe() -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(|r| std::path::PathBuf::from(r).join("explorer.exe"))
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows\explorer.exe"))
}

#[cfg(windows)]
pub async fn snip(pictures: std::path::PathBuf) -> Result<Option<String>, String> {
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;

    if SNIPPING.swap(true, Ordering::SeqCst) {
        return Err("snip:busy".into());
    }
    let _guard = SnipGuard;

    let before = unsafe { GetClipboardSequenceNumber() };
    std::process::Command::new(explorer_exe())
        .arg("ms-screenclip:")
        .spawn()
        .map_err(|e| {
            crate::log::line(&format!("snip launch: {e}"));
            "snip:launch_failed".to_string()
        })?;
    // the user picks a region, or cancels (then nothing arrives)
    let start = Instant::now();
    while unsafe { GetClipboardSequenceNumber() } == before {
        if start.elapsed() > Duration::from_secs(60) {
            return Ok(None);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    // the clipboard may be written in steps: give the image a moment
    let mut img = None;
    for _ in 0..10 {
        if let Ok(i) = arboard::Clipboard::new().and_then(|mut c| c.get_image()) {
            img = Some(i);
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let Some(img) = img else { return Ok(None) };

    let dir = pictures.join("SugotraPDF");
    std::fs::create_dir_all(&dir).map_err(|e| {
        crate::log::line(&format!("snip mkdir: {e}"));
        "snip:write_failed".to_string()
    })?;
    let name = format!("Screenshot {}.png", chrono_like_now());
    let path = dir.join(name);
    let file = std::fs::File::create(&path).map_err(|e| {
        crate::log::line(&format!("snip create: {e}"));
        "snip:write_failed".to_string()
    })?;
    let mut enc = png::Encoder::new(
        std::io::BufWriter::new(file),
        img.width as u32,
        img.height as u32,
    );
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header()
        .and_then(|mut w| w.write_image_data(&img.bytes))
        .map_err(|e| {
            crate::log::line(&format!("snip png: {e}"));
            "snip:write_failed".to_string()
        })?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg(not(windows))]
pub async fn snip(_pictures: std::path::PathBuf) -> Result<Option<String>, String> {
    Err("snip:windows_only".into())
}

// local time as 2026-11-29 153012, for file names
#[cfg(windows)]
fn chrono_like_now() -> String {
    use windows_sys::Win32::System::SystemInformation::GetLocalTime;
    let mut t = unsafe { std::mem::zeroed() };
    unsafe { GetLocalTime(&mut t) };
    format!(
        "{:04}-{:02}-{:02} {:02}{:02}{:02}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
    )
}
