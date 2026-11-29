// The core thread: owns every engine and runs every engine call.
//
//   Tauri command / tile protocol ──job──▶ channel ──▶ core thread
//                         ▲                              │ sp_* calls
//                         └──────── reply ◀──────────────┘
//
// Engines post their own completions with uitask; its wakeup (any thread)
// sends Msg::Drain so the core thread runs them.

use std::collections::HashMap;
use std::os::raw::{c_char, c_int};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};
use std::thread;

use serde::Serialize;
use zeroize::Zeroize;

use crate::ffi;

type Job = Box<dyn FnOnce(&mut Docs) + Send>;

enum Msg {
    Job(Job),
    Drain,
    Shutdown(std::sync::mpsc::Sender<()>),
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

// Unique temp file next to `dest`, preserving `.pdf` suffix when present so
// MuPDF tools (like pdfclean) recognize the output path as a PDF.
fn temp_sibling(dest: &str) -> String {
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let lower = dest.to_ascii_lowercase();
    if lower.ends_with(".pdf") {
        let stem = &dest[..dest.len() - 4];
        format!("{stem}.sugotra-{pid}-{seq}.tmp.pdf")
    } else {
        format!("{dest}.sugotra-{pid}-{seq}.tmp")
    }
}

static WAKE: OnceLock<Sender<Msg>> = OnceLock::new();

extern "C" fn wakeup() {
    if let Some(tx) = WAKE.get() {
        let _ = tx.send(Msg::Drain);
    }
}

#[derive(Serialize, Clone)]
pub struct DocInfo {
    pub id: u32,
    pub path: String,
    pub title: String,
    // page sizes in page units (points for PDF)
    pub pages: Vec<[f32; 2]>,
}

// RGBA8 pixels of a rendered tile
pub struct Tile {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

// which part of a page to render, in page units; zoom 1.0 = 1 px per unit
pub struct TileReq {
    pub doc: u32,
    pub page: i32,
    pub zoom: f32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    // clockwise: 0, 90, 180 or 270; x/y/w/h stay in unrotated page units
    pub rot: i32,
}

// documents open on the core thread; never leaves it
#[derive(Default)]
pub struct Docs {
    logged_render: std::collections::HashSet<u32>,
    next_id: u32,
    map: HashMap<u32, *mut ffi::SpDoc>,
}

impl Docs {
    fn open(&mut self, path: &str, password: Option<&str>) -> Result<DocInfo, String> {
        crate::log::line(&format!("open {path}"));
        // the error is a reason code the UI words: not_found, unsupported,
        // needs_password, wrong_password
        if !std::path::Path::new(path).is_file() {
            return Err("not_found".into());
        }
        let pw = password.unwrap_or("");
        let mut err: c_int = 0;
        let doc = unsafe {
            ffi::sp_doc_open_ex(
                path.as_ptr().cast(),
                path.len() as c_int,
                pw.as_ptr().cast(),
                pw.len() as c_int,
                &mut err,
            )
        };
        if doc.is_null() {
            return Err(match err {
                ffi::SP_OPEN_NEEDS_PASSWORD => "needs_password",
                ffi::SP_OPEN_WRONG_PASSWORD => "wrong_password",
                _ => "unsupported",
            }
            .into());
        }

        let n = unsafe { ffi::sp_doc_page_count(doc) };
        let mut pages = Vec::with_capacity(n.max(0) as usize);
        for page_no in 1..=n {
            let (mut dx, mut dy) = (0f32, 0f32);
            unsafe { ffi::sp_doc_page_size(doc, page_no, &mut dx, &mut dy) };
            pages.push([dx, dy]);
        }

        let id = self.adopt(doc);

        let title = std::path::Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string());
        Ok(DocInfo {
            id,
            path: path.to_string(),
            title,
            pages,
        })
    }

    fn close(&mut self, id: u32) {
        crate::log::line(&format!("close {id}"));
        self.logged_render.remove(&id);
        if let Some(doc) = self.map.remove(&id) {
            unsafe { ffi::sp_doc_close(doc) };
        }
    }

    fn doc(&self, id: u32) -> Result<*mut ffi::SpDoc, String> {
        self.map
            .get(&id)
            .copied()
            .ok_or_else(|| "no such document".into())
    }

    // the engine's TOC JSON (see sp_doc_toc), passed through to the UI as is
    fn toc(&mut self, id: u32) -> Result<String, String> {
        crate::log::line(&format!("toc {id}"));
        let doc = self.doc(id)?;
        take_json(|json, len| unsafe { ffi::sp_doc_toc(doc, json, len) })
    }

    // [x, y, w, h] of the drawn part of a page
    fn content_box(&mut self, id: u32, page: i32) -> Result<[f32; 4], String> {
        let doc = self.doc(id)?;
        let mut r = ffi::SpRect {
            x: 0.0,
            y: 0.0,
            dx: 0.0,
            dy: 0.0,
        };
        if unsafe { ffi::sp_doc_content_box(doc, page, &mut r) } == 0 {
            return Err("no such page".into());
        }
        Ok([r.x, r.y, r.dx, r.dy])
    }

    fn annot(&mut self, id: u32, op: AnnotOp) -> Result<String, String> {
        let doc = self.doc(id)?;
        let flag = |v: c_int| Ok((v != 0).to_string());
        unsafe {
            match op {
                AnnotOp::List => take_json(|j, l| ffi::sp_annot_list(doc, j, l)),
                AnnotOp::Supported => flag(ffi::sp_annot_supported(doc)),
                AnnotOp::Dirty => flag(ffi::sp_doc_dirty(doc)),
                AnnotOp::Markup { kind, color } => flag(ffi::sp_annot_markup(
                    doc,
                    cstr(&kind).as_ptr(),
                    cstr(&color).as_ptr(),
                )),
                AnnotOp::Create {
                    kind,
                    page,
                    rect,
                    color,
                    text,
                    counts,
                    pts,
                } => {
                    let r = ffi::SpRect {
                        x: rect[0],
                        y: rect[1],
                        dx: rect[2],
                        dy: rect[3],
                    };
                    let text = text.map(|t| cstr(&t));
                    let counts = counts.unwrap_or_default();
                    let pts = pts.unwrap_or_default();
                    // Validate counts / pts before crossing FFI to prevent heap over-read
                    let mut total_pts: usize = 0;
                    for &c in &counts {
                        if c < 0 {
                            return Err("invalid stroke count".into());
                        }
                        total_pts = total_pts
                            .checked_add(c as usize)
                            .ok_or_else(|| "stroke count overflow".to_string())?;
                    }
                    if total_pts.checked_mul(2).is_none_or(|n| n > pts.len()) {
                        return Err("stroke points out of bounds".into());
                    }
                    flag(ffi::sp_annot_create(
                        doc,
                        cstr(&kind).as_ptr(),
                        page,
                        &r,
                        cstr(&color).as_ptr(),
                        text.as_ref().map_or(std::ptr::null(), |t| t.as_ptr()),
                        if counts.is_empty() {
                            std::ptr::null()
                        } else {
                            counts.as_ptr()
                        },
                        counts.len() as c_int,
                        if pts.is_empty() {
                            std::ptr::null()
                        } else {
                            pts.as_ptr()
                        },
                        pts.len() as c_int,
                    ))
                }
                AnnotOp::Update { id, color, text } => {
                    let color = color.map(|c| cstr(&c));
                    let text = text.map(|t| cstr(&t));
                    flag(ffi::sp_annot_update(
                        doc,
                        id,
                        color.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
                        text.as_ref().map_or(std::ptr::null(), |t| t.as_ptr()),
                    ))
                }
                AnnotOp::Delete { id } => flag(ffi::sp_annot_delete(doc, id)),
                AnnotOp::ApplyRedactions => flag(ffi::sp_annot_apply_redactions(doc)),
                AnnotOp::AttachFile { page, x, y, path } => flag(ffi::sp_annot_attach_file(
                    doc,
                    page,
                    x,
                    y,
                    cstr(&path).as_ptr(),
                )),
                AnnotOp::Attachment { id, dest } => {
                    let d = dest.as_deref().map(cstr);
                    let dp = d.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
                    take_json(|n, l| ffi::sp_annot_attachment(doc, id, dp, n, l))
                }
                AnnotOp::Copy { id } => flag(ffi::sp_annot_copy(doc, id)),
                AnnotOp::HasCopied => flag(ffi::sp_annot_has_copied()),
                AnnotOp::Paste { page, x, y } => flag(ffi::sp_annot_paste(doc, page, x, y)),
                AnnotOp::CreateImage { page, rect, data } => {
                    let r = ffi::SpRect {
                        x: rect[0],
                        y: rect[1],
                        dx: rect[2],
                        dy: rect[3],
                    };
                    flag(ffi::sp_annot_create_image(
                        doc,
                        page,
                        &r,
                        data.as_ptr() as *const _,
                        data.len() as i32,
                    ))
                }
                AnnotOp::FormList { page } => take_json(|j, l| ffi::sp_form_list(doc, page, j, l)),
                AnnotOp::FormSet { page, id, value } => {
                    flag(ffi::sp_form_set(doc, page, id, cstr(&value).as_ptr()))
                }
                AnnotOp::FormToggle { page, id } => flag(ffi::sp_form_toggle(doc, page, id)),
                AnnotOp::SetRect { id, rect } => {
                    let r = ffi::SpRect {
                        x: rect[0],
                        y: rect[1],
                        dx: rect[2],
                        dy: rect[3],
                    };
                    flag(ffi::sp_annot_set_rect(doc, id, &r))
                }
                AnnotOp::Undo { redo } => flag(ffi::sp_annot_undo(doc, redo as c_int)),
                AnnotOp::Save { path } => {
                    crate::log::line(&format!("save {path}"));
                    let mut err: *mut c_char = std::ptr::null_mut();
                    let ok = ffi::sp_doc_save(doc, cstr(&path).as_ptr(), &mut err);
                    if ok != 0 {
                        return Ok("true".into());
                    }
                    if !err.is_null() {
                        let m = std::ffi::CStr::from_ptr(err).to_string_lossy().into_owned();
                        ffi::sp_free(err.cast());
                        crate::log::line(&format!("save failed: {m}"));
                        let lower = m.to_ascii_lowercase();
                        if lower.contains("permission")
                            || lower.contains("denied")
                            || lower.contains("read-only")
                        {
                            return Err("save:permission".into());
                        }
                    } else {
                        crate::log::line("save failed (no engine error detail)");
                    }
                    Err("save:failed".into())
                }
            }
        }
    }

    fn props(&mut self, id: u32) -> Result<String, String> {
        crate::log::line(&format!("props {id}"));
        let doc = self.doc(id)?;
        take_json(|json, len| unsafe { ffi::sp_doc_props(doc, json, len) })
    }

    // SyncTeX. Ok(json) on success, Err("sync:<code>") with SumatraPDF's
    // PDFSYNCERR_* code otherwise
    fn sync(&mut self, id: u32, op: SyncOp) -> Result<String, String> {
        let doc = self.doc(id)?;
        let mut json: *mut c_char = std::ptr::null_mut();
        let mut len: c_int = 0;
        let code = unsafe {
            match &op {
                SyncOp::Available => return Ok(ffi::sp_sync_available(doc).to_string()),
                SyncOp::ToSource { page, x, y } => {
                    ffi::sp_sync_doc_to_source(doc, *page, *x, *y, &mut json, &mut len)
                }
                SyncOp::ToDoc { src, line, col } => ffi::sp_sync_source_to_doc(
                    doc,
                    cstr(src).as_ptr(),
                    *line,
                    *col,
                    &mut json,
                    &mut len,
                ),
            }
        };
        if code != 0 || json.is_null() {
            return Err(format!("sync:{code}"));
        }
        let bytes = unsafe { std::slice::from_raw_parts(json as *const u8, len as usize) };
        let out = String::from_utf8_lossy(bytes).into_owned();
        unsafe { ffi::sp_free(json.cast()) };
        Ok(out)
    }

    fn page_text(&mut self, id: u32, page: i32) -> Result<String, String> {
        let doc = self.doc(id)?;
        take_json(|json, len| unsafe { ffi::sp_page_text(doc, page, json, len) })
    }

    fn links(&mut self, id: u32, page: i32) -> Result<String, String> {
        let doc = self.doc(id)?;
        take_json(|json, len| unsafe { ffi::sp_doc_links(doc, page, json, len) })
    }

    fn sel(&mut self, id: u32, op: SelOp) -> Result<String, String> {
        let doc = self.doc(id)?;
        unsafe {
            match op {
                SelOp::OverText { page, x, y } => {
                    return Ok((ffi::sp_sel_over_text(doc, page, x, y) != 0).to_string())
                }
                SelOp::Start { page, x, y, unit } => ffi::sp_sel_start(doc, page, x, y, unit),
                SelOp::Extend { page, x, y } => ffi::sp_sel_extend(doc, page, x, y),
                SelOp::ExtendBy { unit, delta } => ffi::sp_sel_extend_by(doc, unit, delta),
                SelOp::Pages { first, last } => ffi::sp_sel_pages(doc, first, last),
                SelOp::Clear => ffi::sp_sel_clear(doc),
                SelOp::Text => return take_json(|t, len| ffi::sp_sel_text(doc, t, len)),
            }
        }
        take_json(|json, len| unsafe { ffi::sp_sel_rects(doc, json, len) })
    }

    // page 1 of a file that need not be open, width px wide: the start
    // screen's cover thumbnails
    fn cover(&mut self, path: &str, width: u32) -> Option<Tile> {
        crate::log::line(&format!("cover {path}"));
        if !std::path::Path::new(path).is_file() {
            return None;
        }
        let doc = unsafe { ffi::sp_doc_open(path.as_ptr().cast(), path.len() as c_int) };
        if doc.is_null() {
            return None;
        }
        let (mut dx, mut dy) = (0f32, 0f32);
        let mut tile = None;
        if unsafe { ffi::sp_doc_page_size(doc, 1, &mut dx, &mut dy) } != 0 && dx > 0.0 {
            let id = self.adopt(doc);
            let req = TileReq {
                doc: id,
                page: 1,
                zoom: width as f32 / dx,
                x: 0.0,
                y: 0.0,
                w: dx,
                h: dy,
                rot: 0,
            };
            tile = self.render(&req);
            self.close(id);
        } else {
            unsafe { ffi::sp_doc_close(doc) };
        }
        tile
    }

    fn adopt(&mut self, doc: *mut ffi::SpDoc) -> u32 {
        self.next_id += 1;
        self.map.insert(self.next_id, doc);
        self.next_id
    }

    fn render(&mut self, r: &TileReq) -> Option<Tile> {
        if !(r.zoom.is_finite()
            && r.zoom > 0.0
            && r.zoom <= 64.0
            && r.x.is_finite()
            && r.y.is_finite()
            && r.w.is_finite()
            && r.h.is_finite()
            && r.w > 0.0
            && r.h > 0.0)
        {
            return None;
        }
        // Cap requested output dimensions to prevent OOM / DoS
        let est_w = (r.w * r.zoom) as f64;
        let est_h = (r.h * r.zoom) as f64;
        if est_w > 8192.0 || est_h > 8192.0 || est_w * est_h > 64_000_000.0 {
            return None;
        }
        // only the first render of each document, to keep the log short
        if self.logged_render.insert(r.doc) {
            crate::log::line(&format!(
                "render doc {} page {} zoom {:.2}",
                r.doc, r.page, r.zoom
            ));
        }
        let doc = *self.map.get(&r.doc)?;
        let rect = ffi::SpRect {
            x: r.x,
            y: r.y,
            dx: r.w,
            dy: r.h,
        };
        let mut img = ffi::SpImage {
            width: 0,
            height: 0,
            data: std::ptr::null_mut(),
        };
        let ok = unsafe { ffi::sp_doc_render(doc, r.page, r.zoom, r.rot, &rect, &mut img) };
        if ok == 0 || img.data.is_null() || img.width <= 0 || img.height <= 0 {
            unsafe { ffi::sp_image_free(&mut img) };
            return None;
        }

        let Some(len) = (img.width as usize)
            .checked_mul(img.height as usize)
            .and_then(|n| n.checked_mul(4))
        else {
            unsafe { ffi::sp_image_free(&mut img) };
            return None;
        };
        let rgba = unsafe { std::slice::from_raw_parts(img.data, len) }.to_vec();
        unsafe { ffi::sp_image_free(&mut img) };
        Some(Tile {
            width: img.width as u32,
            height: img.height as u32,
            rgba,
        })
    }
}

const CORE_STACK: usize = 16 * 1024 * 1024;

// annotation operations, all answering with the annotation list (JSON) or
// a small result
#[derive(serde::Deserialize)]
pub struct SignArgs {
    pub thumbprint: Option<String>,
    pub pfx: Option<String>,
    pub password: Option<String>,
    pub reason: Option<String>,
    pub location: Option<String>,
    pub field: Option<String>,
    pub page: i32,
    pub rect: Option<[f32; 4]>,
    pub image: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum AnnotOp {
    List,
    Supported,
    Markup {
        kind: String,
        color: String,
    },
    Create {
        kind: String,
        page: i32,
        rect: [f32; 4],
        color: String,
        text: Option<String>,
        // ink: point counts per stroke, then x,y pairs
        counts: Option<Vec<i32>>,
        pts: Option<Vec<f32>>,
    },
    Update {
        id: f64,
        color: Option<String>,
        text: Option<String>,
    },
    Delete {
        id: f64,
    },
    SetRect {
        id: f64,
        rect: [f32; 4],
    },
    FormList {
        page: i32,
    },
    ApplyRedactions,
    AttachFile {
        page: i32,
        x: f32,
        y: f32,
        path: String,
    },
    // the attached file's name; with dest, also written there
    Attachment {
        id: f64,
        dest: Option<String>,
    },
    Copy {
        id: f64,
    },
    HasCopied,
    Paste {
        page: i32,
        x: f32,
        y: f32,
    },
    // an image file's bytes as a stamp filling rect (a signature)
    CreateImage {
        page: i32,
        rect: [f32; 4],
        data: Vec<u8>,
    },
    FormSet {
        page: i32,
        id: f64,
        value: String,
    },
    FormToggle {
        page: i32,
        id: f64,
    },
    Undo {
        redo: bool,
    },
    Dirty,
    Save {
        path: String,
    },
}

fn same_file(a: &str, b: &str) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

fn cstr(s: &str) -> std::ffi::CString {
    std::ffi::CString::new(s.replace('\0', "")).unwrap_or_default()
}

// a C string the core malloc'd, copied out and freed
fn take_json(f: impl FnOnce(*mut *mut c_char, *mut c_int) -> c_int) -> Result<String, String> {
    let mut json: *mut c_char = std::ptr::null_mut();
    let mut len: c_int = 0;
    if f(&mut json, &mut len) == 0 || json.is_null() {
        return Err("core call failed".into());
    }
    let bytes = unsafe { std::slice::from_raw_parts(json as *const u8, len as usize) };
    let out = String::from_utf8_lossy(bytes).into_owned();
    unsafe { ffi::sp_free(json.cast()) };
    Ok(out)
}

#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SyncOp {
    Available,
    ToSource { page: i32, x: f32, y: f32 },
    ToDoc { src: String, line: i32, col: i32 },
}

// text selection operations; all but OverText and Text answer with the rects
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SelOp {
    // Shift+arrows: unit 0 char, 1 word, 2 line
    ExtendBy {
        unit: i32,
        delta: i32,
    },
    OverText {
        page: i32,
        x: f32,
        y: f32,
    },
    Start {
        page: i32,
        x: f32,
        y: f32,
        unit: i32,
    },
    Extend {
        page: i32,
        x: f32,
        y: f32,
    },
    Pages {
        first: i32,
        last: i32,
    },
    Clear,
    Text,
}

// Per-window search generations so searching in one window never cancels or
// cross-contaminates another window's search.
static SEARCH_GENS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
const SEARCH_SLICE_MS: c_int = 15;

fn next_search_gen(win: &str) -> u32 {
    let map = SEARCH_GENS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut g = map.lock().unwrap_or_else(|e| e.into_inner());
    let entry = g.entry(win.to_string()).or_insert(0);
    *entry = entry.wrapping_add(1);
    *entry
}

fn current_search_gen(win: &str) -> u32 {
    let map = SEARCH_GENS.get_or_init(|| Mutex::new(HashMap::new()));
    map.lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(win)
        .copied()
        .unwrap_or(0)
}

struct SearchJob {
    win: String,
    gen: u32,
    doc_id: u32,
    search: *mut ffi::SpSearch,
}

// the pointer only ever travels with its job to the core thread
unsafe impl Send for SearchJob {}

#[derive(Clone)]
pub struct Core {
    tx: Sender<Msg>,
}

impl Core {
    pub fn start() -> Core {
        let (tx, rx) = channel::<Msg>();
        let _ = WAKE.set(tx.clone());

        thread::Builder::new()
            .name("core".into())
            // the engines recurse deeply (ebook layout, mupdf); MSVC frames
            // are larger than gcc's, so Rust's 2 MB default is too tight there
            .stack_size(CORE_STACK)
            .spawn(move || {
                unsafe {
                    // the crash filter is process-wide; the stack guarantee
                    // it sets is per thread, so set it here too
                    if let Some(p) = crate::log::path() {
                        let p = p.to_string_lossy();
                        ffi::sp_set_crash_log(p.as_ptr().cast(), p.len() as c_int);
                    }
                    ffi::sp_init();
                    ffi::sp_set_wakeup(Some(wakeup));
                }
                let mut docs = Docs::default();
                for msg in rx {
                    match msg {
                        Msg::Job(job) => job(&mut docs),
                        Msg::Drain => unsafe { ffi::sp_drain() },
                        Msg::Shutdown(ack) => {
                            unsafe { ffi::sp_sync_shutdown() };
                            let _ = ack.send(());
                            break;
                        }
                    }
                }
            })
            .expect("spawn core thread");

        Core { tx }
    }

    // Runs sp_sync_shutdown() safely on the core thread before exit.
    pub fn shutdown(&self) {
        let (tx, rx) = std::sync::mpsc::channel();
        if self.tx.send(Msg::Shutdown(tx)).is_ok() {
            let _ = rx.recv_timeout(std::time::Duration::from_secs(2));
        }
    }

    // runs f on the core thread; the result arrives on the returned receiver
    fn run<R: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Docs) -> R + Send + 'static,
    ) -> tokio::sync::oneshot::Receiver<R> {
        let (reply, rx) = tokio::sync::oneshot::channel();
        let job: Job = Box::new(move |docs| {
            let _ = reply.send(f(docs));
        });
        let _ = self.tx.send(Msg::Job(job));
        rx
    }

    pub async fn open(&self, path: String, password: Option<String>) -> Result<DocInfo, String> {
        self.run(move |docs| docs.open(&path, password.as_deref()))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn toc(&self, id: u32) -> Result<String, String> {
        self.run(move |docs| docs.toc(id))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn content_box(&self, id: u32, page: i32) -> Result<[f32; 4], String> {
        self.run(move |docs| docs.content_box(id, page))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn annot(&self, id: u32, op: AnnotOp) -> Result<String, String> {
        self.run(move |docs| docs.annot(id, op))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn sync(&self, id: u32, op: SyncOp) -> Result<String, String> {
        self.run(move |docs| docs.sync(id, op))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn page_text(&self, id: u32, page: i32) -> Result<String, String> {
        self.run(move |docs| docs.page_text(id, page))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn props(&self, id: u32) -> Result<String, String> {
        self.run(move |docs| docs.props(id))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn links(&self, id: u32, page: i32) -> Result<String, String> {
        self.run(move |docs| docs.links(id, page))
            .await
            .map_err(|e| e.to_string())?
    }

    pub async fn sel(&self, id: u32, op: SelOp) -> Result<String, String> {
        self.run(move |docs| docs.sel(id, op))
            .await
            .map_err(|e| e.to_string())?
    }

    // starts searching for `win`; emit gets each slice's JSON with
    // the generation and whether it's done. Returns the generation.
    pub fn search(
        &self,
        win: String,
        id: u32,
        text: String,
        flags: i32,
        emit: impl Fn(u32, String, bool) + Send + Clone + 'static,
    ) -> u32 {
        let gen = next_search_gen(&win);
        let me = self.clone();
        let job: Job = Box::new(move |docs| {
            let Ok(doc) = docs.doc(id) else {
                emit(gen, r#"{"hits":[],"page":0}"#.into(), true);
                return;
            };
            let s = unsafe {
                ffi::sp_search_start(doc, text.as_ptr().cast(), text.len() as c_int, flags)
            };
            if s.is_null() {
                emit(gen, r#"{"hits":[],"page":0}"#.into(), true);
                return;
            }
            me.search_step(
                SearchJob {
                    win,
                    gen,
                    doc_id: id,
                    search: s,
                },
                emit,
            );
        });
        let _ = self.tx.send(Msg::Job(job));
        gen
    }

    pub fn cancel_search(&self, win: &str) {
        next_search_gen(win);
    }

    // one slice, then requeue itself behind whatever else is waiting
    fn search_step(
        &self,
        job: SearchJob,
        emit: impl Fn(u32, String, bool) + Send + Clone + 'static,
    ) {
        let current = current_search_gen(&job.win);
        if job.gen != current {
            unsafe { ffi::sp_search_free(job.search) };
            return;
        }
        let mut done = 0;
        let res = take_json(|json, len| {
            done = unsafe { ffi::sp_search_step(job.search, SEARCH_SLICE_MS, json, len) };
            1
        });
        let finished = done != 0;
        emit(job.gen, res.unwrap_or_default(), finished);
        if finished {
            unsafe { ffi::sp_search_free(job.search) };
            return;
        }
        let me = self.clone();
        let next: Job = Box::new(move |docs| {
            // the document may have closed in between — free SpSearch so we don't leak it
            if docs.doc(job.doc_id).is_err() {
                unsafe { ffi::sp_search_free(job.search) };
                return;
            }
            me.search_step(job, emit);
        });
        let _ = self.tx.send(Msg::Job(next));
    }

    // a new PDF from pages of the sources (see sp_pdf_write_pages). Always writes
    // to a unique temp file beside dest first so failures never delete an existing
    // destination file; closes `close` documents right before renaming.
    pub async fn write_pages(
        &self,
        srcs: Vec<(String, Option<String>)>,
        pages: Vec<[i32; 3]>,
        dest: String,
        close: Vec<u32>,
    ) -> Result<(), String> {
        self.run(move |docs| {
            let in_place = !close.is_empty() || srcs.iter().any(|(p, _)| same_file(p, &dest));
            let target = temp_sibling(&dest);
            let paths: Vec<_> = srcs.iter().map(|(p, _)| cstr(p)).collect();
            let pws: Vec<_> = srcs.iter().map(|(_, pw)| pw.as_deref().map(cstr)).collect();
            let path_ptrs: Vec<_> = paths.iter().map(|c| c.as_ptr()).collect();
            let pw_ptrs: Vec<_> = pws
                .iter()
                .map(|c| c.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()))
                .collect();
            let flat: Vec<i32> = pages.iter().flatten().copied().collect();
            let ok = unsafe {
                ffi::sp_pdf_write_pages(
                    path_ptrs.as_ptr(),
                    pw_ptrs.as_ptr(),
                    paths.len() as i32,
                    flat.as_ptr(),
                    pages.len() as i32,
                    cstr(&target).as_ptr(),
                )
            };
            if ok == 0 {
                let _ = std::fs::remove_file(&target);
                return Err("write failed".to_string());
            }
            if in_place {
                for id in close {
                    docs.close(id);
                }
            }
            if let Err(e) = std::fs::rename(&target, &dest) {
                let _ = std::fs::remove_file(&target);
                crate::log::line(&format!("write_pages rename failed: {e}"));
                return Err(if in_place {
                    "rename_closed".to_string()
                } else {
                    e.to_string()
                });
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn save_attachment(&self, id: u32, no: i32, dest: String) -> Result<(), String> {
        self.run(move |docs| {
            let doc = docs.doc(id)?;
            let ok = unsafe { ffi::sp_doc_save_attachment(doc, no, cstr(&dest).as_ptr()) };
            if ok != 0 {
                Ok(())
            } else {
                Err("attachment".to_string())
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    // (page, y) of a named destination; page 0 when there's none
    // signatures in the document, as sp_doc_signatures' JSON
    pub async fn signatures(&self, id: u32) -> Result<String, String> {
        self.run(move |docs| {
            let doc = docs.doc(id)?;
            take_json(|json, len| unsafe { ffi::sp_doc_signatures(doc, json, len) })
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn unsigned_fields(&self, id: u32) -> Result<String, String> {
        self.run(move |docs| {
            let doc = docs.doc(id)?;
            take_json(|json, len| unsafe { ffi::sp_doc_unsigned_fields(doc, json, len) })
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn sign_certs(&self) -> Result<String, String> {
        self.run(move |_| take_json(|json, len| unsafe { ffi::sp_sign_certs(json, len) }))
            .await
            .map_err(|e| e.to_string())?
    }

    // signs (completed by the save that follows)
    pub async fn sign(&self, id: u32, mut a: SignArgs) -> Result<(), String> {
        self.run(move |docs| {
            let doc = docs.doc(id)?;
            crate::log::line(&format!("sign {id}"));
            let opt = |s: &Option<String>| s.as_deref().filter(|s| !s.is_empty()).map(cstr);
            let (thumb, pfx) = (opt(&a.thumbprint), opt(&a.pfx));
            let mut pw_bytes: Option<Vec<u8>> =
                a.password.as_deref().filter(|s| !s.is_empty()).map(|s| {
                    let mut v = s.replace('\0', "").into_bytes();
                    v.push(0);
                    v
                });
            if let Some(ref mut pw) = a.password {
                pw.zeroize();
            }
            let (reason, location, field, image) = (
                opt(&a.reason),
                opt(&a.location),
                opt(&a.field),
                opt(&a.image),
            );
            let p =
                |c: &Option<std::ffi::CString>| c.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
            let pw_ptr = pw_bytes
                .as_ref()
                .map_or(std::ptr::null(), |b| b.as_ptr().cast::<c_char>());
            let rect = a.rect.map(|r| ffi::SpRect {
                x: r[0],
                y: r[1],
                dx: r[2],
                dy: r[3],
            });
            let mut err: *mut c_char = std::ptr::null_mut();
            let ok = unsafe {
                ffi::sp_doc_sign(
                    doc,
                    p(&thumb),
                    p(&pfx),
                    pw_ptr,
                    p(&reason),
                    p(&location),
                    p(&field),
                    a.page,
                    rect.as_ref().map_or(std::ptr::null(), |r| r as *const _),
                    p(&image),
                    &mut err,
                )
            };
            if let Some(ref mut b) = pw_bytes {
                b.zeroize();
            }
            if ok != 0 {
                return Ok(());
            }
            let code = if err.is_null() {
                crate::log::line("sign failed (no engine error detail)");
                "sign:failed"
            } else {
                let m = unsafe { std::ffi::CStr::from_ptr(err) }
                    .to_string_lossy()
                    .into_owned();
                unsafe { ffi::sp_free(err.cast()) };
                crate::log::line(&format!("sign failed: {m}"));
                let low = m.to_ascii_lowercase();
                if low.contains("password") || low.contains("mac verify") || low.contains("gle=86")
                {
                    "sign:bad_password"
                } else if low.contains("certificate store") {
                    "sign:no_store"
                } else if low.contains("signature field") {
                    "sign:field_missing"
                } else if low.contains("signature image") {
                    "sign:bad_image"
                } else if low.contains("not available on this platform") {
                    "sign:unsupported"
                } else if low.contains("no cert with a private key") {
                    "sign:no_private_key"
                } else {
                    "sign:failed"
                }
            };
            Err(code.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn named_dest(&self, id: u32, name: String) -> Result<(i32, f32), String> {
        self.run(move |docs| {
            let doc = docs.doc(id)?;
            let mut y: f32 = -1.0;
            let page = unsafe { ffi::sp_doc_named_dest(doc, cstr(&name).as_ptr(), &mut y) };
            Ok((page, y))
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn set_ebook_font(&self, name: String, size: f32) {
        let _ = self
            .run(move |_| unsafe { ffi::sp_set_ebook_font(cstr(&name).as_ptr(), size) })
            .await;
    }

    // renames (or moves) a file; checks destination before closing so an
    // existing target never destroys open document handles.
    pub async fn rename_file(
        &self,
        from: String,
        to: String,
        close: Vec<u32>,
    ) -> Result<(), String> {
        self.run(move |docs| {
            if std::path::Path::new(&to).exists() {
                return Err("exists".to_string());
            }
            for id in close {
                docs.close(id);
            }
            std::fs::rename(&from, &to).map_err(|e| {
                crate::log::line(&format!("rename failed: {e}"));
                "rename_closed".to_string()
            })
        })
        .await
        .map_err(|e| e.to_string())?
    }

    // to the recycle bin / trash
    pub async fn trash_file(&self, path: String, close: Vec<u32>) -> Result<(), String> {
        self.run(move |docs| {
            for id in close {
                docs.close(id);
            }
            trash::delete(&path).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    pub async fn close(&self, id: u32) {
        let _ = self.run(move |docs| docs.close(id)).await;
    }

    pub fn cover_then(
        &self,
        path: String,
        width: u32,
        done: impl FnOnce(Option<Tile>) + Send + 'static,
    ) {
        let job: Job = Box::new(move |docs| done(docs.cover(&path, width)));
        let _ = self.tx.send(Msg::Job(job));
    }

    // callback form for the tile protocol, which has no async context
    pub fn render_then(&self, req: TileReq, done: impl FnOnce(Option<Tile>) + Send + 'static) {
        let job: Job = Box::new(move |docs| done(docs.render(&req)));
        let _ = self.tx.send(Msg::Job(job));
    }
}

// ---- export ----

// What 書き出し makes. `src`/`password` name the file on disk for the
// mupdf tools; `id` the open document for the rest.
#[derive(serde::Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExportOp {
    // pdfclean: smaller (images too unless lossless), encrypt, decrypt, or
    // uncompressed for reading the PDF's source
    #[serde(rename_all = "camelCase")]
    Optimize {
        src: String,
        password: Option<String>,
        quality: String, // "lossless" | "balanced" | "smallest" | "none"
        encrypt: Option<String>,
        decrypt: bool,
        decompress: bool,
    },
    // annotations and form fields drawn into the page
    Bake {
        src: String,
        password: Option<String>,
    },
    // pages as images ("png" | "jpeg") or text ("txt" | "html" | "docx");
    // dest has %d for the page number when there's a file per page
    #[serde(rename_all = "camelCase")]
    Convert {
        src: String,
        password: Option<String>,
        format: String,
        dpi: Option<u32>,
        pages: Option<String>,
        // more of the writer's options ("ocr-language=jpn+eng,…")
        options: Option<String>,
    },
    Stamp {
        id: u32,
        watermark: bool,
        text: String,
        position: i32,
    },
    Annots {
        id: u32,
    },
    ToPdf {
        id: u32,
        dx: f32,
        dy: f32,
        font: f32,
    },
    ImagesToPdf {
        paths: Vec<String>,
    },
}

// Mask values following password flags (-p, -U, -O) before logging args
fn redact_tool_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut mask_next = false;
    for a in args {
        if mask_next {
            out.push("[REDACTED]".into());
            mask_next = false;
            continue;
        }
        if a == "--" {
            out.push(a.clone());
            // Everything after "--" is positional
            mask_next = false;
            continue;
        }
        if a == "-p" || a == "-U" || a == "-O" {
            mask_next = true;
            out.push(a.clone());
            continue;
        }
        out.push(a.clone());
    }
    out
}

fn tool(name: &str, args: &[String]) -> Result<(), String> {
    let safe = redact_tool_args(args);
    crate::log::line(&format!("tool {name} {safe:?}"));
    let c: Vec<_> = args.iter().map(|a| cstr(a)).collect();
    let p: Vec<_> = c.iter().map(|c| c.as_ptr()).collect();
    let r = unsafe { ffi::sp_pdf_tool(cstr(name).as_ptr(), p.as_ptr(), p.len() as i32) };
    crate::log::line(&format!("tool {name}: {r}"));
    if r == 0 {
        Ok(())
    } else {
        Err(format!("{name} failed ({r})"))
    }
}

fn pw_args(pw: &Option<String>) -> Vec<String> {
    match pw {
        Some(p) if !p.is_empty() => vec!["-p".into(), p.clone()],
        _ => vec![],
    }
}

impl Docs {
    fn export(&mut self, op: ExportOp, dest: &str) -> Result<(), String> {
        match op {
            ExportOp::Optimize {
                src,
                password,
                quality,
                encrypt,
                decrypt,
                decompress,
            } => {
                let mut a = pw_args(&password);
                if decompress {
                    a.push("-d".into());
                } else if quality != "none" {
                    // SumatraPDF's AppendPdfCompressArgs
                    a.extend(["-gggg", "-e", "100", "-f", "-i", "-t", "-Z"].map(String::from));
                    let (th, dpi, q) = match quality.as_str() {
                        "balanced" => (225, 150, 75),
                        "smallest" => (144, 96, 60),
                        _ => (0, 0, 0),
                    };
                    if dpi > 0 {
                        for kind in ["color", "gray"] {
                            a.push(format!("--{kind}-image-subsample-dpi={th},{dpi}"));
                            a.push(format!("--{kind}-image-subsample-method=bicubic"));
                            a.push(format!("--{kind}-image-recompress-method=jpeg:{q}"));
                        }
                    }
                }
                match encrypt {
                    Some(pw) if !pw.is_empty() => {
                        a.extend([
                            "-E".into(),
                            "aes-256".into(),
                            "-U".into(),
                            pw.clone(),
                            "-O".into(),
                            pw,
                        ]);
                    }
                    _ if decrypt => a.push("-D".into()),
                    _ => {}
                }
                a.push("--".into());
                a.push(src);
                a.push(dest.into());
                tool("clean", &a)
            }
            ExportOp::Bake { src, password } => {
                let mut a = pw_args(&password);
                a.push("--".into());
                a.push(src);
                a.push(dest.into());
                tool("bake", &a)
            }
            ExportOp::Convert {
                src,
                password,
                format,
                dpi,
                pages,
                options,
            } => {
                let ocr = format == "ocr";
                let mut a = pw_args(&password);
                a.push("-o".into());
                let out_at = a.len();
                a.push(dest.into());
                a.extend(["-F".into(), format]);
                let opts: Vec<String> = dpi
                    .map(|d| format!("resolution={d}"))
                    .into_iter()
                    .chain(options.filter(|o| !o.is_empty()))
                    .collect();
                if !opts.is_empty() {
                    a.extend(["-O".into(), opts.join(",")]);
                }
                a.push("--".into());
                a.push(src);
                if let Some(p) = pages.filter(|p| !p.trim().is_empty()) {
                    a.push(p);
                }
                if !ocr {
                    return tool("convert", &a);
                }
                // the OCR writer stores each page as a full-resolution
                // picture: recompress it (JPEG, 200 dpi) beside the text
                let raw = temp_sibling(dest);
                a[out_at] = raw.clone();
                let r = tool("convert", &a).and_then(|_| {
                    let mut c: Vec<String> = ["-gggg", "-e", "100", "-f", "-i", "-t", "-Z"]
                        .map(String::from)
                        .to_vec();
                    for kind in ["color", "gray"] {
                        c.push(format!("--{kind}-image-subsample-dpi=250,200"));
                        c.push(format!("--{kind}-image-subsample-method=bicubic"));
                        c.push(format!("--{kind}-image-recompress-method=jpeg:80"));
                    }
                    c.push("--".into());
                    c.push(raw.clone());
                    c.push(dest.into());
                    tool("clean", &c)
                });
                let _ = std::fs::remove_file(&raw);
                r
            }
            ExportOp::Stamp {
                id,
                watermark,
                text,
                position,
            } => {
                let doc = self.doc(id)?;
                let ok = unsafe {
                    ffi::sp_doc_stamp(
                        doc,
                        watermark as i32,
                        cstr(&text).as_ptr(),
                        position,
                        cstr(dest).as_ptr(),
                    )
                };
                if ok != 0 {
                    Ok(())
                } else {
                    Err("stamp failed".into())
                }
            }
            ExportOp::Annots { id } => {
                let doc = self.doc(id)?;
                let ok = unsafe { ffi::sp_doc_export_annots(doc, cstr(dest).as_ptr()) };
                if ok != 0 {
                    Ok(())
                } else {
                    Err("export failed".into())
                }
            }
            ExportOp::ToPdf { id, dx, dy, font } => {
                let doc = self.doc(id)?;
                let ok = unsafe { ffi::sp_doc_to_pdf(doc, cstr(dest).as_ptr(), dx, dy, font) };
                if ok != 0 {
                    Ok(())
                } else {
                    Err("convert failed".into())
                }
            }
            ExportOp::ImagesToPdf { paths } => {
                let c: Vec<_> = paths.iter().map(|a| cstr(a)).collect();
                let p: Vec<_> = c.iter().map(|c| c.as_ptr()).collect();
                let mut bad: c_int = -1;
                let r = unsafe {
                    ffi::sp_images_to_pdf(p.as_ptr(), p.len() as i32, cstr(dest).as_ptr(), &mut bad)
                };
                match r {
                    0 => Ok(()),
                    1 => Err(format!("bad-image:{bad}")),
                    _ => Err("write failed".into()),
                }
            }
        }
    }
}

impl Core {
    // writes dest; for single-file outputs, always writes to a unique temp file
    // beside dest first so failure never deletes an existing file at dest.
    pub async fn export(&self, op: ExportOp, dest: String, close: Vec<u32>) -> Result<(), String> {
        self.run(move |docs| {
            let in_place = !close.is_empty() && std::path::Path::new(&dest).exists();
            let multi_file = dest.contains("%d");
            let use_tmp = !multi_file;
            let target = if use_tmp {
                temp_sibling(&dest)
            } else {
                dest.clone()
            };
            if let Err(e) = docs
                .export(op, &target)
                .inspect_err(|e| crate::log::line(&format!("export: {e}")))
            {
                if use_tmp {
                    let _ = std::fs::remove_file(&target);
                }
                return Err(e);
            }
            if use_tmp {
                if in_place {
                    for id in close {
                        docs.close(id);
                    }
                }
                if let Err(e) = std::fs::rename(&target, &dest) {
                    let _ = std::fs::remove_file(&target);
                    crate::log::line(&format!("export rename failed: {e}"));
                    return Err(if in_place {
                        "rename_closed".to_string()
                    } else {
                        e.to_string()
                    });
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}
