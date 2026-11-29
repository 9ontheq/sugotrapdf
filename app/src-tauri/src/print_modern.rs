// Printing through Windows' modern print dialog (Windows 10 and 11), with a
// live preview of the pages: the PrintManager desktop interop.
//
//   PrintManager (for our window) -> PrintTaskRequested -> a PrintTask whose
//   source is DocSource:
//     GetPreviewPageCollection -> Preview: Paginate (paper size from the
//       dialog's options), MakePage (a page drawn onto a DXGI surface)
//     MakeDocument -> each page drawn with Direct2D into the printer's
//       package (ID2D1PrintControl)
//
// Pages are rendered by the engine (core thread). Each page is shrunk to the
// paper's printable area (never enlarged), centered, and turned when its
// orientation differs from the paper's.

use crate::core::{Core, TileReq};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use windows::core::{implement, IInspectable, Interface, Ref, Result, HSTRING};
use windows::Foundation::{Rect, TypedEventHandler};
use windows::Graphics::Printing::{
    IPrintDocumentSource, IPrintDocumentSource_Impl, IPrintTaskOptionsCore, PrintManager,
    PrintPageDescription, PrintTask, PrintTaskCompletedEventArgs, PrintTaskOptions,
    PrintTaskRequestedEventArgs, PrintTaskSourceRequestedArgs, PrintTaskSourceRequestedHandler,
    StandardPrintTaskOptions,
};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Direct2D::Common::*;
use windows::Win32::Graphics::Direct2D::*;
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::{IDXGIDevice, IDXGISurface};
use windows::Win32::Graphics::Imaging::{CLSID_WICImagingFactory, IWICImagingFactory};
use windows::Win32::Graphics::Printing::{FinalPageCount, IPrintPreviewDxgiPackageTarget};
use windows::Win32::Storage::Xps::Printing::IPrintDocumentPackageTarget;
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::System::WinRT::Printing::{
    IPrintDocumentPageSource, IPrintDocumentPageSource_Impl, IPrintManagerInterop,
    IPrintPreviewPageCollection, IPrintPreviewPageCollection_Impl,
};

const MAX_DPI: f32 = 300.0;
const PREVIEW_DPI_FACTOR: f32 = 1.5; // preview pages a bit sharper than 96 dpi
const JOB_PAGE_CURRENT: u32 = 0xFFFF_FFFF; // JOB_PAGE_APPLICATION_DEFINED

struct Job {
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
    pages: Vec<[f32; 2]>, // points
    title: String,
    // the paper as the dialog last described it
    paper: Mutex<Option<PrintPageDescription>>,
}

// the PrintManager handler we added, removed before the next print
static REGISTERED: Mutex<Option<(PrintManager, i64)>> = Mutex::new(None);

#[derive(serde::Serialize, Clone)]
struct Progress {
    done: usize,
    total: usize,
}

// Shows the dialog; the rest happens in callbacks. Must run on the window's
// thread (main).
pub fn show(
    app: &AppHandle,
    window: WebviewWindow,
    hwnd: HWND,
    id: u32,
    pages: Vec<[f32; 2]>,
    title: String,
) -> Result<()> {
    let job = Arc::new(Job {
        app: app.clone(),
        window,
        id,
        pages,
        title,
        paper: Mutex::new(None),
    });
    let interop = windows::core::factory::<PrintManager, IPrintManagerInterop>()?;
    let manager: PrintManager = unsafe { interop.GetForWindow(hwnd)? };
    if let Some((m, token)) = REGISTERED.lock().unwrap().take() {
        let _ = m.RemovePrintTaskRequested(token);
    }
    let j = job.clone();
    let token = manager.PrintTaskRequested(&TypedEventHandler::new(
        move |_: Ref<PrintManager>, args: Ref<PrintTaskRequestedEventArgs>| {
            let args = args.ok()?;
            let jj = j.clone();
            let task = args.Request()?.CreatePrintTask(
                &HSTRING::from(j.title.as_str()),
                &PrintTaskSourceRequestedHandler::new(
                    move |a: Ref<PrintTaskSourceRequestedArgs>| {
                        let src: IPrintDocumentSource = DocSource { job: jj.clone() }.into();
                        a.ok()?.SetSource(&src)
                    },
                ),
            )?;
            configure(&task)?;
            let win = j.window.clone();
            task.Completed(&TypedEventHandler::new(
                move |_: Ref<PrintTask>, done: Ref<PrintTaskCompletedEventArgs>| {
                    // 1 abandoned, 2 canceled, 3 submitted, 4 failed
                    let c = done
                        .ok()
                        .and_then(|d| d.Completion())
                        .map(|c| c.0)
                        .unwrap_or(4);
                    let _ = win.emit("print-done", c);
                    Ok(())
                },
            ))?;
            Ok(())
        },
    ))?;
    *REGISTERED.lock().unwrap() = Some((manager, token));
    let _op: IInspectable = unsafe { interop.ShowPrintUIForWindowAsync(hwnd)? };
    Ok(())
}

// the choices the dialog offers
fn configure(task: &PrintTask) -> Result<()> {
    let o = task.Options()?;
    let shown = o.DisplayedOptions()?;
    for name in [
        StandardPrintTaskOptions::Copies()?,
        StandardPrintTaskOptions::Orientation()?,
        StandardPrintTaskOptions::MediaSize()?,
        StandardPrintTaskOptions::ColorMode()?,
        StandardPrintTaskOptions::CustomPageRanges()?,
    ] {
        let mut idx = 0;
        if !shown.IndexOf(&name, &mut idx)? {
            shown.Append(&name)?;
        }
    }
    let r = o.PageRangeOptions()?;
    r.SetAllowAllPages(true)?;
    r.SetAllowCustomSetOfPages(true)?;
    // "current page": the page the preview shows (it comes as a page range)
    let _ = r.SetAllowCurrentPage(true);
    Ok(())
}

fn description(options: &IInspectable) -> Result<PrintPageDescription> {
    let core: IPrintTaskOptionsCore = options.cast()?;
    core.GetPageDescription(1)
}

// pages the dialog asked for (its "custom" ranges), else all
fn chosen_pages(options: &IInspectable, total: usize) -> Vec<i32> {
    let all = || (1..=total as i32).collect::<Vec<_>>();
    let Ok(o) = options.cast::<PrintTaskOptions>() else {
        return all();
    };
    let Ok(ranges) = o.CustomPageRanges() else {
        return all();
    };
    let mut out = Vec::new();
    for r in ranges {
        let (Ok(a), Ok(b)) = (r.FirstPageNumber(), r.LastPageNumber()) else {
            continue;
        };
        for p in a.max(1)..=b.min(total as i32) {
            out.push(p);
        }
    }
    if out.is_empty() {
        all()
    } else {
        out
    }
}

// where a page goes on the paper: (rotation, rect in DIPs, scale of a point
// to a DIP)
fn place(page: [f32; 2], paper: &PrintPageDescription) -> (i32, D2D_RECT_F, f32) {
    let Rect {
        X,
        Y,
        Width,
        Height,
    } = paper.ImageableRect;
    let (pw, ph) = (page[0], page[1]);
    let turn = (pw > ph) != (Width > Height);
    let (rw, rh) = if turn { (ph, pw) } else { (pw, ph) };
    // points -> DIPs (1/96 in)
    let natural = 96.0 / 72.0;
    let fit = (Width / (rw * natural))
        .min(Height / (rh * natural))
        .min(1.0);
    let k = natural * fit;
    let (w, h) = (rw * k, rh * k);
    let x = X + (Width - w) / 2.0;
    let y = Y + (Height - h) / 2.0;
    (
        if turn { 90 } else { 0 },
        D2D_RECT_F {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        },
        k,
    )
}

// the page from the engine at `px_per_pt`, as BGRA
fn render(job: &Job, page: i32, rot: i32, px_per_pt: f32) -> Option<(u32, u32, Vec<u8>)> {
    let [w, h] = *job.pages.get((page - 1) as usize)?;
    let (tx, rx) = std::sync::mpsc::channel();
    job.app.state::<Core>().render_then(
        TileReq {
            doc: job.id,
            page,
            zoom: px_per_pt,
            x: 0.0,
            y: 0.0,
            w,
            h,
            rot,
        },
        move |t| {
            let _ = tx.send(t);
        },
    );
    let t = rx.recv().ok().flatten()?;
    let mut px = t.rgba;
    for p in px.chunks_exact_mut(4) {
        p.swap(0, 2);
    }
    Some((t.width, t.height, px))
}

fn d3d_device() -> Result<ID3D11Device> {
    let mut device = None;
    for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        let r = unsafe {
            D3D11CreateDevice(
                None,
                driver,
                Default::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                None,
            )
        };
        if r.is_ok() {
            if let Some(d) = device.take() {
                return Ok(d);
            }
        }
    }
    Err(windows::core::Error::from_hresult(
        windows::Win32::Foundation::E_FAIL,
    ))
}

// ---- the document source ----

#[implement(IPrintDocumentSource, IPrintDocumentPageSource)]
struct DocSource {
    job: Arc<Job>,
}

impl IPrintDocumentSource_Impl for DocSource_Impl {}

impl IPrintDocumentPageSource_Impl for DocSource_Impl {
    fn GetPreviewPageCollection(
        &self,
        target: Ref<IPrintDocumentPackageTarget>,
    ) -> Result<IPrintPreviewPageCollection> {
        let t = target.ok()?;
        let dx: IPrintPreviewDxgiPackageTarget =
            unsafe { t.GetPackageTarget(&IPrintPreviewDxgiPackageTarget::IID)? };
        Ok(Preview {
            job: self.job.clone(),
            target: dx,
            device: d3d_device()?,
        }
        .into())
    }

    fn MakeDocument(
        &self,
        options: Ref<IInspectable>,
        target: Ref<IPrintDocumentPackageTarget>,
    ) -> Result<()> {
        let options = options.ok()?;
        let target = target.ok()?;
        let paper = description(options)?;
        let list = chosen_pages(options, self.job.pages.len());
        crate::print_win::reset_cancel();

        let device = d3d_device()?;
        let dxgi: IDXGIDevice = device.cast()?;
        let factory: ID2D1Factory1 =
            unsafe { D2D1CreateFactory(D2D1_FACTORY_TYPE_MULTI_THREADED, None)? };
        let d2d = unsafe { factory.CreateDevice(&dxgi)? };
        let ctx = unsafe { d2d.CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)? };
        let wic: IWICImagingFactory =
            unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)? };
        let dpi = (paper.DpiX as f32).clamp(96.0, MAX_DPI);
        let props = D2D1_PRINT_CONTROL_PROPERTIES {
            fontSubset: D2D1_PRINT_FONT_SUBSET_MODE_DEFAULT,
            rasterDPI: dpi,
            colorSpace: D2D1_COLOR_SPACE_SRGB,
        };
        let control = unsafe { d2d.CreatePrintControl(&wic, target, Some(&props))? };
        let size = D2D_SIZE_F {
            width: paper.PageSize.Width,
            height: paper.PageSize.Height,
        };
        for (k, &p) in list.iter().enumerate() {
            // the progress toast's キャンセル: stop here, the job fails and nothing prints
            if crate::print_win::cancelled() {
                return Err(windows::core::Error::from_hresult(
                    windows::Win32::Foundation::E_ABORT,
                ));
            }
            let (rot, rect, k_pt) = place(self.job.pages[(p - 1) as usize], &paper);
            // device pixels per point at the printer's resolution
            let px_per_pt = k_pt * dpi / 96.0;
            let Some((w, h, mut px)) = render(&self.job, p, rot, px_per_pt) else {
                crate::log::line(&format!("print_modern: page {p} failed to render"));
                return Err(windows::core::Error::from_hresult(
                    windows::Win32::Foundation::E_FAIL,
                ));
            };
            // SpImage is straight alpha; premultiply for D2D1_ALPHA_MODE_PREMULTIPLIED
            for ch in px.chunks_exact_mut(4) {
                let a = ch[3] as u16;
                if a < 255 {
                    ch[0] = ((ch[0] as u16 * a + 127) / 255) as u8;
                    ch[1] = ((ch[1] as u16 * a + 127) / 255) as u8;
                    ch[2] = ((ch[2] as u16 * a + 127) / 255) as u8;
                }
            }
            unsafe {
                let bmp = ctx.CreateBitmap(
                    D2D_SIZE_U {
                        width: w,
                        height: h,
                    },
                    Some(px.as_ptr().cast()),
                    w * 4,
                    &D2D1_BITMAP_PROPERTIES1 {
                        pixelFormat: D2D1_PIXEL_FORMAT {
                            format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                        },
                        dpiX: 96.0,
                        dpiY: 96.0,
                        bitmapOptions: D2D1_BITMAP_OPTIONS_NONE,
                        colorContext: std::mem::ManuallyDrop::new(None),
                    },
                )?;
                let list = ctx.CreateCommandList()?;
                ctx.SetTarget(&list);
                ctx.BeginDraw();
                ctx.DrawBitmap(
                    &bmp,
                    Some(&rect),
                    1.0,
                    D2D1_INTERPOLATION_MODE_HIGH_QUALITY_CUBIC,
                    None,
                    None,
                );
                ctx.EndDraw(None, None)?;
                list.Close()?;
                control.AddPage(&list, size, None, None, None)?;
            }
            let _ = self.job.window.emit(
                "print-progress",
                Progress {
                    done: k + 1,
                    total: list.len(),
                },
            );
        }
        unsafe { control.Close() }
    }
}

// ---- the preview ----

#[implement(IPrintPreviewPageCollection)]
struct Preview {
    job: Arc<Job>,
    target: IPrintPreviewDxgiPackageTarget,
    device: ID3D11Device,
}

impl IPrintPreviewPageCollection_Impl for Preview_Impl {
    fn Paginate(&self, _current: u32, options: Ref<IInspectable>) -> Result<()> {
        let paper = description(options.ok()?)?;
        *self.job.paper.lock().unwrap() = Some(paper);
        // the dialog paginates on its own whenever its options change; asking
        // it to redraw from here would start that over
        unsafe {
            self.target
                .SetJobPageCount(FinalPageCount, self.job.pages.len() as u32)
        }
    }

    fn MakePage(&self, desired: u32, width: f32, height: f32) -> Result<()> {
        // "the app's choice": the first page, reported as page 1 (not as that
        // special number, or the dialog can't tell which page it shows)
        let desired = if desired == JOB_PAGE_CURRENT {
            1
        } else {
            desired
        };
        let page = desired as i32;
        let Some(paper) = *self.job.paper.lock().unwrap() else {
            return Ok(());
        };
        if !(paper.PageSize.Width.is_finite() && paper.PageSize.Width > 0.0) {
            return Ok(());
        }
        // the preview surface: width × height DIPs, drawn a bit finer, capped safely
        let s = PREVIEW_DPI_FACTOR;
        let (sw, sh) = (
            (width * s).round().clamp(1.0, 4096.0) as u32,
            (height * s).round().clamp(1.0, 4096.0) as u32,
        );
        let Some(buf_len) = (sw as usize)
            .checked_mul(sh as usize)
            .and_then(|n| n.checked_mul(4))
        else {
            return Ok(());
        };
        let mut canvas = vec![255u8; buf_len];
        // paper DIPs -> surface pixels
        let k = sw as f32 / paper.PageSize.Width;
        if let Some(&pg) = self.job.pages.get((page - 1) as usize) {
            let (rot, rect, k_pt) = place(pg, &paper);
            if let Some((w, h, px)) = render(&self.job, page, rot, k_pt * k) {
                let x0 = (rect.left * k).round() as i64;
                let y0 = (rect.top * k).round() as i64;
                for row in 0..h as i64 {
                    let y = y0 + row;
                    if y < 0 || y >= sh as i64 {
                        continue;
                    }
                    for col in 0..w as i64 {
                        let x = x0 + col;
                        if x < 0 || x >= sw as i64 {
                            continue;
                        }
                        let src = ((row * w as i64 + col) * 4) as usize;
                        let dst = ((y * sw as i64 + x) * 4) as usize;
                        canvas[dst..dst + 4].copy_from_slice(&px[src..src + 4]);
                    }
                }
            }
        }
        let desc = D3D11_TEXTURE2D_DESC {
            Width: sw,
            Height: sh,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let data = D3D11_SUBRESOURCE_DATA {
            pSysMem: canvas.as_ptr().cast(),
            SysMemPitch: sw * 4,
            SysMemSlicePitch: 0,
        };
        let mut tex = None;
        unsafe {
            self.device
                .CreateTexture2D(&desc, Some(&data), Some(&mut tex))?;
            let surface: IDXGISurface = tex.unwrap().cast()?;
            self.target.DrawPage(desired, &surface, 96.0 * s, 96.0 * s)
        }
    }
}
