// Raw bindings to src/core/CoreApi.h. Only core.rs uses them.

use std::os::raw::{c_char, c_int};

#[repr(C)]
pub struct SpDoc {
    _private: [u8; 0],
}

#[repr(C)]
pub struct SpSearch {
    _private: [u8; 0],
}

pub const SP_OPEN_NEEDS_PASSWORD: c_int = 2;
pub const SP_OPEN_WRONG_PASSWORD: c_int = 3;

#[repr(C)]
pub struct SpImage {
    pub width: c_int,
    pub height: c_int,
    pub data: *mut u8,
}

#[repr(C)]
pub struct SpRect {
    pub x: f32,
    pub y: f32,
    pub dx: f32,
    pub dy: f32,
}

extern "C" {
    pub fn sp_init() -> c_int;
    pub fn sp_set_crash_log(path: *const c_char, path_len: c_int);
    pub fn sp_set_wakeup(f: Option<extern "C" fn()>);
    pub fn sp_drain();

    pub fn sp_doc_open(path: *const c_char, path_len: c_int) -> *mut SpDoc;
    pub fn sp_doc_open_ex(
        path: *const c_char,
        path_len: c_int,
        pw: *const c_char,
        pw_len: c_int,
        err: *mut c_int,
    ) -> *mut SpDoc;
    pub fn sp_doc_close(doc: *mut SpDoc);
    pub fn sp_doc_page_count(doc: *mut SpDoc) -> c_int;
    pub fn sp_doc_page_size(doc: *mut SpDoc, page_no: c_int, dx: *mut f32, dy: *mut f32) -> c_int;
    pub fn sp_doc_render(
        doc: *mut SpDoc,
        page_no: c_int,
        zoom: f32,
        rotation: c_int,
        page_rect: *const SpRect,
        out: *mut SpImage,
    ) -> c_int;
    pub fn sp_image_free(img: *mut SpImage);
    pub fn sp_doc_toc(doc: *mut SpDoc, json: *mut *mut c_char, json_len: *mut c_int) -> c_int;
    pub fn sp_free(p: *mut std::ffi::c_void);
    pub fn sp_doc_content_box(doc: *mut SpDoc, page_no: c_int, out: *mut SpRect) -> c_int;
    pub fn sp_annot_supported(doc: *mut SpDoc) -> c_int;
    pub fn sp_annot_list(doc: *mut SpDoc, json: *mut *mut c_char, json_len: *mut c_int) -> c_int;
    pub fn sp_annot_markup(doc: *mut SpDoc, typ: *const c_char, color: *const c_char) -> c_int;
    pub fn sp_annot_create(
        doc: *mut SpDoc,
        typ: *const c_char,
        page_no: c_int,
        rect: *const SpRect,
        color: *const c_char,
        text: *const c_char,
        counts: *const c_int,
        n_strokes: c_int,
        pts: *const f32,
        n_pts: c_int,
    ) -> c_int;
    pub fn sp_annot_update(
        doc: *mut SpDoc,
        id: f64,
        color: *const c_char,
        text: *const c_char,
    ) -> c_int;
    pub fn sp_annot_delete(doc: *mut SpDoc, id: f64) -> c_int;
    pub fn sp_annot_set_rect(doc: *mut SpDoc, id: f64, rect: *const SpRect) -> c_int;
    pub fn sp_form_list(
        doc: *mut SpDoc,
        page_no: c_int,
        json: *mut *mut c_char,
        json_len: *mut c_int,
    ) -> c_int;
    pub fn sp_form_set(doc: *mut SpDoc, page_no: c_int, id: f64, value: *const c_char) -> c_int;
    pub fn sp_form_toggle(doc: *mut SpDoc, page_no: c_int, id: f64) -> c_int;
    pub fn sp_annot_undo(doc: *mut SpDoc, redo: c_int) -> c_int;
    pub fn sp_annot_apply_redactions(doc: *mut SpDoc) -> c_int;
    pub fn sp_sync_available(doc: *mut SpDoc) -> c_int;
    pub fn sp_sync_doc_to_source(
        doc: *mut SpDoc,
        page: c_int,
        x: f32,
        y: f32,
        json: *mut *mut c_char,
        len: *mut c_int,
    ) -> c_int;
    pub fn sp_sync_source_to_doc(
        doc: *mut SpDoc,
        src: *const c_char,
        line: c_int,
        col: c_int,
        json: *mut *mut c_char,
        len: *mut c_int,
    ) -> c_int;
    pub fn sp_sync_shutdown();
    pub fn sp_annot_attach_file(
        doc: *mut SpDoc,
        page: c_int,
        x: f32,
        y: f32,
        path: *const c_char,
    ) -> c_int;
    pub fn sp_annot_attachment(
        doc: *mut SpDoc,
        id: f64,
        dest: *const c_char,
        name: *mut *mut c_char,
        len: *mut c_int,
    ) -> c_int;
    pub fn sp_doc_named_dest(doc: *mut SpDoc, name: *const c_char, y: *mut f32) -> c_int;
    pub fn sp_annot_copy(doc: *mut SpDoc, id: f64) -> c_int;
    pub fn sp_annot_has_copied() -> c_int;
    pub fn sp_annot_paste(doc: *mut SpDoc, page: c_int, x: f32, y: f32) -> c_int;
    pub fn sp_doc_save_attachment(doc: *mut SpDoc, no: c_int, dest: *const c_char) -> c_int;
    pub fn sp_set_ebook_font(name: *const c_char, size: f32);
    pub fn sp_sel_extend_by(doc: *mut SpDoc, unit: c_int, delta: c_int);
    pub fn sp_page_text(
        doc: *mut SpDoc,
        page: c_int,
        json: *mut *mut c_char,
        len: *mut c_int,
    ) -> c_int;
    pub fn sp_pdf_tool(tool: *const c_char, args: *const *const c_char, n: c_int) -> c_int;
    pub fn sp_doc_stamp(
        doc: *mut SpDoc,
        watermark: c_int,
        text: *const c_char,
        position: c_int,
        dest: *const c_char,
    ) -> c_int;
    pub fn sp_doc_export_annots(doc: *mut SpDoc, dest: *const c_char) -> c_int;
    pub fn sp_doc_to_pdf(
        doc: *mut SpDoc,
        dest: *const c_char,
        dx: f32,
        dy: f32,
        font: f32,
    ) -> c_int;
    pub fn sp_images_to_pdf(
        paths: *const *const c_char,
        n: c_int,
        dest: *const c_char,
        bad: *mut c_int,
    ) -> c_int;
    pub fn sp_annot_create_image(
        doc: *mut SpDoc,
        page: c_int,
        rect: *const SpRect,
        data: *const c_char,
        len: c_int,
    ) -> c_int;
    pub fn sp_pdf_write_pages(
        paths: *const *const c_char,
        passwords: *const *const c_char,
        n_srcs: c_int,
        pages: *const c_int,
        n_pages: c_int,
        dest: *const c_char,
    ) -> c_int;
    pub fn sp_doc_dirty(doc: *mut SpDoc) -> c_int;
    pub fn sp_doc_save(doc: *mut SpDoc, path: *const c_char, err: *mut *mut c_char) -> c_int;
    pub fn sp_doc_signatures(doc: *mut SpDoc, json: *mut *mut c_char, len: *mut c_int) -> c_int;
    pub fn sp_doc_unsigned_fields(
        doc: *mut SpDoc,
        json: *mut *mut c_char,
        len: *mut c_int,
    ) -> c_int;
    pub fn sp_sign_certs(json: *mut *mut c_char, len: *mut c_int) -> c_int;
    pub fn sp_doc_sign(
        doc: *mut SpDoc,
        thumbprint: *const c_char,
        pfx_path: *const c_char,
        password: *const c_char,
        reason: *const c_char,
        location: *const c_char,
        field: *const c_char,
        page_no: c_int,
        rect: *const SpRect,
        image: *const c_char,
        err: *mut *mut c_char,
    ) -> c_int;
    pub fn sp_doc_props(doc: *mut SpDoc, json: *mut *mut c_char, json_len: *mut c_int) -> c_int;
    pub fn sp_doc_links(
        doc: *mut SpDoc,
        page_no: c_int,
        json: *mut *mut c_char,
        json_len: *mut c_int,
    ) -> c_int;

    pub fn sp_search_start(
        doc: *mut SpDoc,
        text: *const c_char,
        text_len: c_int,
        flags: c_int,
    ) -> *mut SpSearch;
    pub fn sp_search_step(
        s: *mut SpSearch,
        slice_ms: c_int,
        json: *mut *mut c_char,
        json_len: *mut c_int,
    ) -> c_int;
    pub fn sp_search_free(s: *mut SpSearch);

    pub fn sp_sel_over_text(doc: *mut SpDoc, page_no: c_int, x: f32, y: f32) -> c_int;
    pub fn sp_sel_start(doc: *mut SpDoc, page_no: c_int, x: f32, y: f32, unit: c_int);
    pub fn sp_sel_extend(doc: *mut SpDoc, page_no: c_int, x: f32, y: f32);
    pub fn sp_sel_pages(doc: *mut SpDoc, first: c_int, last: c_int);
    pub fn sp_sel_clear(doc: *mut SpDoc);
    pub fn sp_sel_rects(doc: *mut SpDoc, json: *mut *mut c_char, json_len: *mut c_int) -> c_int;
    pub fn sp_sel_text(doc: *mut SpDoc, text: *mut *mut c_char, text_len: *mut c_int) -> c_int;
}
