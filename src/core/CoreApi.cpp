/* Copyright 2026 the SumatraPDF project authors (see AUTHORS file).
   License: GPLv3 */

#include "base/Base.h"
#include "base/GuessFileType.h"
#include "base/Pixmap.h"
#include "base/File.h"
#include "base/UITask.h"

#include "gui/UIModels.h"

#include "Settings.h"
#include "AppSettings.h"
#include "DocProperties.h"
#include "Annotation.h"
extern "C" {
#include <mupdf/fitz.h>
#include <mupdf/pdf.h>
}
#include "EngineBase.h"
#include "EngineAll.h"
#include "TextSelection.h"
#include "ProgressUpdateUI.h"
#include "TextSearch.h"

#include "ImageReader.h"
#include "PdfCreator.h"
#include "AnnotationsExport.h"
#include "PdfSync.h"

#include "CoreApi.h"
#include <cmath>
#include <climits>

struct IdSlot {
    Annotation* ptr;
    u32 id;
};

struct SpDoc {
    EngineBase* engine = nullptr;
    TextSelection* sel = nullptr;
    int selUnit = 0;
    // SyncTeX / pdfsync, made on first use; while there's no sync file yet
    // (not compiled with -synctex=1) every call looks again
    Synchronizer* sync = nullptr;
    // Opaque monotonic 32-bit IDs for annotations and form widgets so raw heap
    // pointers are never exposed across FFI/JSON (prevents ASLR leak, JS double
    // 53-bit precision loss, and makes ID ordering strictly monotonic).
    Vec<IdSlot> annotIds;
    u32 nextAnnotId = 1;
    Vec<IdSlot> widgetIds;
    u32 nextWidgetId = 1;
};

static float FiniteOr(float v, float fallback = 0.0f) {
    return std::isfinite(v) ? v : fallback;
}

static u32 AssignId(Vec<IdSlot>& table, u32& nextId, Annotation* ptr) {
    for (int i = 0; i < len(table); i++) {
        if (table[i].ptr == ptr) {
            return table[i].id;
        }
    }
    u32 id = nextId++;
    if (nextId == 0) {
        nextId = 1;
    }
    VecAppend(table, IdSlot{ptr, id});
    return id;
}

static void PruneIds(Vec<IdSlot>& table, const Vec<Annotation*>& live) {
    Vec<IdSlot> kept;
    for (int i = 0; i < len(table); i++) {
        bool alive = false;
        for (Annotation* a : live) {
            if (a == table[i].ptr) {
                alive = true;
                break;
            }
        }
        if (alive) {
            VecAppend(kept, table[i]);
        }
    }
    table = std::move(kept);
}

static Annotation* LookupById(const Vec<IdSlot>& table, const Vec<Annotation*>& live, double id) {
    if (!std::isfinite(id) || id < 1.0 || id > 4294967295.0) {
        return nullptr;
    }
    u32 want = (u32)id;
    for (int i = 0; i < len(table); i++) {
        if (table[i].id == want) {
            Annotation* p = table[i].ptr;
            for (Annotation* a : live) {
                if (a == p) {
                    return a;
                }
            }
            return nullptr;
        }
    }
    return nullptr;
}

// gives the engine the password we were handed once; asked again means it
// was wrong
struct OnePasswordUI : PasswordUI {
    Str pw;
    int asked = 0;

    Str GetPassword(Str, u8*, u8[32], bool* saveKey) override {
        *saveKey = false;
        asked++;
        if (asked > 1) {
            return {};
        }
        return str::Dup(pw);
    }
};

#if OS_WIN
// the crash log, as a wide path ready for the filter (which must not allocate)
static WCHAR gCrashLog[MAX_PATH];

// last chance: one line with what and where, e.g.
// "crash: exception 0xC0000005 at exe+0x1a2b3c (thread 1234)"
static LONG WINAPI CrashFilter(EXCEPTION_POINTERS* ep) {
    if (!gCrashLog[0] || !ep || !ep->ExceptionRecord) {
        return EXCEPTION_CONTINUE_SEARCH;
    }
    auto addr = (uintptr_t)ep->ExceptionRecord->ExceptionAddress;
    auto base = (uintptr_t)GetModuleHandleW(nullptr);
    char line[200];
    int n = wsprintfA(line, "crash: exception 0x%08lX at exe+0x%Ix (thread %lu)\r\n",
                      ep->ExceptionRecord->ExceptionCode, addr - base, GetCurrentThreadId());
    HANDLE h = CreateFileW(gCrashLog, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
        DWORD written = 0;
        WriteFile(h, line, (DWORD)n, &written, nullptr);
        CloseHandle(h);
    }
    return EXCEPTION_CONTINUE_SEARCH;
}
#endif

void sp_set_crash_log(const char* path, int pathLen) {
#if OS_WIN
    int n = MultiByteToWideChar(CP_UTF8, 0, path, pathLen, gCrashLog, MAX_PATH - 1);
    gCrashLog[n > 0 ? n : 0] = 0;
    SetUnhandledExceptionFilter(CrashFilter);
    // room to run the filter after a stack overflow
    ULONG guarantee = 64 * 1024;
    SetThreadStackGuarantee(&guarantee);
#else
    (void)path;
    (void)pathLen;
#endif
}

int sp_init(void) {
#if OS_WIN
    // the image engine draws with GDI+ and decodes some formats with WIC (COM);
    // SumatraPDF starts both in WinMain. Without them the first image crashes.
    // Kept for the life of the process, like SumatraPDF's.
    static Gdiplus::GdiplusStartupInput gdipIn;
    static ULONG_PTR gdipToken = 0;
    if (!gdipToken) {
        Gdiplus::GdiplusStartup(&gdipToken, &gdipIn, nullptr);
    }
    // this is the core thread: every engine call runs on it
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
#endif
    uitask::Initialize(uitask::Dispatch::Queue);
    // SumatraPDF's settings at their defaults: shared code reads some of them
    // (e.g. the default annotation author). Ours live in the app (settings.json).
    if (!gSettings) {
        gSettings = NewSettings({});
    }
    return 1;
}

void sp_set_wakeup(void (*fn)(void)) {
    uitask::SetWakeupFn(fn);
}

void sp_drain(void) {
    uitask::DrainQueue();
    ResetTempArena();
}

SpDoc* sp_doc_open_ex(const char* path, int pathLen, const char* pw, int pwLen, int* err) {
    OnePasswordUI pwdUI;
    pwdUI.pw = pw ? Str(pw, pwLen) : Str();

    // engines take a NUL-terminated path
    Str p = str::Dup(Str(path, pathLen));
    EngineBase* engine = CreateEngineFromFile(p, &pwdUI, true);
    str::Free(p);
    ResetTempArena();

    if (!engine) {
        int e = SP_OPEN_FAILED;
        if (pwdUI.asked > 0) {
            e = len(pwdUI.pw) == 0 ? SP_OPEN_NEEDS_PASSWORD : SP_OPEN_WRONG_PASSWORD;
        }
        if (err) {
            *err = e;
        }
        return nullptr;
    }

    if (err) {
        *err = SP_OPEN_OK;
    }
    auto doc = new SpDoc();
    doc->engine = engine;
    return doc;
}

SpDoc* sp_doc_open(const char* path, int pathLen) {
    return sp_doc_open_ex(path, pathLen, nullptr, 0, nullptr);
}

void sp_doc_close(SpDoc* doc) {
    if (!doc) {
        return;
    }
    delete doc->sel;
    delete doc->sync;
    doc->engine->Release();
    delete doc;
}

int sp_doc_page_count(SpDoc* doc) {
    return doc ? doc->engine->PageCount() : 0;
}

int sp_doc_page_size(SpDoc* doc, int pageNo, float* dx, float* dy) {
    if (!doc || pageNo < 1 || pageNo > doc->engine->PageCount()) {
        return 0;
    }
    RectF r = doc->engine->PageMediabox(pageNo);
    *dx = r.dx;
    *dy = r.dy;
    return 1;
}

// Engine pixmaps are BGRA8 (often premultiplied) or BGR8; the web canvas
// wants straight RGBA8, e.g. B,G,R,A = 10,20,30,255 -> 30,20,10,255
static bool PixmapToRgba(const Pixmap* src, SpImage* out) {
    // Windows only: low-color pages (e.g. black text) come back as GDI palette
    // DIBs we can't read directly; copy them out as 32bpp first
    Pixmap* owned = nullptr;
    if (src->format == PixmapFormat::Native) {
#if OS_WIN
        owned = PixmapCopyAs32bppDIB(src);
#endif
        if (!owned) {
            return false;
        }
        src = owned;
    }

    int w = src->width;
    int h = src->height;
    int bpp = PixmapBytesPerPixel(src->format);
    if (w <= 0 || h <= 0 || w > 16384 || h > 16384 || bpp < 3 ||
        (size_t)w > SIZE_MAX / 4 / (size_t)h) {
        FreePixmap(owned);
        return false;
    }
    bool isRgb = src->format == PixmapFormat::RGBA8;
    bool unpremultiply = src->premultiplied && src->hasAlpha;
    u8* dst = (u8*)malloc((size_t)w * (size_t)h * 4);
    if (!dst) {
        FreePixmap(owned);
        return false;
    }

    for (int y = 0; y < h; y++) {
        const u8* s = src->data + (size_t)y * (size_t)src->stride;
        u8* d = dst + (size_t)y * (size_t)w * 4;
        for (int x = 0; x < w; x++) {
            u8 a = (bpp == 4 && src->hasAlpha) ? s[3] : 255;
            u8 r = isRgb ? s[0] : s[2];
            u8 g = s[1];
            u8 b = isRgb ? s[2] : s[0];
            if (unpremultiply && a != 0 && a != 255) {
                r = (u8)std::min(255, ((int)r * 255 + a / 2) / a);
                g = (u8)std::min(255, ((int)g * 255 + a / 2) / a);
                b = (u8)std::min(255, ((int)b * 255 + a / 2) / a);
            }
            d[0] = r;
            d[1] = g;
            d[2] = b;
            d[3] = a;
            s += bpp;
            d += 4;
        }
    }

    out->width = w;
    out->height = h;
    out->data = dst;
    FreePixmap(owned);
    return true;
}

int sp_doc_render(SpDoc* doc, int pageNo, float zoom, int rotation, const SpRect* pageRect, SpImage* out) {
    if (!doc || !out || pageNo < 1 || pageNo > doc->engine->PageCount()) {
        return 0;
    }
    if (!std::isfinite(zoom) || zoom <= 0.0f || zoom > 64.0f) {
        return 0;
    }

    RectF r;
    RectF* rp = nullptr;
    if (pageRect) {
        if (!std::isfinite(pageRect->x) || !std::isfinite(pageRect->y) || !std::isfinite(pageRect->dx) ||
            !std::isfinite(pageRect->dy) || pageRect->dx <= 0.0f || pageRect->dy <= 0.0f) {
            return 0;
        }
        // our page space starts at (0, 0); the engine's at the mediabox origin
        RectF box = doc->engine->PageMediabox(pageNo);
        r = RectF(box.x + pageRect->x, box.y + pageRect->y, pageRect->dx, pageRect->dy);
        rp = &r;
    }

    RenderPageArgs args(pageNo, zoom, rotation, rp);
    Pixmap* pixmap = doc->engine->RenderPage(args);
    ResetTempArena();
    if (!pixmap) {
        return 0;
    }

    bool ok = PixmapToRgba(pixmap, out);
    FreePixmap(pixmap);
    return ok ? 1 : 0;
}

void sp_image_free(SpImage* img) {
    if (!img) {
        return;
    }
    free(img->data);
    img->data = nullptr;
}

// JSON string literal: quotes, backslashes and control characters escaped,
// e.g. 1 "Intro" -> "1 \"Intro\""
static void AppendJsonStr(str::Builder& b, Str s) {
    b.AppendChar('"');
    for (int i = 0; i < s.len; i++) {
        u8 c = (u8)s.s[i];
        if (c == '"' || c == '\\') {
            b.AppendChar('\\');
            b.AppendChar((char)c);
            continue;
        }
        if (c < 0x20) {
            b.Append(str::FormatTemp("\\u%04x", (int)c));
            continue;
        }
        b.AppendChar((char)c);
    }
    b.AppendChar('"');
}

static PointF PageOrigin(SpDoc* doc, int pageNo);
static bool ValidPage(SpDoc* doc, int pageNo);

static void AppendTocItems(str::Builder& b, SpDoc* doc, TocItem* item) {
    b.AppendChar('[');
    for (bool first = true; item; item = item->next, first = false) {
        if (!first) {
            b.AppendChar(',');
        }
        b.Append(StrL("{\"t\":"));
        AppendJsonStr(b, item->title);
        // o: open at first (the document says so); y: where on the page the
        // entry points, top-left origin, -1 if unknown
        float y = -1;
        if (item->dest && ValidPage(doc, item->pageNo)) {
            RectF r = item->dest->GetRect();
            if (std::isfinite(r.y) && r.y > 0) {
                y = FiniteOr(r.y - PageOrigin(doc, item->pageNo).y, -1.0f);
                if (y < 0) {
                    y = 0;
                }
            }
        }
        // a: an attachment's number (open it with sp_doc_save_attachment)
        int att = -1;
        if (item->dest && item->dest->GetKind() == kindDestinationAttachment) {
            att = ((PageDestination*)item->dest)->attachmentNo;
        }
        b.Append(str::FormatTemp(",\"p\":%d,\"o\":%d,\"y\":%g,\"a\":%d,\"c\":", item->pageNo,
                                 item->isOpenDefault ? 1 : 0, FiniteOr(y, -1.0f), att));
        AppendTocItems(b, doc, item->child);
        b.AppendChar('}');
    }
    b.AppendChar(']');
}

int sp_doc_toc(SpDoc* doc, char** json, int* jsonLen) {
    if (!doc || !json || !jsonLen) {
        return 0;
    }

    // the root is a placeholder; the entries are its children
    TocTree* toc = doc->engine->GetToc();
    TocItem* first = toc && toc->root ? toc->root->child : nullptr;

    str::Builder b;
    AppendTocItems(b, doc, first);
    *jsonLen = b.len;
    *json = (char*)malloc((size_t)b.len + 1);
    if (*json) {
        if (b.len > 0) {
            memcpy(*json, b.els, (size_t)b.len);
        }
        (*json)[b.len] = 0;
    }
    ResetTempArena();
    return *json ? 1 : 0;
}

void sp_free(void* p) {
    free(p);
}

// ---- helpers for JSON results ----

static int TakeJson(str::Builder& b, char** json, int* jsonLen) {
    *jsonLen = b.len;
    *json = (char*)malloc((size_t)b.len + 1);
    if (!*json) {
        *jsonLen = 0;
        return 0;
    }
    if (b.len > 0) {
        memcpy(*json, b.els, (size_t)b.len);
    }
    (*json)[b.len] = 0;
    return 1;
}

// [x,y,w,h] of r moved into our page space (origin at the mediabox's)
static void AppendRect(str::Builder& b, RectF r, PointF origin) {
    b.Append(str::FormatTemp("[%.2f,%.2f,%.2f,%.2f]", FiniteOr(r.x - origin.x), FiniteOr(r.y - origin.y),
                             FiniteOr(r.dx), FiniteOr(r.dy)));
}

static PointF PageOrigin(SpDoc* doc, int pageNo) {
    RectF box = doc->engine->PageMediabox(pageNo);
    return PointF(box.x, box.y);
}

static bool ValidPage(SpDoc* doc, int pageNo) {
    return doc && pageNo >= 1 && pageNo <= doc->engine->PageCount();
}

// ---- links ----

int sp_doc_links(SpDoc* doc, int pageNo, char** json, int* jsonLen) {
    if (!ValidPage(doc, pageNo) || !json || !jsonLen) {
        return 0;
    }

    PointF origin = PageOrigin(doc, pageNo);
    // gathered first: looking at another page (its origin) while walking
    // this page's elements could change them under us
    struct L {
        RectF r;
        int target;
        float ty;
        Str url;
    };
    Vec<L> links;
    // the engine has a page's links once it's fully loaded (a render does
    // that); asked before the first render, load it now
    doc->engine->BenchLoadPage(pageNo);
    for (IPageElement* el : doc->engine->GetElements(pageNo)) {
        IPageDestination* dest = el->AsLink();
        if (!dest) {
            continue;
        }
        L l;
        l.r = el->GetRect();
        l.target = dest->pageNo > 0 ? dest->pageNo : 0;
        l.ty = l.target > 0 ? dest->GetRect().y : -1;
        l.url = str::Dup(PageDestHasAddress(dest) ? dest->GetValue() : Str());
        VecAppend(links, l);
    }
    str::Builder b;
    b.AppendChar('[');
    for (int i = 0; i < len(links); i++) {
        L& l = links[i];
        if (i > 0) {
            b.AppendChar(',');
        }
        b.Append(StrL("{\"r\":"));
        AppendRect(b, l.r, origin);
        // where on the target page it points (top-left origin), -1 unknown
        float ty = -1;
        if (l.ty > 0 && ValidPage(doc, l.target)) {
            ty = l.ty - PageOrigin(doc, l.target).y;
        }
        b.Append(str::FormatTemp(",\"page\":%d,\"y\":%d,\"url\":", l.target, (int)ty));
        AppendJsonStr(b, l.url);
        b.AppendChar('}');
        str::Free(l.url);
    }
    b.AppendChar(']');
    int ok = TakeJson(b, json, jsonLen);
    ResetTempArena();
    return ok;
}

// ---- content box (fit content) ----

int sp_doc_content_box(SpDoc* doc, int pageNo, SpRect* out) {
    if (!doc || !out || pageNo < 1 || pageNo > doc->engine->PageCount()) {
        return 0;
    }
    RectF box = doc->engine->PageMediabox(pageNo);
    RectF c = doc->engine->PageContentBox(pageNo);
    ResetTempArena();
    if (c.IsEmpty()) {
        c = box;
    }
    *out = SpRect{c.x - box.x, c.y - box.y, c.dx, c.dy};
    return 1;
}

// ---- properties ----

int sp_doc_props(SpDoc* doc, char** json, int* jsonLen) {
    if (!doc || !json || !jsonLen) {
        return 0;
    }
    Props props;
    doc->engine->GetProperties(props);
    str::Builder b;
    b.AppendChar('[');
    bool first = true;
    for (const PropValue& p : props) {
        if (!first) {
            b.AppendChar(',');
        }
        first = false;
        b.Append(StrL("{\"k\":"));
        AppendJsonStr(b, PropNameTemp(p.prop));
        b.Append(StrL(",\"v\":"));
        AppendJsonStr(b, p.val);
        b.AppendChar('}');
    }
    b.AppendChar(']');
    int ok = TakeJson(b, json, jsonLen);
    ResetTempArena();
    return ok;
}

// ---- search ----

struct SpSearch {
    SpDoc* doc = nullptr;
    TextSearch* ts = nullptr;
    Str text;
    bool started = false;
    bool done = false;
};

SpSearch* sp_search_start(SpDoc* doc, const char* text, int textLen, int flags) {
    if (!doc || !text || textLen <= 0) {
        return nullptr;
    }
    auto s = new SpSearch();
    s->doc = doc;
    s->ts = new TextSearch(doc->engine);
    s->ts->SetDirection(TextSearch::Direction::Forward);
    s->ts->SetMatchCase((flags & SP_FIND_MATCH_CASE) != 0);
    s->ts->SetMatchWholeWord((flags & SP_FIND_WHOLE_WORD) != 0);
    s->text = str::Dup(Str(text, textLen));
    return s;
}

// one match: the rects it covers, on the page of its first rect
static void AppendHit(str::Builder& b, SpDoc* doc, Vec<TextSel>* hit) {
    int pageNo = len(*hit) > 0 ? (*hit)[0].pageNo : 0;
    b.Append(str::FormatTemp("{\"p\":%d,\"r\":[", pageNo));
    bool first = true;
    for (TextSel& t : *hit) {
        if (!first) {
            b.AppendChar(',');
        }
        first = false;
        Rect r = t.rect;
        AppendRect(b, RectF((float)r.x, (float)r.y, (float)r.dx, (float)r.dy), PageOrigin(doc, t.pageNo));
    }
    b.Append(StrL("]}"));
}

// hits per step at most, so one step's JSON stays small
constexpr int kMaxHitsPerStep = 500;

int sp_search_step(SpSearch* s, int sliceMs, char** json, int* jsonLen) {
    if (json) {
        *json = nullptr;
    }
    if (jsonLen) {
        *jsonLen = 0;
    }
    if (!s || !json || !jsonLen) {
        return 1;
    }

    str::Builder b;
    b.Append(StrL("{\"hits\":["));
    int nHits = 0;
    s->ts->StartSlice(sliceMs);
    while (!s->done && nHits < kMaxHitsPerStep) {
        Vec<TextSel>* hit = nullptr;
        if (!s->started) {
            s->started = true;
            hit = s->ts->FindFirst(1, s->text);
        } else if (s->ts->paused) {
            hit = s->ts->Resume();
        } else {
            hit = s->ts->FindNext();
        }

        if (hit) {
            if (nHits > 0) {
                b.AppendChar(',');
            }
            AppendHit(b, s->doc, hit);
            nHits++;
            if (s->ts->SliceUsedUp()) {
                break;
            }
            continue;
        }
        if (s->ts->paused) {
            break; // out of time; the next step resumes
        }
        s->done = true;
    }
    int page = s->done ? s->doc->engine->PageCount() : s->ts->GetCurrentPageNo();
    b.Append(str::FormatTemp("],\"page\":%d}", page));
    TakeJson(b, json, jsonLen);
    ResetTempArena();
    return s->done ? 1 : 0;
}

void sp_search_free(SpSearch* s) {
    if (!s) {
        return;
    }
    delete s->ts;
    str::Free(s->text);
    delete s;
}

// ---- text selection ----

static TextSelection* Sel(SpDoc* doc) {
    if (!doc->sel) {
        doc->sel = new TextSelection(doc->engine);
    }
    return doc->sel;
}

int sp_sel_over_text(SpDoc* doc, int pageNo, float x, float y) {
    if (!ValidPage(doc, pageNo)) {
        return 0;
    }
    PointF o = PageOrigin(doc, pageNo);
    int over = Sel(doc)->IsOverGlyph(pageNo, x + o.x, y + o.y) ? 1 : 0;
    ResetTempArena();
    return over;
}

void sp_sel_start(SpDoc* doc, int pageNo, float x, float y, int unit) {
    if (!ValidPage(doc, pageNo)) {
        return;
    }
    PointF o = PageOrigin(doc, pageNo);
    TextSelection* sel = Sel(doc);
    sel->Reset();
    doc->selUnit = unit;
    if (unit == SP_SEL_WORD) {
        sel->SelectWordAt(pageNo, x + o.x, y + o.y);
    } else if (unit == SP_SEL_LINE) {
        sel->SelectLineAt(pageNo, x + o.x, y + o.y);
    } else {
        sel->StartAt(pageNo, x + o.x, y + o.y);
    }
    ResetTempArena();
}

void sp_sel_extend(SpDoc* doc, int pageNo, float x, float y) {
    if (!ValidPage(doc, pageNo)) {
        return;
    }
    PointF o = PageOrigin(doc, pageNo);
    TextSelection* sel = Sel(doc);
    if (doc->selUnit == SP_SEL_CHAR) {
        sel->SelectUpTo(pageNo, x + o.x, y + o.y);
    } else {
        sel->SelectWordsUpTo(pageNo, x + o.x, y + o.y);
    }
    ResetTempArena();
}

void sp_sel_extend_by(SpDoc* doc, int unit, int delta) {
    if (!doc || !doc->sel) {
        return;
    }
    TextSelectUnit u = unit == 2 ? TextSelectUnit::Line : unit == 1 ? TextSelectUnit::Word : TextSelectUnit::Glyph;
    doc->sel->ExtendBy(u, delta);
    ResetTempArena();
}

void sp_sel_pages(SpDoc* doc, int first, int last) {
    if (!ValidPage(doc, first) || !ValidPage(doc, last)) {
        return;
    }
    TextSelection* sel = Sel(doc);
    sel->Reset();
    doc->selUnit = SP_SEL_CHAR;
    sel->StartAt(first, 0);
    // -1: the last glyph of the page
    sel->SelectUpTo(last, -1);
    ResetTempArena();
}

void sp_sel_clear(SpDoc* doc) {
    if (doc && doc->sel) {
        doc->sel->Reset();
    }
}

int sp_sel_rects(SpDoc* doc, char** json, int* jsonLen) {
    if (!doc || !json || !jsonLen) {
        return 0;
    }
    str::Builder b;
    b.AppendChar('[');
    if (doc->sel) {
        bool first = true;
        for (TextSel& t : doc->sel->result) {
            if (!first) {
                b.AppendChar(',');
            }
            first = false;
            b.Append(str::FormatTemp("{\"p\":%d,\"r\":", t.pageNo));
            Rect r = t.rect;
            AppendRect(b, RectF((float)r.x, (float)r.y, (float)r.dx, (float)r.dy), PageOrigin(doc, t.pageNo));
            b.AppendChar('}');
        }
    }
    b.AppendChar(']');
    int ok = TakeJson(b, json, jsonLen);
    ResetTempArena();
    return ok;
}

int sp_sel_text(SpDoc* doc, char** text, int* textLen) {
    if (!doc || !doc->sel || !text || !textLen) {
        return 0;
    }
    TempStr t = doc->sel->ExtractTextTemp(StrL("\n"));
    str::Builder b;
    b.Append(t);
    int ok = TakeJson(b, text, textLen);
    ResetTempArena();
    return ok;
}

// ---- annotations ----

static AnnotationType MarkupType(Str t) {
    if (str::Eq(t, StrL("underline"))) {
        return AnnotationType::Underline;
    }
    if (str::Eq(t, StrL("strikeout"))) {
        return AnnotationType::StrikeOut;
    }
    if (str::Eq(t, StrL("squiggly"))) {
        return AnnotationType::Squiggly;
    }
    if (str::Eq(t, StrL("highlight"))) {
        return AnnotationType::Highlight;
    }
    // a redaction mark over the selected text
    if (str::Eq(t, StrL("redact"))) {
        return AnnotationType::Redact;
    }
    return AnnotationType::Unknown;
}

static AnnotationType ShapeType(Str t) {
    if (str::Eq(t, StrL("text"))) {
        return AnnotationType::Text;
    }
    if (str::Eq(t, StrL("freetext"))) {
        return AnnotationType::FreeText;
    }
    if (str::Eq(t, StrL("square"))) {
        return AnnotationType::Square;
    }
    if (str::Eq(t, StrL("circle"))) {
        return AnnotationType::Circle;
    }
    if (str::Eq(t, StrL("line"))) {
        return AnnotationType::Line;
    }
    if (str::Eq(t, StrL("ink"))) {
        return AnnotationType::Ink;
    }
    if (str::Eq(t, StrL("stamp"))) {
        return AnnotationType::Stamp;
    }
    if (str::Eq(t, StrL("polygon"))) {
        return AnnotationType::Polygon;
    }
    if (str::Eq(t, StrL("polyline"))) {
        return AnnotationType::PolyLine;
    }
    if (str::Eq(t, StrL("caret"))) {
        return AnnotationType::Caret;
    }
    if (str::Eq(t, StrL("redact"))) {
        return AnnotationType::Redact;
    }
    return AnnotationType::Unknown;
}

// our names for the types we show; others keep the engine's
static Str TypeName(AnnotationType t) {
    switch (t) {
        case AnnotationType::Highlight:
            return StrL("highlight");
        case AnnotationType::Underline:
            return StrL("underline");
        case AnnotationType::StrikeOut:
            return StrL("strikeout");
        case AnnotationType::Squiggly:
            return StrL("squiggly");
        case AnnotationType::Text:
            return StrL("text");
        case AnnotationType::FreeText:
            return StrL("freetext");
        case AnnotationType::Square:
            return StrL("square");
        case AnnotationType::Circle:
            return StrL("circle");
        case AnnotationType::Line:
            return StrL("line");
        case AnnotationType::Ink:
            return StrL("ink");
        case AnnotationType::Stamp:
            return StrL("stamp");
        case AnnotationType::Polygon:
            return StrL("polygon");
        case AnnotationType::PolyLine:
            return StrL("polyline");
        case AnnotationType::Caret:
            return StrL("caret");
        case AnnotationType::FileAttachment:
            return StrL("attachment");
        case AnnotationType::Redact:
            return StrL("redact");
        default:
            return AnnotationTypeName(t);
    }
}

// "#rrggbb" -> PdfColor; false for anything else
static bool ParsePdfColor(const char* s, PdfColor* out) {
    if (!s || !*s) {
        return false;
    }
    ParsedColor pc;
    ParseColor(pc, Str(s));
    if (!pc.parsedOk) {
        return false;
    }
    *out = pc.pdfCol;
    return true;
}

static void AppendPdfColor(str::Builder& b, PdfColor c) {
    if (c == (PdfColor)kColorUnset || c == 0) {
        b.Append(StrL("\"\""));
        return;
    }
    b.Append(str::FormatTemp("\"#%02x%02x%02x\"", (int)((c >> 16) & 0xff), (int)((c >> 8) & 0xff), (int)(c & 0xff)));
}

// the live annotation with this opaque id, or null
static Annotation* FindAnnot(SpDoc* doc, double id) {
    Vec<Annotation*> all;
    EngineGetAnnotations(doc->engine, all);
    return LookupById(doc->annotIds, all, id);
}

int sp_annot_supported(SpDoc* doc) {
    return doc && EngineSupportsAnnotations(doc->engine) ? 1 : 0;
}

int sp_annot_list(SpDoc* doc, char** json, int* jsonLen) {
    if (!doc || !json || !jsonLen) {
        return 0;
    }
    Vec<Annotation*> all;
    EngineGetAnnotations(doc->engine, all);
    PruneIds(doc->annotIds, all);
    str::Builder b;
    b.AppendChar('[');
    bool first = true;
    for (Annotation* a : all) {
        AnnotationType t = Type(a);
        // links, form fields and popups aren't the reader's annotations
        if (t == AnnotationType::Link || t == AnnotationType::Widget || t == AnnotationType::Popup) {
            continue;
        }
        if (!first) {
            b.AppendChar(',');
        }
        first = false;
        int pageNo = PageNo(a);
        u32 aid = AssignId(doc->annotIds, doc->nextAnnotId, a);
        b.Append(str::FormatTemp("{\"id\":%u,\"type\":", (unsigned)aid));
        AppendJsonStr(b, TypeName(t));
        b.Append(str::FormatTemp(",\"p\":%d,\"r\":", pageNo));
        AppendRect(b, GetBounds(a), PageOrigin(doc, pageNo));
        b.Append(StrL(",\"color\":"));
        AppendPdfColor(b, GetColor(a));
        b.Append(StrL(",\"text\":"));
        AppendJsonStr(b, Contents(a));
        b.Append(StrL(",\"author\":"));
        AppendJsonStr(b, Author(a));
        b.Append(str::FormatTemp(",\"modified\":%lld,\"rr\":", (long long)ModificationDate(a)));
        AppendRect(b, GetRect(a), PageOrigin(doc, pageNo));
        b.Append(AnnotationCanBeMoved(t) ? StrL(",\"move\":true") : StrL(",\"move\":false"));
        b.Append(AnnotationCanBeResized(t) ? StrL(",\"resize\":true}") : StrL(",\"resize\":false}"));
    }
    b.AppendChar(']');
    int ok = TakeJson(b, json, jsonLen);
    ResetTempArena();
    return ok;
}

int sp_annot_markup(SpDoc* doc, const char* type, const char* color) {
    if (!doc || !doc->sel || len(doc->sel->result) == 0) {
        return 0;
    }
    AnnotationType t = MarkupType(Str(type));
    if (t == AnnotationType::Unknown) {
        return 0;
    }
    PdfColor col = 0;
    bool hasCol = ParsePdfColor(color, &col);

    // the pages the selection covers, in order
    Vec<int> pages;
    for (TextSel& sel : doc->sel->result) {
        if (len(pages) == 0 || pages[len(pages) - 1] != sel.pageNo) {
            VecAppend(pages, sel.pageNo);
        }
    }

    TempStr text = doc->sel->ExtractTextTemp(StrL("\n"));
    EngineMupdfBeginOperation(doc->engine, "Mark up selection");
    int n = 0;
    for (int pageNo : pages) {
        Vec<RectF> rects;
        for (TextSel& sel : doc->sel->result) {
            if (sel.pageNo == pageNo) {
                VecAppend(rects, ToRectF(sel.rect));
            }
        }
        AnnotCreateArgs args;
        args.annotType = t;
        args.content = text;
        Annotation* a = EngineMupdfCreateAnnotation(doc->engine, pageNo, PointF{}, &args);
        if (!a) {
            continue;
        }
        SetQuadPointsAsRect(a, rects);
        if (hasCol) {
            SetColor(a, col);
        }
        a->bounds = GetBounds(a);
        n++;
    }
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return n;
}

int sp_annot_create(SpDoc* doc, const char* type, int pageNo, const SpRect* rect, const char* color, const char* text,
                    const int* counts, int nStrokes, const float* pts, int nPts) {
    if (!ValidPage(doc, pageNo) || !rect) {
        return 0;
    }
    if (nStrokes < 0 || nPts < 0) {
        return 0;
    }
    AnnotationType t = ShapeType(Str(type));
    if (t == AnnotationType::Unknown) {
        return 0;
    }
    PointF o = PageOrigin(doc, pageNo);
    AnnotCreateArgs args;
    args.annotType = t;
    args.hasRect = true;
    args.rect = RectF(rect->x + o.x, rect->y + o.y, rect->dx, rect->dy);
    if (text && t != AnnotationType::Stamp) {
        args.content = Str(text);
    }
    if (t == AnnotationType::Line) {
        // the rect's diagonal, from its top-left
        args.hasLineEnd = true;
        args.lineEnd = PointF(args.rect.x + args.rect.dx, args.rect.y + args.rect.dy);
    }
    PdfColor col = 0;
    bool hasCol = ParsePdfColor(color, &col);
    if (hasCol && t == AnnotationType::FreeText) {
        // a text box's color is its text
        ParseColor(args.col, Str(color));
    }

    Vec<int> strokeCounts;
    Vec<PointF> inkPts;
    if (t == AnnotationType::Ink && counts && pts && nStrokes > 0) {
        size_t total = 0;
        size_t maxPairs = (size_t)nPts / 2;
        for (int i = 0; i < nStrokes; i++) {
            int c = counts[i];
            if (c < 0 || (size_t)c > maxPairs - total) {
                return 0;
            }
            VecAppend(strokeCounts, c);
            total += (size_t)c;
        }
        for (size_t i = 0; i < total; i++) {
            VecAppend(inkPts, PointF(pts[2 * i] + o.x, pts[2 * i + 1] + o.y));
        }
        args.inkStrokeCounts = &strokeCounts;
        args.inkPoints = &inkPts;
    }
    // polygon / polyline: the one "stroke" is its corners
    if ((t == AnnotationType::Polygon || t == AnnotationType::PolyLine) && counts && pts && nStrokes > 0) {
        int c = counts[0];
        if (c < 0 || (size_t)c > (size_t)nPts / 2) {
            return 0;
        }
        for (int i = 0; i < c; i++) {
            VecAppend(inkPts, PointF(pts[2 * i] + o.x, pts[2 * i + 1] + o.y));
        }
        args.polyLinePoints = &inkPts;
    }

    // create and color as one undo step
    PointF pos(args.rect.x, args.rect.y);
    EngineMupdfBeginOperation(doc->engine, "Add annotation");
    Annotation* a = EngineMupdfCreateAnnotation(doc->engine, pageNo, pos, &args);
    if (a && t == AnnotationType::Stamp && text) {
        SetIconName(a, Str(text));
        SetContents(a, Str());
        SetRect(a, args.rect);
    }
    if (a && hasCol && t != AnnotationType::FreeText) {
        SetColor(a, col);
    }
    if (a) {
        a->bounds = GetBounds(a);
    }
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return a ? 1 : 0;
}

int sp_annot_create_image(SpDoc* doc, int pageNo, const SpRect* rect, const char* data, int dataLen) {
    if (!ValidPage(doc, pageNo) || !rect || !data || dataLen <= 0) {
        return 0;
    }
    Pixmap* image = PixmapFromData(Str(data, dataLen));
    if (!image) {
        return 0;
    }
    PointF o = PageOrigin(doc, pageNo);
    RectF r(rect->x + o.x, rect->y + o.y, rect->dx, rect->dy);
    AnnotCreateArgs args{AnnotationType::Stamp};
    args.stampImage = image;
    EngineMupdfBeginOperation(doc->engine, "Add image");
    Annotation* a = EngineMupdfCreateAnnotation(doc->engine, pageNo, PointF(r.x, r.y), &args);
    if (a) {
        // the engine sizes it to the image; this puts it in the given box
        SetRect(a, r);
        a->bounds = GetBounds(a);
    }
    EngineMupdfEndOperation(doc->engine);
    FreePixmap(image);
    ResetTempArena();
    return a ? 1 : 0;
}

int sp_pdf_write_pages(const char* const* paths, const char* const* passwords, int nSrcs, const int* pages, int nPages,
                       const char* dest) {
    if (!paths || nSrcs <= 0 || !pages || nPages <= 0 || !dest) {
        return 0;
    }
    Vec<PdfMergeSource> srcs;
    for (int i = 0; i < nSrcs; i++) {
        PdfMergeSource src;
        src.path = Str(paths[i]);
        src.password = passwords && passwords[i] ? Str(passwords[i]) : Str();
        VecAppend(srcs, src);
    }
    Vec<PdfMergePage> out;
    for (int i = 0; i < nPages; i++) {
        PdfMergePage pg;
        pg.src = pages[3 * i];
        pg.pageNo = pages[3 * i + 1];
        pg.rotation = pages[3 * i + 2];
        if (pg.src < 0 || pg.src >= nSrcs || pg.pageNo < 1) {
            return 0;
        }
        VecAppend(out, pg);
    }
    bool ok = EngineMupdfMergePdfs(srcs, out, Str(dest));
    ResetTempArena();
    return ok ? 1 : 0;
}

int sp_annot_update(SpDoc* doc, double id, const char* color, const char* text) {
    if (!doc) {
        return 0;
    }
    Annotation* a = FindAnnot(doc, id);
    if (!a) {
        return 0;
    }
    // color and text as one undo step
    EngineMupdfBeginOperation(doc->engine, "Edit annotation");
    PdfColor col = 0;
    if (ParsePdfColor(color, &col)) {
        if (Type(a) == AnnotationType::FreeText) {
            SetDefaultAppearanceTextColor(a, col);
        } else {
            SetColor(a, col);
        }
    }
    if (text) {
        SetContents(a, Str(text));
    }
    a->bounds = GetBounds(a);
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return 1;
}

int sp_annot_delete(SpDoc* doc, double id) {
    if (!doc) {
        return 0;
    }
    Annotation* a = FindAnnot(doc, id);
    if (!a) {
        return 0;
    }
    DeleteAnnotation(a);
    ResetTempArena();
    return 1;
}

int sp_annot_set_rect(SpDoc* doc, double id, const SpRect* rect) {
    if (!doc || !rect) {
        return 0;
    }
    Annotation* a = FindAnnot(doc, id);
    if (!a || !AnnotationCanBeMoved(Type(a))) {
        return 0;
    }
    PointF o = PageOrigin(doc, PageNo(a));
    RectF r(rect->x + o.x, rect->y + o.y, rect->dx, rect->dy);
    // only movable-not-resizable ones (notes): keep their size
    if (!AnnotationCanBeResized(Type(a))) {
        RectF cur = GetRect(a);
        r.dx = cur.dx;
        r.dy = cur.dy;
    }
    EngineMupdfBeginOperation(doc->engine, "Move annotation");
    SetRect(a, r);
    a->bounds = GetBounds(a);
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return 1;
}

// ---- form fields ----

static Str WidgetKind(int t, int flags) {
    switch (t) {
        case PDF_WIDGET_TYPE_TEXT:
            return StrL("text");
        case PDF_WIDGET_TYPE_CHECKBOX:
            return StrL("checkbox");
        case PDF_WIDGET_TYPE_RADIOBUTTON:
            return StrL("radio");
        case PDF_WIDGET_TYPE_COMBOBOX:
            return StrL("combo");
        case PDF_WIDGET_TYPE_LISTBOX:
            return StrL("list");
        case PDF_WIDGET_TYPE_SIGNATURE:
            return StrL("signature");
        case PDF_WIDGET_TYPE_BUTTON:
            return StrL("button");
        default:
            return (flags & PDF_CH_FIELD_IS_COMBO) ? StrL("combo") : StrL("unknown");
    }
}

static Annotation* FindWidget(SpDoc* doc, int pageNo, double id) {
    Vec<Annotation*> ws;
    EngineMupdfGetPageWidgets(doc->engine, pageNo, ws);
    return LookupById(doc->widgetIds, ws, id);
}

int sp_form_list(SpDoc* doc, int pageNo, char** json, int* jsonLen) {
    if (!ValidPage(doc, pageNo) || !json || !jsonLen) {
        return 0;
    }
    Vec<Annotation*> ws;
    EngineMupdfGetPageWidgets(doc->engine, pageNo, ws);
    PointF o = PageOrigin(doc, pageNo);
    str::Builder b;
    b.AppendChar('[');
    bool first = true;
    for (Annotation* w : ws) {
        int flags = GetWidgetFieldFlags(w);
        if (!first) {
            b.AppendChar(',');
        }
        first = false;
        u32 wid = AssignId(doc->widgetIds, doc->nextWidgetId, w);
        b.Append(str::FormatTemp("{\"id\":%u,\"kind\":", (unsigned)wid));
        AppendJsonStr(b, WidgetKind(GetWidgetType(w), flags));
        b.Append(StrL(",\"r\":"));
        AppendRect(b, GetBounds(w), o);
        b.Append(StrL(",\"value\":"));
        AppendJsonStr(b, GetWidgetValue(w));
        b.Append(StrL(",\"options\":["));
        StrVec opts;
        GetWidgetChoiceOptions(w, opts);
        for (int i = 0; i < len(opts); i++) {
            if (i > 0) {
                b.AppendChar(',');
            }
            AppendJsonStr(b, opts[i]);
        }
        b.Append(StrL("]"));
        b.Append((flags & PDF_FIELD_IS_READ_ONLY) ? StrL(",\"readonly\":true") : StrL(",\"readonly\":false"));
        b.Append((flags & PDF_TX_FIELD_IS_MULTILINE) ? StrL(",\"multiline\":true") : StrL(",\"multiline\":false"));
        b.Append(str::FormatTemp(",\"maxlen\":%d,\"fontsize\":%.1f}", GetWidgetMaxLen(w),
                                 FiniteOr(GetWidgetFontSize(w))));
    }
    b.AppendChar(']');
    int ok = TakeJson(b, json, jsonLen);
    ResetTempArena();
    return ok;
}

int sp_form_set(SpDoc* doc, int pageNo, double id, const char* value) {
    if (!ValidPage(doc, pageNo) || !value) {
        return 0;
    }
    Annotation* w = FindWidget(doc, pageNo, id);
    if (!w) {
        return 0;
    }
    int t = GetWidgetType(w);
    EngineMupdfBeginOperation(doc->engine, "Fill form field");
    bool ok = false;
    if (t == PDF_WIDGET_TYPE_COMBOBOX || t == PDF_WIDGET_TYPE_LISTBOX) {
        ok = SetWidgetChoiceValue(w, Str(value));
    } else {
        ok = SetWidgetTextValue(w, Str(value));
    }
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return ok ? 1 : 0;
}

int sp_form_toggle(SpDoc* doc, int pageNo, double id) {
    if (!ValidPage(doc, pageNo)) {
        return 0;
    }
    Annotation* w = FindWidget(doc, pageNo, id);
    if (!w) {
        return 0;
    }
    EngineMupdfBeginOperation(doc->engine, "Toggle form field");
    bool ok = ToggleFormButton(w);
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return ok ? 1 : 0;
}

int sp_annot_undo(SpDoc* doc, int redo) {
    if (!doc) {
        return 0;
    }
    Vec<Annotation*> removed;
    bool ok = EngineUndoRedo(doc->engine, redo ? UndoDir::Redo : UndoDir::Undo, removed);
    for (Annotation* a : removed) {
        DeleteAnnotation(a);
    }
    // the wrapper deletes above mark it modified; the journal knows better
    EngineMupdfRefreshModifiedState(doc->engine);
    ResetTempArena();
    return ok ? 1 : 0;
}

int sp_annot_apply_redactions(SpDoc* doc) {
    if (!doc) {
        return 0;
    }
    Vec<Annotation*> deleted;
    bool ok = EngineMupdfApplyRedactions(doc->engine, deleted);
    for (Annotation* a : deleted) {
        DeleteAnnotation(a);
    }
    ResetTempArena();
    return ok ? 1 : 0;
}

int sp_doc_dirty(SpDoc* doc) {
    return doc && EngineHasUnsavedAnnotations(doc->engine) ? 1 : 0;
}

static char* gSaveError = nullptr;

static void OnSaveError(Str msg) {
    free(gSaveError);
    gSaveError = (char*)malloc((size_t)msg.len + 1);
    if (gSaveError) {
        memcpy(gSaveError, msg.s, (size_t)msg.len);
        gSaveError[msg.len] = 0;
    }
}

int sp_doc_save(SpDoc* doc, const char* path, char** err) {
    if (err) {
        *err = nullptr;
    }
    if (!doc || !path) {
        return 0;
    }
    free(gSaveError);
    gSaveError = nullptr;
    bool ok = EngineMupdfSaveUpdated(doc->engine, Str(path), MkFunc1Void(OnSaveError));
    ResetTempArena();
    if (!ok && err) {
        *err = gSaveError ? gSaveError : nullptr;
        gSaveError = nullptr;
    }
    return ok ? 1 : 0;
}

// ---- SyncTeX ----

static int EnsureSync(SpDoc* doc) {
    if (doc->sync) {
        return PDFSYNCERR_SUCCESS;
    }
    Synchronizer* sync = nullptr;
    int err = Synchronizer::Create(doc->engine->FilePath(), doc->engine, &sync);
    if (err == PDFSYNCERR_SUCCESS && sync) {
        doc->sync = sync;
    } else {
        delete sync;
    }
    ResetTempArena();
    return err;
}

int sp_sync_available(SpDoc* doc) {
    return doc && EnsureSync(doc) == PDFSYNCERR_SUCCESS ? 1 : 0;
}

int sp_sync_doc_to_source(SpDoc* doc, int pageNo, float x, float y, char** json, int* jsonLen) {
    if (!json || !jsonLen) {
        return PDFSYNCERR_INVALID_ARGUMENT;
    }
    *json = nullptr;
    *jsonLen = 0;
    if (!ValidPage(doc, pageNo)) {
        return PDFSYNCERR_INVALID_ARGUMENT;
    }
    int err = EnsureSync(doc);
    if (err != PDFSYNCERR_SUCCESS) {
        return err;
    }
    PointF o = PageOrigin(doc, pageNo);
    Point pt((int)(x + o.x), (int)(y + o.y));
    Str file;
    int line = 0;
    int col = 0;
    err = doc->sync->DocToSource(pageNo, pt, file, &line, &col);
    if (err == PDFSYNCERR_SUCCESS) {
        str::Builder b;
        b.Append(StrL("{\"f\":"));
        AppendJsonStr(b, file);
        b.Append(fmt(",\"l\":%d,\"c\":%d}", line, col));
        if (!TakeJson(b, json, jsonLen)) {
            err = PDFSYNCERR_OUTOFMEMORY;
        }
    }
    str::Free(file);
    ResetTempArena();
    return err;
}

int sp_sync_source_to_doc(SpDoc* doc, const char* src, int line, int col, char** json, int* jsonLen) {
    if (!json || !jsonLen) {
        return PDFSYNCERR_INVALID_ARGUMENT;
    }
    *json = nullptr;
    *jsonLen = 0;
    if (!doc || !src) {
        return PDFSYNCERR_INVALID_ARGUMENT;
    }
    int err = EnsureSync(doc);
    if (err != PDFSYNCERR_SUCCESS) {
        return err;
    }
    int page = 0;
    Vec<Rect> rects;
    err = doc->sync->SourceToDoc(Str(src), line, col, &page, rects);
    if (err == PDFSYNCERR_SUCCESS && ValidPage(doc, page)) {
        PointF o = PageOrigin(doc, page);
        str::Builder b;
        b.Append(fmt("{\"p\":%d,\"r\":[", page));
        for (int i = 0; i < len(rects); i++) {
            Rect r = rects[i];
            b.Append(fmt("%s[%g,%g,%d,%d]", Str(i ? "," : ""), FiniteOr(r.x - o.x), FiniteOr(r.y - o.y), r.dx, r.dy));
        }
        b.Append(StrL("]}"));
        if (!TakeJson(b, json, jsonLen)) {
            err = PDFSYNCERR_OUTOFMEMORY;
        }
    }
    ResetTempArena();
    return err;
}

void sp_sync_shutdown() {
    DeleteSyncTempFiles();
}

// ---- export / convert ----

extern "C" int pdfclean_main(int argc, char** argv);
extern "C" int pdfbake_main(int argc, char** argv);
extern "C" int muconvert_main(int argc, char** argv);
extern "C" void fz_set_optind(int val);

int sp_pdf_tool(const char* tool, const char* const* args, int nArgs) {
    if (!tool || nArgs < 0) {
        return -1;
    }
    int (*toolMain)(int, char**) = nullptr;
    if (str::Eq(Str(tool), StrL("clean"))) {
        toolMain = pdfclean_main;
    } else if (str::Eq(Str(tool), StrL("bake"))) {
        toolMain = pdfbake_main;
    } else if (str::Eq(Str(tool), StrL("convert"))) {
        toolMain = muconvert_main;
    }
    if (!toolMain) {
        return -1;
    }
    Vec<char*> argv;
    VecAppend(argv, (char*)tool);
    for (int i = 0; i < nArgs; i++) {
        VecAppend(argv, (char*)args[i]);
    }
    VecAppend(argv, (char*)nullptr);
    // the tools parse with mupdf's getopt, whose state is global
    fz_set_optind(0);
    int res = toolMain(nArgs + 1, argv.els);
    ResetTempArena();
    return res;
}

int sp_doc_stamp(SpDoc* doc, int watermark, const char* text, int position, const char* dest) {
    if (!doc || !text || !dest) {
        return 0;
    }
    // SumatraPDF's dialog values (PdfToolsCommon.h)
    static const PdfStampPos kPositions[] = {
        PdfStampPos::BottomCenter, PdfStampPos::BottomRight, PdfStampPos::BottomLeft,
        PdfStampPos::TopCenter,    PdfStampPos::TopRight,    PdfStampPos::TopLeft,
    };
    PdfStamp tmpl;
    if (watermark) {
        tmpl.pos = PdfStampPos::Diagonal;
        tmpl.r = tmpl.g = tmpl.b = 0x80;
        tmpl.opacity = 0.25f;
    } else {
        tmpl.pos = kPositions[std::clamp(position, 0, (int)dimofi(kPositions) - 1)];
        tmpl.size = 10;
        tmpl.margin = 30;
    }
    int n = doc->engine->PageCount();
    Vec<PdfStamp> stamps;
    for (int i = 1; i <= n; i++) {
        PdfStamp st = tmpl;
        st.pageNo = i;
        // page numbers: {n} and {total} in the text
        TempStr t = str::ReplaceTemp(Str(text), StrL("{n}"), fmt("%d", i));
        st.text = str::ReplaceTemp(t, StrL("{total}"), fmt("%d", n));
        VecAppend(stamps, st);
    }
    // a copy of the document as it is (with unsaved annotations)
    EngineBase* copy = doc->engine->Clone();
    if (!copy) {
        return 0;
    }
    Str err;
    bool ok = EngineMupdfStampText(copy, stamps, &err) && EngineMupdfSaveCopy(copy, Str(dest));
    copy->Release();
    ResetTempArena();
    return ok ? 1 : 0;
}

int sp_doc_export_annots(SpDoc* doc, const char* dest) {
    if (!doc || !dest) {
        return 0;
    }
    Vec<int> pages;
    for (int i = 1; i <= doc->engine->PageCount(); i++) {
        VecAppend(pages, i);
    }
    Vec<AnnotRow> rows;
    CollectAnnotRows(doc->engine, pages, rows);
    Str d(dest);
    bool csv = str::EndsWithI(d, StrL(".csv"));
    TempStr data =
        csv ? AnnotationsCsvTemp(rows) : AnnotationsMarkdownTemp(rows, path::GetBaseNameTemp(doc->engine->FilePath()));
    bool ok = file::WriteFile(d, data);
    ResetTempArena();
    return ok ? 1 : 0;
}

// the open document as a PDF: OFD keeps its text and paths, an image
// collection (CBZ, folder of images) becomes a page per image, an ebook is
// laid out at pageDx × pageDy points in fontSize
int sp_doc_to_pdf(SpDoc* doc, const char* dest, float pageDx, float pageDy, float fontSize) {
    if (!doc || !dest) {
        return 0;
    }
    EngineBase* e = doc->engine;
    PdfCreator::SetProducerName(StrL("SugotraPDF"));
    bool ok = false;
    if (EngineMupdfIsOfd(e)) {
        ok = EngineMupdfSaveAsPdf(e, Str(dest));
    } else if (e->isImageCollection) {
        ok = PdfCreator::SaveImageCollectionAsPdf(Str(dest), e);
    } else {
        ok = EngineMupdfEbookToPdf(e->FilePath(), Str(dest), pageDx, pageDy, fontSize) > 0;
    }
    ResetTempArena();
    return ok ? 1 : 0;
}

// a page per image; returns 0 ok, 1 an image couldn't be read (*badIdx), 2 write failed
int sp_images_to_pdf(const char* const* paths, int n, const char* dest, int* badIdx) {
    StrVec v;
    for (int i = 0; i < n; i++) {
        v.Append(Str(paths[i]));
    }
    PdfCreator::SetProducerName(StrL("SugotraPDF"));
    int bad = -1;
    ImagesPdfResult r = PdfCreator::SaveImagesAsPdf(v, Str(dest), &bad);
    if (badIdx) {
        *badIdx = bad;
    }
    ResetTempArena();
    return r == ImagesPdfResult::Ok ? 0 : r == ImagesPdfResult::BadImage ? 1 : 2;
}

// ---- page text (read aloud) ----

int sp_page_text(SpDoc* doc, int pageNo, char** json, int* jsonLen) {
    if (!json || !jsonLen) {
        return 0;
    }
    *json = nullptr;
    *jsonLen = 0;
    if (!ValidPage(doc, pageNo)) {
        return 0;
    }
    PageText pt = doc->engine->ExtractPageText(pageNo);
    PointF o = PageOrigin(doc, pageNo);
    str::Builder b;
    b.Append(StrL("{\"t\":"));
    AppendJsonStr(b, pt.text);
    // a box per code point, flat: x, y, w, h, …
    b.Append(StrL(",\"b\":["));
    for (int i = 0; i < pt.nCodepoints && pt.coords; i++) {
        Rect r = pt.coords[i];
        b.Append(fmt("%s%d,%d,%d,%d", Str(i ? "," : ""), (int)(r.x - o.x), (int)(r.y - o.y), r.dx, r.dy));
    }
    b.Append(StrL("]}"));
    FreePageText(&pt);
    int ok = TakeJson(b, json, jsonLen);
    ResetTempArena();
    return ok;
}

// ---- attachments, ebook layout ----

int sp_doc_save_attachment(SpDoc* doc, int attachmentNo, const char* dest) {
    if (!doc || attachmentNo < 0 || !dest) {
        return 0;
    }
    Str data = EngineMupdfLoadAttachment(doc->engine, attachmentNo);
    bool ok = len(data) > 0 && file::WriteFile(Str(dest), data);
    str::Free(data);
    ResetTempArena();
    return ok ? 1 : 0;
}

void sp_set_ebook_font(const char* name, float size) {
    SetDefaultEbookFont(Str(name ? name : ""), size);
}

// ---- annotation clipboard (the engine's own, as SumatraPDF's Ctrl+C / V) ----

int sp_annot_copy(SpDoc* doc, double id) {
    Annotation* a = doc ? FindAnnot(doc, id) : nullptr;
    return a && CopyAnnotation(a) ? 1 : 0;
}

int sp_annot_has_copied(void) {
    return HasCopiedAnnotation() ? 1 : 0;
}

int sp_annot_paste(SpDoc* doc, int pageNo, float x, float y) {
    if (!ValidPage(doc, pageNo) || !HasCopiedAnnotation()) {
        return 0;
    }
    PointF o = PageOrigin(doc, pageNo);
    EngineMupdfBeginOperation(doc->engine, "Paste annotation");
    Annotation* a = PasteCopiedAnnotation(doc->engine, pageNo, PointF(x + o.x, y + o.y));
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return a ? 1 : 0;
}

// a named destination (-named-dest, DDE GotoNamedDest): its page, and where
// on it (top-left origin, -1 unknown) in *y; 0 when there's no such name
int sp_doc_named_dest(SpDoc* doc, const char* name, float* y) {
    if (!doc || !name) {
        return 0;
    }
    IPageDestination* d = doc->engine->GetNamedDest(Str(name));
    int page = d && d->pageNo > 0 ? d->pageNo : 0;
    if (y) {
        *y = -1;
        if (page > 0 && d->GetRect().y > 0) {
            *y = d->GetRect().y - PageOrigin(doc, page).y;
        }
    }
    ResetTempArena();
    return page;
}

// ---- file attachment annotations ----

// a paperclip at (x, y) holding the file at path, embedded in the PDF
int sp_annot_attach_file(SpDoc* doc, int pageNo, float x, float y, const char* path) {
    if (!ValidPage(doc, pageNo) || !path || !file::Exists(Str(path))) {
        return 0;
    }
    PointF o = PageOrigin(doc, pageNo);
    AnnotCreateArgs args{AnnotationType::FileAttachment};
    args.hasRect = true;
    args.rect = RectF(x + o.x, y + o.y, 18, 24);
    EngineMupdfBeginOperation(doc->engine, "Attach file");
    Annotation* a = EngineMupdfCreateAnnotation(doc->engine, pageNo, PointF(x + o.x, y + o.y), &args);
    bool ok = a && SetEmbeddedFileFromPath(a, Str(path));
    if (a && !ok) {
        DeleteAnnotation(a);
    } else if (a) {
        a->bounds = GetBounds(a);
    }
    EngineMupdfEndOperation(doc->engine);
    ResetTempArena();
    return ok ? 1 : 0;
}

// the file in an attachment annotation: its name ("" when it has none), and
// written to dest when dest isn't null
int sp_annot_attachment(SpDoc* doc, double id, const char* dest, char** name, int* nameLen) {
    if (name) {
        *name = nullptr;
    }
    if (nameLen) {
        *nameLen = 0;
    }
    Annotation* a = doc ? FindAnnot(doc, id) : nullptr;
    if (!a || !HasEmbeddedFile(a)) {
        return 0;
    }
    // Write to dest first so a write failure never leaks an allocated *name buffer
    if (dest) {
        Str data = LoadEmbeddedFile(a);
        bool ok = len(data) > 0 && file::WriteFile(Str(dest), data);
        str::Free(data);
        if (!ok) {
            ResetTempArena();
            return 0;
        }
    }
    if (name && nameLen) {
        Str n = EmbeddedFileNameTemp(a);
        char* copy = (char*)malloc((size_t)len(n) + 1);
        if (!copy) {
            ResetTempArena();
            return 0;
        }
        if (len(n) > 0 && n.s) {
            memcpy(copy, n.s, (size_t)len(n));
        }
        copy[len(n)] = 0;
        *name = copy;
        *nameLen = len(n);
    }
    ResetTempArena();
    return 1;
}

// ---- digital signatures ----

static const char* VerdictName(SigVerdict v) {
    switch (v) {
        case SigVerdict::ValidQualified:
            return "qualified";
        case SigVerdict::Valid:
            return "valid";
        case SigVerdict::Invalid:
            return "invalid";
        default:
            return "unknown";
    }
}

static void AppendSig(str::Builder& b, SpDoc* doc, int pageNo, RectF r, Str signer, const char* verdict, bool ts,
                      Str status, Str details) {
    b.Append(str::FormatTemp("{\"page\":%d,\"r\":", pageNo));
    if (pageNo > 0 && !r.IsEmpty()) {
        AppendRect(b, r, PageOrigin(doc, pageNo));
    } else {
        b.Append(StrL("null"));
    }
    b.Append(StrL(",\"signer\":"));
    AppendJsonStr(b, signer);
    b.Append(str::FormatTemp(",\"verdict\":\"%s\",\"ts\":%s,\"status\":", Str(verdict), ts ? StrL("true") : StrL("false")));
    AppendJsonStr(b, status);
    b.Append(StrL(",\"details\":"));
    AppendJsonStr(b, details);
    b.AppendChar('}');
}

int sp_doc_signatures(SpDoc* doc, char** json, int* jsonLen) {
    if (!doc || !json || !jsonLen) {
        return 0;
    }
    str::Builder b;
    b.AppendChar('[');
#if OS_WIN
    // Windows: the full check (chain, revocation, qualified status)
    PdfSigResult* res = EngineMupdfCheckSignatures(doc->engine);
    if (res) {
        for (int i = 0; i < len(res->entries); i++) {
            PdfSigEntry* e = res->entries[i];
            if (i > 0) {
                b.AppendChar(',');
            }
            Str details = e->validity;
            AppendSig(b, doc, e->pageNo, e->rect, e->signer, VerdictName(e->verdict), e->isDocTimestamp, e->status,
                      len(e->details) > 0 ? e->details : details);
        }
        delete res;
    }
#else
    Vec<PdfSigCheck*> checks;
    if (EngineMupdfVerifySignatures(doc->engine, checks)) {
        bool first = true;
        for (PdfSigCheck* c : checks) {
            if (!c->isSigned) {
                continue;
            }
            if (!first) {
                b.AppendChar(',');
            }
            first = false;
            const char* v = !c->digestOk || c->changedAfter ? "invalid" : c->certOk ? "valid" : "unknown";
            AppendSig(b, doc, c->pageNo, RectF(), c->signer, v, c->isTimestamp, Str(), c->certError);
        }
    }
    DeleteVecMembers(checks);
#endif
    b.AppendChar(']');
    ResetTempArena();
    return TakeJson(b, json, jsonLen);
}

int sp_doc_unsigned_fields(SpDoc* doc, char** json, int* jsonLen) {
    if (!doc || !json || !jsonLen) {
        return 0;
    }
    StrVec names;
    Vec<int> pages;
    EngineMupdfGetUnsignedSignatureFields(doc->engine, names, pages);
    str::Builder b;
    b.AppendChar('[');
    for (int i = 0; i < len(names); i++) {
        if (i > 0) {
            b.AppendChar(',');
        }
        b.Append(StrL("{\"name\":"));
        AppendJsonStr(b, names[i]);
        b.Append(str::FormatTemp(",\"page\":%d}", pages[i]));
    }
    b.AppendChar(']');
    ResetTempArena();
    return TakeJson(b, json, jsonLen);
}

int sp_sign_certs(char** json, int* jsonLen) {
    if (!json || !jsonLen) {
        return 0;
    }
    StrVec ids, labels;
    ListWindowsSigningCertificates(ids, labels);
    str::Builder b;
    b.AppendChar('[');
    for (int i = 0; i < len(ids); i++) {
        if (i > 0) {
            b.AppendChar(',');
        }
        // Parse "Name (expires YYYY-MM-DD)" into structured fields for localization
        Str raw = labels[i];
        Str certName = raw;
        Str expires;
        const char* marker = " (expires ";
        int mlen = 10;
        if (len(raw) > mlen + 1 && raw.s[len(raw) - 1] == ')') {
            for (int k = len(raw) - mlen - 1; k >= 0; k--) {
                if (memcmp(raw.s + k, marker, (size_t)mlen) == 0) {
                    certName = Str(raw.s, k);
                    expires = Str(raw.s + k + mlen, len(raw) - (k + mlen) - 1);
                    break;
                }
            }
        }
        if (str::Eq(certName, StrL("(unnamed)"))) {
            certName = Str();
        }
        b.Append(StrL("{\"id\":"));
        AppendJsonStr(b, ids[i]);
        b.Append(StrL(",\"label\":"));
        AppendJsonStr(b, raw);
        b.Append(StrL(",\"name\":"));
        AppendJsonStr(b, certName);
        b.Append(StrL(",\"expires\":"));
        AppendJsonStr(b, expires);
        b.AppendChar('}');
    }
    b.AppendChar(']');
    return TakeJson(b, json, jsonLen);
}

int sp_doc_sign(SpDoc* doc, const char* thumbprint, const char* pfxPath, const char* password, const char* reason,
                const char* location, const char* field, int pageNo, const SpRect* rect, const char* image,
                char** err) {
    if (err) {
        *err = nullptr;
    }
    if (!doc || (!thumbprint && !pfxPath)) {
        return 0;
    }
    auto opt = [](const char* s) { return s && *s ? Str(s) : Str(); };
    PdfSignArgs args;
    args.certThumbprint = opt(thumbprint);
    args.certPath = opt(pfxPath);
    args.certPassword = opt(password);
    args.reason = opt(reason);
    args.location = opt(location);
    args.fieldName = opt(field);
    args.imagePath = opt(image);
    args.pageNo = ValidPage(doc, pageNo) ? pageNo : 1;
    if (rect && len(args.fieldName) == 0) {
        PointF o = PageOrigin(doc, args.pageNo);
        args.rect = RectF(rect->x + o.x, rect->y + o.y, rect->dx, rect->dy);
    }
    Str why;
    bool ok = EngineMupdfSignDocument(doc->engine, args, &why);
    if (!ok && err && len(why) > 0) {
        *err = (char*)malloc((size_t)len(why) + 1);
        if (*err) {
            memcpy(*err, why.s, (size_t)len(why));
            (*err)[len(why)] = 0;
        }
    }
    str::Free(why);
    ResetTempArena();
    return ok ? 1 : 0;
}
