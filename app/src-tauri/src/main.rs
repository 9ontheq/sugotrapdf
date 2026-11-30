// SugotraPDF on Tauri. The web UI (app/src) talks to the engines through:
//   - commands: open_doc, close_doc, get_toc, initial_cli
//   - the `sp` URI scheme: GET sp://localhost/tile?doc=&page=&zoom=&x=&y=&w=&h=&rot=
//     returns [u32 LE width][u32 LE height][RGBA8 pixels]
//   - GET sp://localhost/cover?path=<url-encoded>&w=<px>: page 1 of any file,
//     same format

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod core;
mod dde;
mod ffi;
mod log;
#[cfg(windows)]
mod print_modern;
#[cfg(windows)]
mod print_win;
mod snip;
mod store;
mod sumatra_import;
mod sysmenu;
mod tex;
mod translate;

use futures_util::StreamExt;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Emitter, Manager, State, UriSchemeResponder, WebviewWindow};
use zeroize::Zeroize;

use crate::core::{AnnotOp, Core, DocInfo, ExportOp, SelOp, SyncOp, Tile, TileReq};

const TILE_HEADER_LEN: usize = 8;
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn http_client(allow_private: bool) -> Result<reqwest::Client, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        let u = attempt.url();
        if u.scheme() != "https" && u.scheme() != "http" {
            return attempt.error("disallowed redirect scheme");
        }
        if !allow_private && is_disallowed_host(u) {
            return attempt.error("disallowed redirect host");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .redirect(policy)
        .user_agent(concat!("SugotraPDF/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

fn is_disallowed_host(u: &url::Url) -> bool {
    match u.host() {
        Some(url::Host::Domain(d)) => {
            let low = d.to_ascii_lowercase();
            low == "localhost" || low.ends_with(".localhost") || low == "metadata.google.internal"
        }
        Some(url::Host::Ipv4(ip)) => {
            ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_private()
                || ip.octets() == [169, 254, 169, 254]
        }
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || (ip.segments()[0] & 0xfe00) == 0xfc00
                || (ip.segments()[0] & 0xffc0) == 0xfe80
        }
        None => true,
    }
}

fn read_policy_value() -> serde_json::Value {
    // Prefer read-only system-wide policy path over exe-adjacent policy.json
    let mut candidates = Vec::new();
    #[cfg(windows)]
    if let Some(pd) = std::env::var_os("ProgramData") {
        candidates.push(
            std::path::PathBuf::from(pd)
                .join("SugotraPDF")
                .join("policy.json"),
        );
    }
    #[cfg(not(windows))]
    candidates.push(std::path::PathBuf::from("/etc/sugotrapdf/policy.json"));
    if let Some(p) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("policy.json")))
    {
        candidates.push(p);
    }
    for path in candidates {
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                return val;
            }
        }
    }
    serde_json::Value::Null
}

fn policy_blocks(feature: &str) -> bool {
    let val = read_policy_value();
    let Some(list) = val.get("disable").and_then(|v| v.as_array()) else {
        return false;
    };
    list.iter()
        .filter_map(|v| v.as_str())
        .any(|d| feature == d || feature.starts_with(&format!("{d}.")))
}

#[tauri::command]
async fn open_doc(
    core: State<'_, Core>,
    path: String,
    password: Option<String>,
) -> Result<DocInfo, String> {
    core.open(path, password).await
}

#[tauri::command]
async fn get_links(core: State<'_, Core>, id: u32, page: i32) -> Result<String, String> {
    core.links(id, page).await
}

#[tauri::command]
async fn selection(core: State<'_, Core>, id: u32, op: SelOp) -> Result<String, String> {
    core.sel(id, op).await
}

// search results arrive as "find" events: {tag, json, done}. The UI picks
// the tag, so it knows its events even before this command returns.
#[derive(Clone, serde::Serialize)]
struct FindEvent {
    tag: u32,
    json: String,
    done: bool,
}

#[tauri::command]
fn find_start(
    window: WebviewWindow,
    core: State<'_, Core>,
    id: u32,
    text: String,
    flags: i32,
    tag: u32,
) {
    let label = window.label().to_string();
    core.search(label, id, text, flags, move |_gen, json, done| {
        let _ = window.emit("find", FindEvent { tag, json, done });
    });
}

#[tauri::command]
fn find_cancel(window: WebviewWindow, core: State<'_, Core>) {
    core.cancel_search(window.label());
}

#[tauri::command]
async fn close_doc(core: State<'_, Core>, id: u32) -> Result<(), String> {
    core.close(id).await;
    Ok(())
}

#[tauri::command]
async fn get_toc(core: State<'_, Core>, id: u32) -> Result<String, String> {
    core.toc(id).await
}

#[tauri::command]
async fn annot(core: State<'_, Core>, id: u32, op: AnnotOp) -> Result<String, String> {
    core.annot(id, op).await
}

#[tauri::command]
async fn write_pages(
    core: State<'_, Core>,
    srcs: Vec<(String, Option<String>)>,
    pages: Vec<[i32; 3]>,
    dest: String,
    close: Vec<u32>,
) -> Result<(), String> {
    core.write_pages(srcs, pages, dest, close).await
}

// an image the reader picked (a signature), at most 10 MB
#[tauri::command]
fn read_image(path: String) -> Result<Vec<u8>, String> {
    const MAX: u64 = 10 << 20;
    let ext = std::path::Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !["png", "jpg", "jpeg", "webp", "bmp"].contains(&ext.as_str()) {
        return Err("not an image".into());
    }
    let len = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if len > MAX {
        return Err("too large".into());
    }
    std::fs::read(&path).map_err(|e| e.to_string())
}

#[tauri::command]
async fn content_box(core: State<'_, Core>, id: u32, page: i32) -> Result<[f32; 4], String> {
    core.content_box(id, page).await
}

#[tauri::command]
async fn doc_props(core: State<'_, Core>, id: u32) -> Result<String, String> {
    core.props(id).await
}

// modification time (ms since epoch) and size of a file, to notice changes
#[tauri::command]
fn file_stamp(path: String) -> Option<(u64, u64)> {
    let m = std::fs::metadata(&path).ok()?;
    let t = m
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some((t.as_millis() as u64, m.len()))
}

// extensions the engines open, for stepping through a folder
const DOC_EXTS: &[&str] = &[
    "pdf", "xps", "oxps", "epub", "mobi", "azw", "azw3", "fb2", "fb2z", "fbz", "djvu", "djv",
    "cbz", "cbr", "cb7", "cbt", "chm", "ofd", "png", "jpg", "jpeg", "gif", "webp", "tif", "tiff",
    "bmp", "avif", "heic", "jxl", "svg", "md", "txt", "ps", "eps",
];

// the documents in path's folder, sorted the way Explorer sorts names
// ("2.pdf" before "10.pdf"), including path itself
#[tauri::command]
fn folder_docs(path: String) -> Vec<String> {
    let Some(dir) = std::path::Path::new(&path).parent() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<String> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .filter(|p| {
            p.extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| DOC_EXTS.contains(&x.to_ascii_lowercase().as_str()))
        })
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    out.sort_by(|a, b| natural_cmp(&a.to_lowercase(), &b.to_lowercase()));
    out
}

// compares runs of digits by value: "page2" < "page10"
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let take = |it: &mut std::iter::Peekable<std::str::Chars>| {
                    let mut n = String::new();
                    while let Some(c) = it.peek().copied().filter(|c| c.is_ascii_digit()) {
                        n.push(c);
                        it.next();
                    }
                    n.trim_start_matches('0').to_string()
                };
                let (na, nb) = (take(&mut a), take(&mut b));
                let o = na.len().cmp(&nb.len()).then(na.cmp(&nb));
                if o != std::cmp::Ordering::Equal {
                    return o;
                }
            }
            (Some(x), Some(y)) => {
                if x != y {
                    return x.cmp(&y);
                }
                a.next();
                b.next();
            }
        }
    }
}

// what this launch's arguments ask for (files, -page, -forward-search, …)
#[tauri::command]
fn initial_cli() -> tex::Cli {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    tex::parse_args(&args, &cwd)
}

#[tauri::command]
async fn export(
    core: State<'_, Core>,
    op: ExportOp,
    dest: String,
    close: Vec<u32>,
) -> Result<(), String> {
    if policy_blocks("doc.export") || policy_blocks("export") {
        return Err("policy:disabled".into());
    }
    core.export(op, dest, close).await
}

// Tesseract's language data for OCR (tessdata_fast pinned to release tag 4.1.0),
// fetched via rustls reqwest with streaming size cap & SHA-256 logging.
#[tauri::command]
async fn ocr_data(langs: Vec<String>) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Write;
    if policy_blocks("doc.export") || policy_blocks("export") {
        return Err("policy:disabled".into());
    }
    const MAX_TESSDATA_BYTES: usize = 100 * 1024 * 1024;
    let dir = store::data_dir().ok_or("no data folder")?.join("tessdata");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let client = http_client(false)?;
    for lang in langs {
        if lang.is_empty()
            || lang.len() > 24
            || !lang.chars().all(|c| c.is_ascii_lowercase() || c == '_')
        {
            return Err("ocr:bad_lang".into());
        }
        let file = dir.join(format!("{lang}.traineddata"));
        if file.is_file() {
            continue;
        }
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let part = dir.join(format!("{lang}.traineddata.{seq}.part"));
        let url =
            format!("https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/{lang}.traineddata");
        log::line(&format!("ocr: downloading {url}"));
        let resp = client.get(&url).send().await.map_err(|e| {
            log::line(&format!("ocr download error ({lang}): {e}"));
            "ocr:download_failed".to_string()
        })?;
        if !resp.status().is_success() {
            log::line(&format!("ocr download status ({lang}): {}", resp.status()));
            return Err("ocr:download_failed".into());
        }
        let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut total = 0usize;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    drop(out);
                    let _ = std::fs::remove_file(&part);
                    log::line(&format!("ocr stream error ({lang}): {e}"));
                    return Err("ocr:download_failed".into());
                }
            };
            total += bytes.len();
            if total > MAX_TESSDATA_BYTES {
                drop(out);
                let _ = std::fs::remove_file(&part);
                return Err("ocr:download_failed".into());
            }
            hasher.update(&bytes);
            if let Err(e) = out.write_all(&bytes) {
                drop(out);
                let _ = std::fs::remove_file(&part);
                log::line(&format!("ocr write error ({lang}): {e}"));
                return Err("ocr:download_failed".into());
            }
        }
        if total < 1024 {
            drop(out);
            let _ = std::fs::remove_file(&part);
            return Err("ocr:download_failed".into());
        }
        drop(out);
        let digest = hasher.finalize();
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        log::line(&format!("ocr: {lang}.traineddata ({total} B) sha256={hex}"));
        std::fs::rename(&part, &file).map_err(|e| e.to_string())?;
    }
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
async fn page_text(core: State<'_, Core>, id: u32, page: i32) -> Result<String, String> {
    core.page_text(id, page).await
}

// pages from..=to as plain text, each under a "--- p.N ---" line (for AI)
#[tauri::command]
async fn doc_text(core: State<'_, Core>, id: u32, from: i32, to: i32) -> Result<String, String> {
    let mut out = String::new();
    for p in from..=to {
        let raw = core.page_text(id, p).await?;
        let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let t = v["t"].as_str().unwrap_or("").trim();
        out.push_str(&format!("--- p.{p} ---\n{t}\n\n"));
    }
    Ok(out)
}

// the claude command (Claude Code), wherever it's installed: claude.exe, or
// the npm shim claude.cmd that only cmd.exe can run
fn claude_command() -> Option<std::process::Command> {
    let path = std::env::var_os("PATH")?;
    let names: &[&str] = if cfg!(windows) {
        &["claude.exe", "claude.cmd"]
    } else {
        &["claude"]
    };
    for dir in std::env::split_paths(&path) {
        for n in names {
            let p = dir.join(n);
            if !p.is_file() {
                continue;
            }
            if n.ends_with(".cmd") {
                // Reject paths containing cmd.exe shell metacharacters
                let ps = p.to_string_lossy();
                if ps
                    .chars()
                    .any(|c| matches!(c, '&' | '|' | '<' | '>' | '^' | '%' | '!' | '"'))
                {
                    continue;
                }
                let cmd_exe = std::env::var_os("SystemRoot")
                    .map(|r| std::path::PathBuf::from(r).join(r"System32\cmd.exe"))
                    .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe"));
                let mut c = std::process::Command::new(cmd_exe);
                c.arg("/C").arg(&p);
                return Some(c);
            }
            return Some(std::process::Command::new(p));
        }
    }
    None
}

#[tauri::command]
fn claude_code_available() -> bool {
    !policy_blocks("ai") && claude_command().is_some()
}

// One answer from Claude Code: pure text-completion mode with ALL local tools
// disabled (--tools "") so untrusted PDF text cannot trigger tool execution.
#[tauri::command]
async fn claude_code_ask(system: Option<String>, prompt: String) -> Result<String, String> {
    use std::io::Write;
    if policy_blocks("ai") {
        return Err("ai:policy_disabled".into());
    }
    let mut cmd = claude_command().ok_or("ai:claude_not_found")?;
    cmd.args(["-p", "--output-format", "text", "--tools", ""])
        .current_dir(std::env::temp_dir())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(sys) = system.filter(|s| !s.is_empty()) {
        cmd.arg("--system-prompt").arg(sys);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut child = cmd.spawn().map_err(|e| {
            log::line(&format!("claude spawn: {e}"));
            "ai:claude_failed".to_string()
        })?;
        child
            .stdin
            .take()
            .ok_or_else(|| "ai:claude_failed".to_string())?
            .write_all(prompt.as_bytes())
            .map_err(|e| {
                log::line(&format!("claude stdin: {e}"));
                "ai:claude_failed".to_string()
            })?;
        let out = child.wait_with_output().map_err(|e| {
            log::line(&format!("claude wait: {e}"));
            "ai:claude_failed".to_string()
        })?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            log::line(&format!("claude failed: {}", err.trim()));
            return Err("ai:claude_failed".to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    })
    .await
    .map_err(|_| "ai:claude_failed".to_string())?
}

// ---- Secure secret store & Rust-side Anthropic streaming proxy ----
// The API key stays in Rust (DPAPI on Windows, 0600 on Unix) and never enters the WebView.

const ANTHROPIC_KEY_NAME: &str = "anthropic_api_key";

#[tauri::command]
fn secret_has(lib: State<'_, store::Library>, key: String) -> bool {
    store::migrate_secret_from_db(&lib, &key);
    store::secret_get(&key).is_some()
}

#[tauri::command]
fn secret_set(lib: State<'_, store::Library>, key: String, value: String) -> Result<(), String> {
    let _ = lib.delete(&key);
    store::secret_set(&key, &value)
}

#[derive(serde::Deserialize)]
struct AiTurn {
    role: String,
    content: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AiChunk {
    req_id: u32,
    delta: String,
}

async fn run_anthropic_stream(
    client: &reqwest::Client,
    window: &WebviewWindow,
    req_id: u32,
    api_key: &str,
    model: &str,
    system: &str,
    doc_text: &str,
    messages: &[AiTurn],
) -> Result<(), (u16, String)> {
    let sys_blocks = serde_json::json!([
        { "type": "text", "text": system },
        { "type": "text", "text": doc_text, "cache_control": { "type": "ephemeral" } }
    ]);
    let msgs: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
        .collect();
    let body = serde_json::json!({
        "model": model,
        "max_tokens": 2048,
        "stream": true,
        "system": sys_blocks,
        "messages": msgs,
    });
    let resp = client
        .post("https://api.anthropic.com/v1/messages")
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            log::line(&format!("anthropic request error: {e}"));
            (0, "ai:network_error".to_string())
        })?;
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        let err_body = resp.text().await.unwrap_or_default();
        log::line(&format!(
            "anthropic HTTP {status}: {}",
            err_body.chars().take(300).collect::<String>()
        ));
        let code = match status {
            401 => "ai:auth_error",
            429 => "ai:rate_limit",
            _ => "ai:api_error",
        };
        return Err((status, code.to_string()));
    }
    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| {
            log::line(&format!("anthropic stream error: {e}"));
            (0, "ai:network_error".to_string())
        })?;
        buf.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(pos) = buf.find('\n') {
            let line = buf[..pos].trim_end_matches('\r').to_string();
            buf.drain(..=pos);
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(ev) = serde_json::from_str::<serde_json::Value>(data) {
                if ev["type"] == "content_block_delta" && ev["delta"]["type"] == "text_delta" {
                    if let Some(delta) = ev["delta"]["text"].as_str() {
                        let _ = window.emit(
                            "ai-chunk",
                            AiChunk {
                                req_id,
                                delta: delta.to_string(),
                            },
                        );
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn anthropic_ask(
    window: WebviewWindow,
    lib: State<'_, store::Library>,
    req_id: u32,
    system: String,
    doc_text: String,
    messages: Vec<AiTurn>,
    model: String,
    fallback_model: Option<String>,
) -> Result<(), String> {
    if policy_blocks("ai") {
        return Err("ai:policy_disabled".into());
    }
    store::migrate_secret_from_db(&lib, ANTHROPIC_KEY_NAME);
    let mut key = store::secret_get(ANTHROPIC_KEY_NAME).ok_or("ai:no_key")?;
    let client = http_client(false)?;
    let res = run_anthropic_stream(
        &client, &window, req_id, &key, &model, &system, &doc_text, &messages,
    )
    .await;
    let final_res = match res {
        Ok(()) => Ok(()),
        Err((status, _code)) if (status == 400 || status == 404) && fallback_model.is_some() => {
            let fb = fallback_model.unwrap();
            log::line(&format!("anthropic: falling back from {model} to {fb}"));
            run_anthropic_stream(
                &client, &window, req_id, &key, &fb, &system, &doc_text, &messages,
            )
            .await
            .map_err(|(_, c)| c)
        }
        Err((_, code)) => Err(code),
    };
    key.zeroize();
    final_res
}

// the system's print dialog and printing (Windows); elsewhere the webview's
#[tauri::command]
async fn print_native(
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
    pages: Vec<[f32; 2]>,
    current: i32,
    title: String,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            print_win::print(&app, &window, id, pages, current, &title)
        })
        .await
        .map_err(|_| "print:failed".to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = (app, window, id, pages, current, title);
        Err("unsupported".into())
    }
}

// Windows' modern print dialog with a preview; "shown" (the outcome comes as
// print-done), or an error when it isn't available (then print_native)
#[tauri::command]
async fn print_modern(
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
    pages: Vec<[f32; 2]>,
    title: String,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        // as a number: a raw pointer doesn't cross to the main thread
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
        let (tx, rx) = tokio::sync::oneshot::channel();
        let a = app.clone();
        let w = window.clone();
        app.run_on_main_thread(move || {
            let r = print_modern::show(
                &a,
                w,
                windows::Win32::Foundation::HWND(hwnd as *mut _),
                id,
                pages,
                title,
            )
            .map_err(|e| e.to_string());
            let _ = tx.send(r);
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())??;
        log::line("print: modern dialog shown");
        return Ok("shown".into());
    }
    #[cfg(not(windows))]
    {
        let _ = (app, window, id, pages, title);
        Err("unsupported".into())
    }
}

#[tauri::command]
fn print_cancel() {
    #[cfg(windows)]
    print_win::cancel();
}

#[tauri::command]
async fn save_attachment(
    core: State<'_, Core>,
    id: u32,
    no: i32,
    dest: String,
) -> Result<(), String> {
    core.save_attachment(id, no, dest).await
}

#[tauri::command]
async fn set_ebook_font(core: State<'_, Core>, name: String, size: f32) -> Result<(), String> {
    core.set_ebook_font(name, size).await;
    Ok(())
}

#[tauri::command]
async fn rename_file(
    core: State<'_, Core>,
    from: String,
    to: String,
    close: Vec<u32>,
) -> Result<(), String> {
    core.rename_file(from, to, close).await
}

#[tauri::command]
async fn trash_file(core: State<'_, Core>, path: String, close: Vec<u32>) -> Result<(), String> {
    core.trash_file(path, close).await
}

// bytes the page made (a captured region) to a file the reader picked
#[tauri::command]
fn write_bytes(path: String, bytes: Vec<u8>) -> Result<(), String> {
    std::fs::write(&path, bytes).map_err(|e| e.to_string())
}

// copy a file for "Save As" on unmodified PDFs or non-PDF documents
#[tauri::command]
fn copy_file(from: String, to: String) -> Result<(), String> {
    if std::fs::canonicalize(&from)
        .ok()
        .zip(std::fs::canonicalize(&to).ok())
        .is_some_and(|(a, b)| a == b)
    {
        return Ok(());
    }
    std::fs::copy(&from, &to).map(|_| ()).map_err(|e| {
        log::line(&format!("copy_file failed: {e}"));
        "save:failed".to_string()
    })
}

// removes a temporary file strictly inside our temp_dir() (e.g. signature PNG)
#[tauri::command]
fn remove_temp_file(path: String) {
    let dir = std::fs::canonicalize(temp_dir()).unwrap_or_else(|_| temp_dir());
    let target = std::fs::canonicalize(&path).unwrap_or_else(|_| std::path::PathBuf::from(&path));
    if target.starts_with(&dir) && target.is_file() {
        let _ = std::fs::remove_file(target);
    }
}

// a region of the screen, picked with Windows' snipping UI, saved as PNG;
// None when the snip was cancelled
#[tauri::command]
async fn screen_snip(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri::Manager;
    let pictures = app.path().picture_dir().map_err(|e| e.to_string())?;
    snip::snip(pictures).await
}

#[tauri::command]
async fn signatures(core: State<'_, Core>, id: u32) -> Result<String, String> {
    core.signatures(id).await
}

#[tauri::command]
async fn unsigned_fields(core: State<'_, Core>, id: u32) -> Result<String, String> {
    core.unsigned_fields(id).await
}

#[tauri::command]
async fn sign_certs(core: State<'_, Core>) -> Result<String, String> {
    core.sign_certs().await
}

#[tauri::command]
async fn sign_doc(core: State<'_, Core>, id: u32, args: core::SignArgs) -> Result<(), String> {
    core.sign(id, args).await
}

#[tauri::command]
async fn named_dest(core: State<'_, Core>, id: u32, name: String) -> Result<(i32, f32), String> {
    core.named_dest(id, name).await
}

// the system's "Open with" chooser for the file (Windows); elsewhere the
// default app
#[tauri::command]
fn open_with(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let rundll = std::env::var_os("SystemRoot")
            .map(|r| std::path::PathBuf::from(r).join(r"System32\rundll32.exe"))
            .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows\System32\rundll32.exe"));
        std::process::Command::new(rundll)
            .arg("shell32.dll,OpenAs_RunDLL")
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

// an administrator's policy.json (system-wide or next to the program), read-only:
//   { "disable": ["ai", "file.openUrl", "export", …] }  command ids or prefixes
//   { "message": "…" }  shown in the settings' このアプリについて
#[tauri::command]
fn policy() -> serde_json::Value {
    read_policy_value()
}

// a temporary folder of ours (downloads, temp images)
fn temp_dir() -> std::path::PathBuf {
    let d = std::env::temp_dir().join("sugotrapdf");
    let _ = std::fs::create_dir_all(&d);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700));
    }
    d
}

fn sanitize_filename(raw: &str) -> String {
    let base = std::path::Path::new(raw)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "file".into()
    } else {
        trimmed.chars().take(180).collect()
    }
}

#[tauri::command]
fn temp_path(name: String) -> String {
    let safe = sanitize_filename(&name);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    temp_dir()
        .join(format!("{pid}-{seq}-{safe}"))
        .to_string_lossy()
        .into_owned()
}

// a document from the web (http/https only), via rustls reqwest into our temp
// folder with a hard streaming byte limit (1 GiB, cannot be bypassed by chunked)
#[tauri::command]
async fn download(url: String) -> Result<String, String> {
    use std::io::Write;
    if policy_blocks("file.openUrl") {
        return Err("policy:disabled".into());
    }
    let parsed = url::Url::parse(&url).map_err(|_| "not-http".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("not-http".into());
    }
    if is_disallowed_host(&parsed) {
        return Err("disallowed-host".into());
    }
    let raw_name = parsed
        .path_segments()
        .and_then(|s| s.last())
        .filter(|n| !n.is_empty())
        .unwrap_or("download.pdf");
    let decoded = percent_decode(raw_name).unwrap_or_else(|| raw_name.to_string());
    let dest = temp_path(decoded);
    const MAX_DOWNLOAD_BYTES: usize = 1024 * 1024 * 1024;
    let client = http_client(false)?;
    let resp = client.get(parsed).send().await.map_err(|e| {
        log::line(&format!("download error: {e}"));
        "download-failed".to_string()
    })?;
    if !resp.status().is_success() {
        log::line(&format!("download status: {}", resp.status()));
        return Err("download-failed".into());
    }
    let mut out = std::fs::File::create(&dest).map_err(|e| e.to_string())?;
    let mut total = 0usize;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                drop(out);
                let _ = std::fs::remove_file(&dest);
                log::line(&format!("download stream error: {e}"));
                return Err("download-failed".into());
            }
        };
        total += bytes.len();
        if total > MAX_DOWNLOAD_BYTES {
            drop(out);
            let _ = std::fs::remove_file(&dest);
            return Err("download-too-large".into());
        }
        if let Err(e) = out.write_all(&bytes) {
            drop(out);
            let _ = std::fs::remove_file(&dest);
            log::line(&format!("download write error: {e}"));
            return Err("download-failed".into());
        }
    }
    Ok(dest)
}

#[tauri::command]
async fn sync(core: State<'_, Core>, id: u32, op: SyncOp) -> Result<String, String> {
    core.sync(id, op).await
}

#[tauri::command]
fn launch_editor(cmd: String, file: String, line: i32, col: i32) -> Result<(), String> {
    log::line(&format!("inverse search: {cmd} [{file}:{line}]"));
    let r = tex::launch(&cmd, &file, line, col);
    if let Err(e) = &r {
        log::line(&format!("inverse search failed: {e}"));
    }
    r
}

#[tauri::command]
fn detect_editors() -> Vec<tex::Editor> {
    tex::detect_editors()
}

// this program's path, for the editor's forward search setting
#[tauri::command]
fn app_exe() -> String {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

// brings the window to the front for a request from outside
fn raise(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then_some(v)
    })
}

// %XX-decodes a query value (UTF-8), e.g. "C%3A%5Ca.pdf" -> "C:\\a.pdf"
fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn parse_tile_req(req: &Request<Vec<u8>>) -> Option<TileReq> {
    let q = req.uri().query()?;
    let num = |k: &str| {
        query_param(q, k)?
            .parse::<f32>()
            .ok()
            .filter(|v| v.is_finite())
    };
    let zoom = num("zoom")?;
    let w = num("w")?;
    let h = num("h")?;
    if !(zoom > 0.0 && zoom <= 64.0 && w > 0.0 && h > 0.0) {
        return None;
    }
    Some(TileReq {
        doc: query_param(q, "doc")?.parse().ok()?,
        page: query_param(q, "page")?.parse().ok()?,
        zoom,
        x: num("x")?,
        y: num("y")?,
        w,
        h,
        rot: query_param(q, "rot")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0),
    })
}

fn allowed_origin(req: &Request<Vec<u8>>) -> &'static str {
    let default = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    let Some(origin) = req.headers().get("origin").and_then(|v| v.to_str().ok()) else {
        return default;
    };
    match origin {
        "tauri://localhost" => "tauri://localhost",
        "http://tauri.localhost" => "http://tauri.localhost",
        "https://tauri.localhost" => "https://tauri.localhost",
        #[cfg(debug_assertions)]
        "http://localhost:1420" => "http://localhost:1420",
        _ => default,
    }
}

fn respond(responder: UriSchemeResponder, origin: &'static str, status: StatusCode, body: Vec<u8>) {
    let resp = Response::builder()
        .status(status)
        .header("Content-Type", "application/octet-stream")
        .header("Access-Control-Allow-Origin", origin)
        .header("Vary", "Origin")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap();
    responder.respond(resp);
}

fn respond_tile(responder: UriSchemeResponder, origin: &'static str, tile: Option<Tile>) {
    let Some(tile) = tile else {
        respond(responder, origin, StatusCode::NOT_FOUND, Vec::new());
        return;
    };
    let mut body = Vec::with_capacity(TILE_HEADER_LEN + tile.rgba.len());
    body.extend_from_slice(&tile.width.to_le_bytes());
    body.extend_from_slice(&tile.height.to_le_bytes());
    body.extend_from_slice(&tile.rgba);
    respond(responder, origin, StatusCode::OK, body);
}

const MAX_COVER_PX: u32 = 256;

fn handle_request(core: &Core, req: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let origin = allowed_origin(&req);
    if req.uri().path() == "/cover" {
        let q = req.uri().query().unwrap_or("");
        let path = query_param(q, "path").and_then(percent_decode);
        let width = query_param(q, "w").and_then(|v| v.parse::<u32>().ok());
        match (path, width) {
            (Some(path), Some(w)) if w > 0 && w <= MAX_COVER_PX => {
                core.cover_then(path, w, move |tile| respond_tile(responder, origin, tile))
            }
            _ => respond(responder, origin, StatusCode::BAD_REQUEST, Vec::new()),
        }
        return;
    }

    let Some(tile_req) = parse_tile_req(&req) else {
        respond(responder, origin, StatusCode::BAD_REQUEST, Vec::new());
        return;
    };
    core.render_then(tile_req, move |tile| respond_tile(responder, origin, tile));
}

// ---- settings and library (see store.rs) ----

#[tauri::command]
fn settings_read() -> Option<String> {
    store::read_settings()
}

#[tauri::command]
fn settings_write(json: String) -> Result<(), String> {
    store::write_settings(&json)
}

#[tauri::command]
fn settings_mtime() -> Option<u64> {
    store::settings_mtime()
}

// where the settings and the log are, for "このアプリについて"
#[tauri::command]
fn app_paths() -> serde_json::Value {
    let s = |p: Option<std::path::PathBuf>| p.map(|p| p.to_string_lossy().into_owned());
    serde_json::json!({
        "settings": s(store::settings_path()),
        "data": s(store::data_dir()),
        "log": s(log::path().cloned()),
        "version": env!("CARGO_PKG_VERSION"),
    })
}

#[tauri::command]
fn recent_list(lib: State<'_, store::Library>) -> Result<Vec<store::Recent>, String> {
    lib.recent()
}

#[tauri::command]
fn recent_touch(
    lib: State<'_, store::Library>,
    path: String,
    page: i64,
    pages: i64,
    view: Option<String>,
    opened: bool,
) -> Result<(), String> {
    lib.touch(&path, page, pages, view, opened)
}

#[tauri::command]
fn recent_pin(lib: State<'_, store::Library>, path: String, pinned: bool) -> Result<(), String> {
    lib.set_pinned(&path, pinned)
}

// path: one file, or None for all unpinned
#[tauri::command]
fn recent_forget(lib: State<'_, store::Library>, path: Option<String>) -> Result<(), String> {
    lib.forget(path.as_deref())
}

#[tauri::command]
fn recent_import(
    lib: State<'_, store::Library>,
    items: Vec<store::Recent>,
) -> Result<usize, String> {
    lib.import(&items)
}

#[tauri::command]
fn kv_get(lib: State<'_, store::Library>, key: String) -> Result<Option<String>, String> {
    if key == ANTHROPIC_KEY_NAME {
        return Err("secret-only".into());
    }
    lib.get(&key)
}

#[tauri::command]
fn kv_set(lib: State<'_, store::Library>, key: String, value: String) -> Result<(), String> {
    if key == ANTHROPIC_KEY_NAME {
        return Err("secret-only".into());
    }
    lib.set(&key, &value)
}

// ---- bookmarks (しおり) ----

#[tauri::command]
fn bm_list(lib: State<'_, store::Library>, path: String) -> Result<Vec<store::Bookmark>, String> {
    let fp = store::fingerprint(&path).unwrap_or_default();
    lib.bookmarks(&path, &fp)
}

#[tauri::command]
fn bm_all(lib: State<'_, store::Library>) -> Result<Vec<store::Bookmark>, String> {
    lib.all_bookmarks()
}

#[tauri::command]
fn bm_add(lib: State<'_, store::Library>, mut bookmark: store::Bookmark) -> Result<i64, String> {
    bookmark.fp = store::fingerprint(&bookmark.path).unwrap_or_default();
    lib.add_bookmark(&bookmark)
}

#[tauri::command]
fn bm_edit(
    lib: State<'_, store::Library>,
    id: i64,
    name: String,
    note: String,
) -> Result<(), String> {
    lib.edit_bookmark(id, &name, &note)
}

#[tauri::command]
fn bm_delete(lib: State<'_, store::Library>, id: i64) -> Result<(), String> {
    lib.delete_bookmark(id)
}

#[tauri::command]
fn bm_import(lib: State<'_, store::Library>, items: Vec<store::Bookmark>) -> Result<usize, String> {
    lib.import_bookmarks(&items)
}

// SumatraPDF's settings as JSON, from path or where SumatraPDF keeps it
#[tauri::command]
fn sumatra_settings(path: Option<String>) -> Option<serde_json::Value> {
    let p = path
        .map(std::path::PathBuf::from)
        .or_else(sumatra_import::default_path)?;
    let text = std::fs::read_to_string(&p).ok()?;
    log::line(&format!("import SumatraPDF settings from {}", p.display()));
    let mut v = sumatra_import::parse(&text);
    v["_path"] = serde_json::Value::String(p.to_string_lossy().into_owned());
    Some(v)
}

// errors from the web UI, into the same log
#[tauri::command]
fn log_js(msg: String) {
    log::line(&format!("js: {msg}"));
}

fn main() {
    tauri::Builder::default()
        // First: a second launch hands its arguments over and exits BEFORE we
        // rotate sugotra.log, spawn the core thread, or open library.db.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let cli = tex::parse_args(
                argv.get(1..).unwrap_or_default(),
                std::path::Path::new(&cwd),
            );
            log::line(&format!("second launch: {cli:?}"));
            if cli.focus {
                raise(app);
            }
            let _ = app.emit("cli", cli);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // size, position and maximized state, restored at the next start
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            log::init();
            if let Some(p) = log::path() {
                let p = p.to_string_lossy();
                unsafe { ffi::sp_set_crash_log(p.as_ptr().cast(), p.len() as std::os::raw::c_int) };
            }
            let core = Core::start();
            let library = store::Library::open().unwrap_or_else(|e| {
                log::line(&format!("library.db: {e}; keeping history in memory"));
                store::Library::open_memory()
            });
            store::migrate_secret_from_db(&library, ANTHROPIC_KEY_NAME);
            app.manage(core);
            app.manage(library);

            let handle = app.handle().clone();
            dde::start(move |cli| {
                if cli.focus {
                    raise(&handle);
                }
                let _ = handle.emit("cli", cli);
            });
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("sp", |ctx, req, responder| {
            let core = ctx.app_handle().state::<Core>();
            handle_request(&core, req, responder);
        })
        .invoke_handler(tauri::generate_handler![
            open_doc,
            close_doc,
            get_toc,
            get_links,
            selection,
            find_start,
            find_cancel,
            doc_props,
            content_box,
            annot,
            file_stamp,
            folder_docs,
            log_js,
            settings_read,
            settings_write,
            settings_mtime,
            app_paths,
            recent_list,
            recent_touch,
            recent_pin,
            recent_forget,
            recent_import,
            kv_get,
            write_pages,
            read_image,
            kv_set,
            secret_has,
            secret_set,
            translate::translate,
            sysmenu::system_menu,
            anthropic_ask,
            sumatra_settings,
            bm_list,
            bm_all,
            bm_add,
            bm_edit,
            bm_delete,
            bm_import,
            initial_cli,
            sync,
            export,
            save_attachment,
            set_ebook_font,
            rename_file,
            trash_file,
            copy_file,
            remove_temp_file,
            temp_path,
            download,
            named_dest,
            signatures,
            unsigned_fields,
            sign_certs,
            sign_doc,
            screen_snip,
            open_with,
            policy,
            write_bytes,
            print_native,
            print_modern,
            print_cancel,
            doc_text,
            claude_code_available,
            claude_code_ask,
            page_text,
            ocr_data,
            launch_editor,
            detect_editors,
            app_exe
        ])
        .build(tauri::generate_context!())
        .expect("error while running SugotraPDF")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(core) = app.try_state::<Core>() {
                    core.shutdown();
                }
            }
        });
}
