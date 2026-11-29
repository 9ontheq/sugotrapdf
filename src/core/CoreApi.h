/* Copyright 2026 the SumatraPDF project authors (see AUTHORS file).
   License: GPLv3 */

// C ABI over the document engines, for the Rust/Tauri app (app/).
//
// Threading: every call must come from the thread that called sp_init()
// (the "core thread"). Engines post completions to it with uitask; the
// host gets a wakeup callback (from any thread) and then calls sp_drain()
// on the core thread.

#pragma once

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SpDoc SpDoc;

// straight (not premultiplied) RGBA8, top-down, tightly packed rows
typedef struct SpImage {
    int width;
    int height;
    unsigned char* data;
} SpImage;

typedef struct SpRect {
    float x;
    float y;
    float dx;
    float dy;
} SpRect;

int sp_init(void);
// Windows: on a crash (access violation, stack overflow, …) append the
// exception code and its address in the exe to this file (UTF-8 path)
void sp_set_crash_log(const char* path, int pathLen);
void sp_set_wakeup(void (*fn)(void));
void sp_drain(void);

// path is UTF-8, not NUL-terminated
SpDoc* sp_doc_open(const char* path, int pathLen);

enum {
    SP_OPEN_OK = 0,
    SP_OPEN_FAILED = 1,         // unreadable or unsupported
    SP_OPEN_NEEDS_PASSWORD = 2, // encrypted, no password given
    SP_OPEN_WRONG_PASSWORD = 3,
};
// as sp_doc_open, with a password (UTF-8, may be NULL) and why it failed
SpDoc* sp_doc_open_ex(const char* path, int pathLen, const char* pw, int pwLen, int* err);
void sp_doc_close(SpDoc* doc);

int sp_doc_page_count(SpDoc* doc);
// page size in page units (points for PDF); pageNo is 1-based
int sp_doc_page_size(SpDoc* doc, int pageNo, float* dx, float* dy);

// renders the part of the page given by pageRect (page units of the
// unrotated page; NULL means the whole page) at zoom (1.0 = 1 pixel per page
// unit), rotated clockwise by rotation (0, 90, 180, 270). Free with sp_image_free.
int sp_doc_render(SpDoc* doc, int pageNo, float zoom, int rotation, const SpRect* pageRect, SpImage* out);
void sp_image_free(SpImage* img);

// the box around what's drawn on the page (text, images), without the
// margins, in our page space; the whole page if it can't be found
int sp_doc_content_box(SpDoc* doc, int pageNo, SpRect* out);

// table of contents as UTF-8 JSON: [{"t":"title","p":pageNo,"c":[...children]}]
// (p is 0 when an entry has no page). Free *json with sp_free.
int sp_doc_toc(SpDoc* doc, char** json, int* jsonLen);
void sp_free(void* p);

// All coordinates below are page units of the unrotated page with (0, 0) at
// its top-left corner, the same space sp_doc_render's pageRect uses.

// links on a page as JSON: [{"r":[x,y,w,h],"page":n,"url":"…"}]
// (page is 0 for links out of the document; url is "" for links within it)
int sp_doc_links(SpDoc* doc, int pageNo, char** json, int* jsonLen);

// document properties as JSON: [{"k":"title","v":"…"},…] with the engine's
// property names (title, author, creationDate (PDF date), pdfVersion, …)
int sp_doc_props(SpDoc* doc, char** json, int* jsonLen);

// ---- search ----

typedef struct SpSearch SpSearch;

enum {
    SP_FIND_MATCH_CASE = 1,
    SP_FIND_WHOLE_WORD = 2,
};
SpSearch* sp_search_start(SpDoc* doc, const char* text, int textLen, int flags);
// searches for about sliceMs, then returns what it found in this slice:
// {"page":p,"hits":[{"p":page,"r":[[x,y,w,h],…]},…]}, where page is how far
// it got. Returns 1 when the whole document has been searched, 0 if not.
int sp_search_step(SpSearch* s, int sliceMs, char** json, int* jsonLen);
void sp_search_free(SpSearch* s);

// ---- text selection (one per document) ----

enum {
    SP_SEL_CHAR = 0,
    SP_SEL_WORD = 1,
    SP_SEL_LINE = 2,
};
// whether (x, y) on the page is over text (for the I-beam cursor)
int sp_sel_over_text(SpDoc* doc, int pageNo, float x, float y);
// starts a selection at (x, y): by character, or the word / line there
void sp_sel_start(SpDoc* doc, int pageNo, float x, float y, int unit);
// extends it to (x, y), in the unit it started with
void sp_sel_extend(SpDoc* doc, int pageNo, float x, float y);
// selects all text on pages first..last
void sp_sel_pages(SpDoc* doc, int first, int last);
void sp_sel_clear(SpDoc* doc);
// selection rects as JSON: [{"p":page,"r":[x,y,w,h]},…]
// moves the selection's moving end by delta characters (unit 0), words (1)
// or lines (2), as Shift+arrow keys do
void sp_sel_extend_by(SpDoc* doc, int unit, int delta);
int sp_sel_rects(SpDoc* doc, char** json, int* jsonLen);
// selected text, UTF-8, lines joined with \n. Free with sp_free.
int sp_sel_text(SpDoc* doc, char** text, int* textLen);

// ---- annotations (PDF only) ----
// Ids are stable while an annotation exists; after any change, list again.
// Colors are "#rrggbb". Text is UTF-8, NUL-terminated.

int sp_annot_supported(SpDoc* doc);
// [{"id":n,"type":"highlight","p":page,"r":[x,y,w,h],"color":"#ffd43b",
//   "text":"…","author":"…","modified":epochSec,
//   "rr":[x,y,w,h] (its /Rect), "move":bool, "resize":bool},…] in page order
int sp_annot_list(SpDoc* doc, char** json, int* jsonLen);
// marks up the current text selection: type is highlight, underline,
// strikeout or squiggly. One annotation per page; one undo step.
int sp_annot_markup(SpDoc* doc, const char* type, const char* color);
// a note (text), a text box (freetext), square, circle, line, redact or
// stamp (text: its icon name, e.g. Approved, Draft) at rect;
// ink takes strokes: counts[i] points each, xy pairs in pts (nPts floats total)
int sp_annot_create(SpDoc* doc, const char* type, int pageNo, const SpRect* rect, const char* color, const char* text,
                    const int* counts, int nStrokes, const float* pts, int nPts);
// color or text may be NULL to leave them
int sp_annot_update(SpDoc* doc, double id, const char* color, const char* text);
int sp_annot_delete(SpDoc* doc, double id);
// moves / resizes to rect (its /Rect, the "rr" of the list); one undo step
int sp_annot_set_rect(SpDoc* doc, double id, const SpRect* rect);
// ---- form fields (PDF) ----
// a page's fields: [{"id":n,"kind":"text|checkbox|radio|combo|list|button|signature",
//   "r":[x,y,w,h],"value":"…","options":["…"],"readonly":b,"multiline":b,
//   "maxlen":n,"fontsize":f},…]
int sp_form_list(SpDoc* doc, int pageNo, char** json, int* jsonLen);
// text and choice fields take value; checkboxes and radio buttons toggle.
// One undo step each. Returns 1 when the field changed.
int sp_form_set(SpDoc* doc, int pageNo, double id, const char* value);
int sp_form_toggle(SpDoc* doc, int pageNo, double id);

// redo: 0 undoes, 1 redoes; returns whether anything changed
int sp_annot_undo(SpDoc* doc, int redo);
// removes what's under every redaction mark (text, images, drawing) for
// good, then the marks; one undo step
int sp_annot_apply_redactions(SpDoc* doc);
// unsaved changes?
int sp_doc_dirty(SpDoc* doc);
// writes the document with its changes to path (may be its own path).
// On failure *err (free with sp_free) says why.
int sp_doc_save(SpDoc* doc, const char* path, char** err);

// a page's text and a box per code point: {"t": text, "b": [x, y, w, h, …]}
// (page units, top-left origin). Free *json with sp_free.
int sp_page_text(SpDoc* doc, int pageNo, char** json, int* jsonLen);

// writes attachment number n (the "a" of a TOC entry) to dest
int sp_doc_save_attachment(SpDoc* doc, int attachmentNo, const char* dest);
// font and size (pt) for ebooks (EPUB, MOBI, FB2…) opened from now on;
// name "" keeps the default face
void sp_set_ebook_font(const char* name, float size);

// the annotation clipboard: copy one, paste it at a page point (its top-left)
int sp_annot_copy(SpDoc* doc, double id);
int sp_annot_has_copied(void);
int sp_annot_paste(SpDoc* doc, int pageNo, float x, float y);

// a named destination's page (0: none) and y on it
int sp_doc_named_dest(SpDoc* doc, const char* name, float* y);

// a file attachment annotation at (x, y) embedding the file at path
int sp_annot_attach_file(SpDoc* doc, int pageNo, float x, float y, const char* path);
// an attachment annotation's file name (free *name with sp_free), written to
// dest too unless dest is null
int sp_annot_attachment(SpDoc* doc, double id, const char* dest, char** name, int* nameLen);

// ---- export / convert ----

// runs mupdf's tool "clean", "bake" or "convert" with args (as after the
// tool name on mutool's command line); 0 = success
int sp_pdf_tool(const char* tool, const char* const* args, int nArgs);
// a copy with a watermark (text across each page) or page numbers (text
// with {n} and {total}; position 0..5: bottom center, right, left, top center,
// right, left) written to dest
int sp_doc_stamp(SpDoc* doc, int watermark, const char* text, int position, const char* dest);
// the annotations as Markdown, or CSV when dest ends in .csv
int sp_doc_export_annots(SpDoc* doc, const char* dest);
// the open document (ebook, comic, OFD) as a PDF
int sp_doc_to_pdf(SpDoc* doc, const char* dest, float pageDx, float pageDy, float fontSize);
// a PDF with a page per image; 0 ok, 1 *badIdx unreadable, 2 write failed
int sp_images_to_pdf(const char* const* paths, int n, const char* dest, int* badIdx);

// ---- SyncTeX (.synctex.gz / .synctex) and pdfsync, next to the PDF ----
// The int results are SumatraPDF's PDFSYNCERR_* codes, 0 = success.

// a sync file is there (looked for again on each call until it is)
int sp_sync_available(SpDoc* doc);
// inverse search: a point on page (page units, top-left origin) to
// {"f": source file, "l": line, "c": column}. Free *json with sp_free.
int sp_sync_doc_to_source(SpDoc* doc, int pageNo, float x, float y, char** json, int* jsonLen);
// forward search: source line to {"p": page, "r": [[x, y, w, h], ...]}
int sp_sync_source_to_doc(SpDoc* doc, const char* src, int line, int col, char** json, int* jsonLen);
// removes the temp files forward search unpacks; once, on exit
void sp_sync_shutdown(void);

// an image (PNG, JPEG, … bytes) as a stamp filling rect: a signature, a seal
int sp_annot_create_image(SpDoc* doc, int pageNo, const SpRect* rect, const char* data, int dataLen);

// writes a new PDF to dest from pages of the sources, in order. pages holds
// nPages triples: source index, page number (1-based), extra rotation
// (degrees clockwise). The first source is the base: its pages keep
// annotations, links and the outline; the others' are flattened. dest must
// not be one of the sources.
int sp_pdf_write_pages(const char* const* paths, const char* const* passwords, int nSrcs, const int* pages, int nPages,
                       const char* dest);

// ---- digital signatures (PKCS#7) ----

// the signatures in the document and whether each holds:
// [{"page": n (0: not on a page), "r": [x, y, w, h] or null, "signer": "...",
//   "verdict": "qualified" | "valid" | "unknown" | "invalid", "ts": bool,
//   "status": "...", "details": "..."}]. Free *json with sp_free.
int sp_doc_signatures(SpDoc* doc, char** json, int* jsonLen);
// unsigned signature fields: [{"name": "...", "page": n}]
int sp_doc_unsigned_fields(SpDoc* doc, char** json, int* jsonLen);
// certificates with a private key in the user's store (Windows):
// [{"id": thumbprint, "label": "..."}]
int sp_sign_certs(char** json, int* jsonLen);
// signs with a store certificate (thumbprint) or a .pfx / .p12 file and its
// password, into the unsigned field named field, or a new field on pageNo at
// rect (page units; null: mupdf's default box). image: optional PNG / JPEG
// drawn in the signature. The signature is completed by the next sp_doc_save.
// On failure *err (free with sp_free) says why.
int sp_doc_sign(SpDoc* doc, const char* thumbprint, const char* pfxPath, const char* password, const char* reason,
                const char* location, const char* field, int pageNo, const SpRect* rect, const char* image, char** err);

#ifdef __cplusplus
}
#endif
