// Printing on Windows the way SumatraPDF does: the system's own print
// dialog (PrintDlgEx), then each page rendered by the engine and drawn
// straight onto the printer's device context. No WebView print preview.
//
// Pages are shrunk to the printable area (never enlarged), centered, and a
// landscape page on portrait paper (or the reverse) is turned to fit. They
// render at the printer's resolution up to MAX_DPI; the driver scales.

use crate::core::{Core, TileReq};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::Storage::Xps::*;
use windows_sys::Win32::System::Com::*;
use windows_sys::Win32::UI::Controls::Dialogs::*;

const MAX_DPI: f32 = 300.0;

static CANCEL: AtomicBool = AtomicBool::new(false);

pub fn cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

// the modern dialog's printing shares the flag
pub fn cancelled() -> bool {
    CANCEL.load(Ordering::SeqCst)
}

pub fn reset_cancel() {
    CANCEL.store(false, Ordering::SeqCst);
}

#[derive(serde::Serialize, Clone)]
struct Progress {
    done: usize,
    total: usize,
}

// "printed", "cancelled" (the dialog or the progress toast), or a structured error code
pub fn print(
    app: &AppHandle,
    window: &WebviewWindow,
    id: u32,
    pages: Vec<[f32; 2]>,
    current: i32,
    title: &str,
) -> Result<String, String> {
    if pages.is_empty() {
        return Err("print:no_pages".into());
    }
    CANCEL.store(false, Ordering::SeqCst);
    let owner = window
        .hwnd()
        .ok()
        .map(|h| h.0 as HWND)
        .unwrap_or(std::ptr::null_mut());
    let n = pages.len() as u32;
    let cur_clamped = current.clamp(1, n as i32);

    unsafe {
        let com_hr = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let com_init = com_hr == S_OK || com_hr == S_FALSE;
        let mut ranges = [PRINTPAGERANGE {
            nFromPage: 1,
            nToPage: n,
        }; 32];
        let mut pd: PRINTDLGEXW = std::mem::zeroed();
        pd.lStructSize = std::mem::size_of::<PRINTDLGEXW>() as u32;
        pd.hwndOwner = owner;
        pd.Flags = PD_RETURNDC | PD_USEDEVMODECOPIESANDCOLLATE | PD_NOSELECTION;
        pd.nPageRanges = 1;
        pd.nMaxPageRanges = ranges.len() as u32;
        pd.lpPageRanges = ranges.as_mut_ptr();
        pd.nMinPage = 1;
        pd.nMaxPage = n;
        pd.nCopies = 1;
        pd.nStartPage = START_PAGE_GENERAL;
        let hr = PrintDlgExW(&mut pd);
        let result = (|| {
            if hr != 0 {
                crate::log::line(&format!("PrintDlgExW failed ({hr:#x})"));
                return Err("print:dialog_failed".to_string());
            }
            if pd.dwResultAction != PD_RESULT_PRINT || pd.hDC.is_null() {
                return Ok("cancelled".to_string());
            }
            // which pages
            let list: Vec<i32> = if pd.Flags & PD_CURRENTPAGE != 0 {
                vec![cur_clamped]
            } else if pd.Flags & PD_PAGENUMS != 0 {
                ranges[..pd.nPageRanges as usize]
                    .iter()
                    .flat_map(|r| r.nFromPage.min(n)..=r.nToPage.min(n))
                    .filter(|p| *p >= 1)
                    .map(|p| p as i32)
                    .collect()
            } else {
                (1..=n as i32).collect()
            };
            print_pages(app, window, pd.hDC, id, &pages, &list, title)
        })();
        if !pd.hDC.is_null() {
            DeleteDC(pd.hDC);
        }
        if !pd.hDevMode.is_null() {
            GlobalFree(pd.hDevMode);
        }
        if !pd.hDevNames.is_null() {
            GlobalFree(pd.hDevNames);
        }
        if com_init {
            CoUninitialize();
        }
        result
    }
}

unsafe fn print_pages(
    app: &AppHandle,
    window: &WebviewWindow,
    hdc: HDC,
    id: u32,
    pages: &[[f32; 2]],
    list: &[i32],
    title: &str,
) -> Result<String, String> {
    let dpi_x = GetDeviceCaps(hdc, LOGPIXELSX as i32) as f32;
    let dpi_y = GetDeviceCaps(hdc, LOGPIXELSY as i32) as f32;
    // the printable area; the DC's origin is its top-left
    let area_w = GetDeviceCaps(hdc, HORZRES as i32) as f32;
    let area_h = GetDeviceCaps(hdc, VERTRES as i32) as f32;

    let wide: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
    let mut di: DOCINFOW = std::mem::zeroed();
    di.cbSize = std::mem::size_of::<DOCINFOW>() as i32;
    di.lpszDocName = wide.as_ptr();
    if StartDocW(hdc, &di) <= 0 {
        crate::log::line("print: StartDocW failed");
        return Err("print:start_doc".into());
    }
    let core = app.state::<Core>();
    for (k, &p) in list.iter().enumerate() {
        if CANCEL.load(Ordering::SeqCst) {
            AbortDoc(hdc);
            return Ok("cancelled".into());
        }
        let Some(&[pw, ph]) = usize::try_from(p - 1).ok().and_then(|i| pages.get(i)) else {
            AbortDoc(hdc);
            return Err("print:render_failed".into());
        };
        // turned when the page and the paper disagree about orientation
        let rot = if (pw > ph) != (area_w > area_h) {
            90
        } else {
            0
        };
        let (rw, rh) = if rot == 90 { (ph, pw) } else { (pw, ph) };
        // page size in device pixels, shrunk to fit, never enlarged
        let natural_w = rw / 72.0 * dpi_x;
        let natural_h = rh / 72.0 * dpi_y;
        let fit = (area_w / natural_w).min(area_h / natural_h).min(1.0);
        let dw = natural_w * fit;
        let dh = natural_h * fit;
        let zoom = dpi_x.min(MAX_DPI) / 72.0 * fit;

        let (tx, rx) = std::sync::mpsc::channel();
        core.render_then(
            TileReq {
                doc: id,
                page: p,
                zoom,
                x: 0.0,
                y: 0.0,
                w: pw,
                h: ph,
                rot,
            },
            move |t| {
                let _ = tx.send(t);
            },
        );
        let Some(tile) = rx.recv().ok().flatten() else {
            AbortDoc(hdc);
            crate::log::line(&format!("print: page {p} didn't render"));
            return Err("print:render_failed".into());
        };
        // GDI wants BGRA
        let mut bgra = tile.rgba;
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = tile.width as i32;
        bmi.bmiHeader.biHeight = -(tile.height as i32); // top-down
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        if StartPage(hdc) <= 0 {
            AbortDoc(hdc);
            crate::log::line("print: StartPage failed");
            return Err("print:start_page".into());
        }
        SetStretchBltMode(hdc, HALFTONE);
        SetBrushOrgEx(hdc, 0, 0, std::ptr::null_mut());
        StretchDIBits(
            hdc,
            ((area_w - dw) / 2.0) as i32,
            ((area_h - dh) / 2.0) as i32,
            dw as i32,
            dh as i32,
            0,
            0,
            tile.width as i32,
            tile.height as i32,
            bgra.as_ptr().cast(),
            &bmi,
            DIB_RGB_COLORS,
            SRCCOPY,
        );
        if EndPage(hdc) <= 0 {
            AbortDoc(hdc);
            crate::log::line("print: EndPage failed");
            return Err("print:end_page".into());
        }
        let _ = window.emit(
            "print-progress",
            Progress {
                done: k + 1,
                total: list.len(),
            },
        );
    }
    EndDoc(hdc);
    Ok("printed".into())
}
