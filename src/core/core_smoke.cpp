/* Copyright 2026 the SumatraPDF project authors (see AUTHORS file).
   License: GPLv3 */

// Exercises the C ABI the Tauri app links: open, page sizes, render a tile.
// usage: core_smoke <document> [password]

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "CoreApi.h"

int main(int argc, char** argv) {
    if (argc != 2 && argc != 3) {
        printf("usage: core_smoke <document> [password]\n");
        return 1;
    }

    sp_init();
    // an optional second argument is the password
    const char* pw = argc > 2 ? argv[2] : nullptr;
    int err = 0;
    SpDoc* doc = sp_doc_open_ex(argv[1], (int)strlen(argv[1]), pw, pw ? (int)strlen(pw) : 0, &err);
    if (!doc) {
        printf("failed to open %s: error %d\n", argv[1], err);
        return 1;
    }

    int n = sp_doc_page_count(doc);
    printf("pages: %d\n", n);

    float dx = 0;
    float dy = 0;
    sp_doc_page_size(doc, 1, &dx, &dy);
    printf("page 1: %.1f x %.1f\n", dx, dy);

    // top-left quarter of page 1 at 2x: expect dx x dy pixels
    SpRect quarter = {0, 0, dx / 2, dy / 2};
    SpImage img = {};
    int ok = sp_doc_render(doc, 1, 2.0f, 0, &quarter, &img);
    printf("tile: ok=%d %d x %d first=%02x%02x%02x%02x\n", ok, img.width, img.height, ok ? img.data[0] : 0,
           ok ? img.data[1] : 0, ok ? img.data[2] : 0, ok ? img.data[3] : 0);
    sp_image_free(&img);

    // rotated tile: the quarter's width and height swap
    SpImage rot = {};
    sp_doc_render(doc, 1, 1.0f, 90, &quarter, &rot);
    printf("rotated tile: %d x %d\n", rot.width, rot.height);
    sp_image_free(&rot);

    char* toc = nullptr;
    int tocLen = 0;
    if (sp_doc_toc(doc, &toc, &tocLen)) {
        printf("toc: %.*s\n", tocLen, toc);
        sp_free(toc);
    }

    char* links = nullptr;
    int linksLen = 0;
    if (sp_doc_links(doc, 1, &links, &linksLen)) {
        printf("links p1: %.*s\n", linksLen, links);
        sp_free(links);
    }

    // whole-document search, in 5 ms slices
    SpSearch* search = sp_search_start(doc, "Chapter", 7, 0);
    int steps = 0;
    for (int done = 0; search && !done; steps++) {
        char* hits = nullptr;
        int hitsLen = 0;
        done = sp_search_step(search, 5, &hits, &hitsLen);
        printf("search step %d: %.*s\n", steps, hitsLen > 300 ? 300 : hitsLen, hits);
        sp_free(hits);
    }
    sp_search_free(search);

    sp_sel_pages(doc, 1, 1);
    char* text = nullptr;
    int textLen = 0;
    if (sp_sel_text(doc, &text, &textLen)) {
        printf("page 1 text: %.*s\n", textLen > 80 ? 80 : textLen, text);
        sp_free(text);
    }
    char* rects = nullptr;
    int rectsLen = 0;
    if (sp_sel_rects(doc, &rects, &rectsLen)) {
        printf("selection rects: %.*s\n", rectsLen > 200 ? 200 : rectsLen, rects);
        sp_free(rects);
    }

    // signing, when SP_SMOKE_PFX (and SP_SMOKE_PFX_PW, SP_SMOKE_SIGNED) are set:
    // sign page 1 with the .pfx, save to SP_SMOKE_SIGNED, list its signatures
    const char* pfx = getenv("SP_SMOKE_PFX");
    const char* signedPath = getenv("SP_SMOKE_SIGNED");
    if (pfx && signedPath) {
        SpRect box{40, 40, 180, 60};
        char* signErr = nullptr;
        int signedOk = sp_doc_sign(doc, nullptr, pfx, getenv("SP_SMOKE_PFX_PW"), "smoke test", nullptr, nullptr, 1,
                                   &box, nullptr, &signErr);
        printf("sign: %d %s\n", signedOk, signErr ? signErr : "");
        sp_free(signErr);
        char* saveErr = nullptr;
        if (signedOk && !sp_doc_save(doc, signedPath, &saveErr)) {
            printf("save failed: %s\n", saveErr ? saveErr : "");
            ok = false;
        }
        sp_free(saveErr);
        ok = ok && signedOk;
        int sErr = 0;
        SpDoc* sdoc = sp_doc_open_ex(signedPath, (int)strlen(signedPath), nullptr, 0, &sErr);
        char* sigs = nullptr;
        int sigsLen = 0;
        if (sdoc && sp_doc_signatures(sdoc, &sigs, &sigsLen)) {
            printf("signatures: %.*s\n", sigsLen, sigs);
            sp_free(sigs);
        }
        if (sdoc) {
            sp_doc_close(sdoc);
        }
    }

    sp_drain();
    sp_doc_close(doc);
    return ok ? 0 : 1;
}
