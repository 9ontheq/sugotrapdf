<div align="center">

# SugotraPDF

**A fast, quiet document reader for Windows and Linux.**

PDF · EPUB · MOBI · FB2 · XPS · DjVu · CBZ/CBR · CHM · images

[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-blue.svg)](COPYING)
![Platform: Windows | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078d4.svg)
[![Release](https://img.shields.io/github/v/release/9ontheq/sugotrapdf?include_prereleases)](https://github.com/9ontheq/sugotrapdf/releases)

English | [日本語](readme.ja.md)

</div>

---

SugotraPDF is a document reader built on the rendering engines of
[SumatraPDF](https://github.com/sumatrapdfreader/sumatrapdf). The C++ engines
are kept as they are; the interface is new, written in Rust
([Tauri 2](https://tauri.app/)) and TypeScript.

The page fills the window. Toolbars and the sidebar appear when you call them,
and every command is in one palette (`Ctrl+K`).

## Contents

- [Features](#features)
- [Install](#install)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Network use](#network-use)
- [For administrators](#for-administrators)
- [Building from source](#building-from-source)
- [Project layout](#project-layout)
- [Contributing](#contributing)
- [License](#license)

## Features

### Reading

- Single page, continuous, two-page and book layouts; right-to-left for manga
- Reading modes (normal, sepia, night) with brightness and contrast
- Tabs, sessions and saved workspaces; reopens where you left off
- Outline, page thumbnails, bookmarks, full-text search
- Read aloud, auto-scroll, reading bar, focus mode, presentation mode
- Translation of selected text in place (Google, or DeepL with your own key)

### Annotating and editing

- Highlight, underline, strikeout, notes, free text, shapes, ink, stamps
- Handwritten signatures, file attachments, redaction
- Form filling
- Page organizer: reorder, rotate, delete, extract, merge PDFs

### Exporting

- Images (PNG, JPEG), text, HTML, Word
- Compress, add or remove a password (AES-256), flatten, watermark, page numbers
- Annotation lists as Markdown or CSV
- PDF from ebooks, comics and images
- OCR to make scanned documents searchable (Tesseract)

### Digital signatures

- Sign with a certificate from the Windows certificate store or a .pfx/.p12 file
- Sign an existing signature field or place a new one
- Signature status in the toolbar; signer and validity in the sidebar

### Windows integration

- Modern print dialog with preview
- Explorer thumbnails and preview pane
- Windows Search full-text indexing
- Screen-snip hotkey that works from any app and opens the snip in a tab
- Automatic updates from GitHub Releases

### Also

- SyncTeX forward and inverse search for LaTeX, with common editors detected
- Optional AI assistant: ask about the document with your own Claude API key or
  Claude Code
- SumatraPDF's keyboard shortcuts; imports SumatraPDF's settings and history on
  first start
- English and Japanese interface

## Install

Download `SugotraPDF_<version>_x64-setup.exe` from
[Releases](https://github.com/9ontheq/sugotrapdf/releases) and run it.

- Windows 10 or 11, x64
- Installs for the current user; no administrator rights needed
- Uses Microsoft Edge WebView2; the installer fetches it if it is missing
- Checks for updates once a day (Settings → About to turn off)

### Linux

Also on [Releases](https://github.com/9ontheq/sugotrapdf/releases), for x64:
`.deb` (Debian, Ubuntu), `.rpm` (Fedora, openSUSE) and `.AppImage` (any
distribution; updates itself). Windows-only features (print dialog, Explorer
integration, screen snip, certificate store) are not available.

## Keyboard shortcuts

SumatraPDF's shortcuts work as before. A few to start with:

| Key            | Action          |
| -------------- | --------------- |
| `Ctrl+K`       | Command palette |
| `Ctrl+O`       | Open            |
| `Ctrl+F`       | Find            |
| `Ctrl+Shift+S` | Save            |
| `Ctrl+S`       | Save as         |
| `Ctrl+,`       | Settings        |
| `F8`           | Toolbar         |
| `F12`          | Sidebar         |
| `F11`          | Full screen     |
| `F5`           | Presentation    |

All shortcuts can be changed in Settings → Shortcuts.

## Network use

SugotraPDF works offline. It connects only in these cases:

| When                                    | Where                                      |
| --------------------------------------- | ------------------------------------------ |
| Update check (daily; can be turned off) | github.com                                 |
| Translating selected text               | Google or DeepL                            |
| Web search from selected text           | Your chosen search engine, in your browser |
| AI assistant (only when set up)         | api.anthropic.com                          |
| OCR, first use of each language         | github.com (language data)                 |
| Opening a URL you enter                 | That URL                                   |

No usage data is collected.

## For administrators

A `policy.json` turns features off. SugotraPDF reads the first one it finds:

1. `%ProgramData%\SugotraPDF\policy.json`
2. `policy.json` next to `sugotrapdf.exe`

```json
{
  "disable": ["ai", "translate", "file.openUrl"],
  "message": "Managed by IT"
}
```

`disable` lists command IDs or prefixes (`"ai"` turns off every `ai.*`
command). `message` is shown in Settings → About.

## Building from source

### Requirements

- [Bun](https://bun.sh/)
- [Rust](https://rustup.rs/) (stable)
- [Node.js](https://nodejs.org/)
- Windows: Visual Studio 2022 C++ build tools and the Rust MSVC toolchain
- Linux: the [Tauri prerequisites](https://tauri.app/start/prerequisites/)
  (WebKitGTK 4.1, libsoup 3)

### Windows

```sh
# document engines and Explorer extensions
bun cmd/ng-build.ts -rel core_smoke PdfPreview PdfFilter

# the app and its installer
cd app
npm install
npx tauri build
```

### Linux

Windows-only features are unavailable in Linux builds.

```sh
bun cmd/ng-build.ts -linux -rel core_smoke
cd app
npm install
npx tauri build --no-bundle   # app/src-tauri/target/release/sugotrapdf
```

Cross-building the Windows installer from Linux and publishing a release are
described in [app/README.md](app/README.md).

## Project layout

```
app/
  src/          UI (TypeScript)
  src-tauri/    Rust: commands, rendering thread, storage, Windows integration
src/
  core/         C API over the engines, used by the Rust side
  base/         utilities (strings, files, archives, ...)
  shared/       document engines (PDF, ebooks, comics, DjVu, ...)
  ng/           glue the engines need (settings, fonts, thumbnails)
  previewer/    Explorer preview and thumbnail handler (PdfPreview.dll)
  ifilter/      Windows Search filter (PdfFilter.dll)
ext/            third-party libraries (MuPDF, FreeType, HarfBuzz, Tesseract, ...)
  patches/      local changes to third-party code
cmd/            build scripts (Bun)
```

The UI asks Rust for pages and text. Rust calls the C++ engines through
`src/core/CoreApi.h` on a dedicated thread and sends rendered tiles back over a
custom protocol.

## Contributing

Bug reports and pull requests are welcome on
[GitHub](https://github.com/9ontheq/sugotrapdf/issues).

- Format TypeScript with Prettier and C++ in `src/` with clang-format.
- UI strings are written in Japanese inside `tr()`; English is in
  `app/src/locales/en.ts`.
- Changes to `ext/mupdf` need a matching patch in `ext/patches/`.

Security issues: see [SECURITY.md](SECURITY.md).

## License

SugotraPDF is licensed under the [GNU General Public License v3](COPYING).
MuPDF is under AGPLv3, and some components are under BSD-style licenses
([COPYING.BSD](COPYING.BSD)). See [AUTHORS](AUTHORS).

SugotraPDF is an independent project, not affiliated with SumatraPDF or its
authors.
