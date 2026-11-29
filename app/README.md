# SugotraPDF app

TypeScript in a Tauri 2 webview over the C++ document engines.

| Path                 | What                                                                          |
| -------------------- | ----------------------------------------------------------------------------- |
| `src/core/CoreApi.h` | C ABI over the engines (open, page sizes, render, search, selection, annots)  |
| `app/src-tauri/src/` | Rust: core thread (`core.rs`), commands + `sp://` scheme (`main.rs`), storage |
| `app/src/`           | UI: shell (`main.ts`), page view (`viewer.ts`), commands, i18n, sidebar       |

The UI's design tokens (colors, type, spacing) are in `app/src/tokens.css`, a copy of the design system's `tokens.css`.

## Engines

Build the C++ document engines and C ABI (`src/core/CoreApi.h`) before building the Tauri app:

- Linux: `bun cmd/ng-build.ts -linux -rel core_smoke` (static libs in `out/linux/rel/lib`, plus `out/linux/rel/core_smoke`).
- Windows cross-build from Linux: `bun cmd/ng-build.ts -win -rel core_smoke PdfPreview PdfFilter` (clang-cl output in `out/win/rel-clang`).
- Windows native: `bun cmd/ng-build.ts -rel core_smoke` (add `PdfPreview PdfFilter` for the Explorer shell DLLs).
- `SUMATRA_CORE_CONFIG` selects the engine output directory (`rel` by default; `dbg` on Linux, `rel-clang` for Linux-to-Windows cross-builds). Windows must always link a release engine build because ng's `-dbg` uses `/MTd`, while Rust links `/MT`.

## Build (Linux)

Needs bun, Rust, Node, and the Tauri Linux packages (WebKitGTK 4.1, libsoup 3).

- Build the engines first: `bun cmd/ng-build.ts -linux -rel core_smoke`
- Install frontend dependencies: `cd app && npm install`
- Dev server with live reload: `cd app && npx tauri dev`
- Standalone release binary: `cd app && npx tauri build --no-bundle` -> `app/src-tauri/target/release/sugotrapdf`
  - Always use `npx tauri build --no-bundle` rather than a plain `cargo build`; a plain `cargo build` leaves out `tauri/custom-protocol` and points the app at the dev server (`http://localhost:1420`).
- Debug engines: build engines with `-dbg` and run with `SUMATRA_CORE_CONFIG=dbg`.

## Build (Windows)

### Cross-build from Linux

Needs LLVM 20 (`clang-cl`, `lld-link`, `llvm-lib`, `llvm-rc`), `nasm`, the MSVC CRT + Windows SDK via `xwin` (`~/.xwin`), Rust target `x86_64-pc-windows-msvc`, and `~/.local/bin/makensis` for the NSIS installer.

- Executable only: `~/.local/bin/app-win-build`
  - Runs `bun cmd/ng-build.ts -win -rel core_smoke`, `npx vite build`, and `cargo build --release --target x86_64-pc-windows-msvc --features tauri/custom-protocol` (`SUMATRA_CORE_CONFIG=rel-clang`).
  - Output: `app/src-tauri/target/x86_64-pc-windows-msvc/release/sugotrapdf.exe`.
- NSIS installer: `~/.local/bin/app-win-installer`
  - Runs `bun cmd/ng-build.ts -win -rel core_smoke PdfPreview PdfFilter` and `npx tauri build --target x86_64-pc-windows-msvc --bundles nsis --config src-tauri/tauri.installer.conf.json`.
  - Output: `app/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe`.
  - `app/src-tauri/tauri.installer.conf.json` bundles `PdfPreview.dll` and `PdfFilter.dll` from `out/win/rel-clang`, and `app/src-tauri/windows/hooks.nsh` registers/unregisters them via `regsvr32.exe` for the current user.

### Native Windows

Needs bun, Visual Studio C++ tools, Rust (MSVC toolchain), and Node (WebView2 ships with Windows 10/11).

- `bun cmd/ng-build.ts -rel core_smoke` (add `PdfPreview PdfFilter` if building the installer)
- `cd app && npm install && npx tauri build --no-bundle`

### Release (GitHub Releases + updater)

The installer build signs the update package with `~/.tauri/sugotrapdf.key`
(keep it out of the repo; the public key is in `tauri.conf.json`). Losing the
key means installed copies can no longer update.

CI does the release (`.github/workflows/app.yml`; the key is the repo secret
`TAURI_SIGNING_PRIVATE_KEY`):

1. `cd app && npm version patch` (or `minor` / `major`). This bumps
   `package.json`, `tauri.conf.json`, `Cargo.toml` and `Cargo.lock`
   (`scripts/sync-version.ts`), commits and tags `v<version>`.
2. `git push --follow-tags`. The tag builds the installer and publishes the
   GitHub release with the installer, its `.sig` and `latest.json`. The app
   checks `releases/latest/download/latest.json` once a day.

By hand instead: `~/.local/bin/app-win-installer`, then
`cd app && bun scripts/release-manifest.ts "notes"`, and upload the three files
to a release tagged `v<version>`.

macOS linking is not wired up yet (`app/src-tauri/build.rs` panics there).

## UI language

- UI strings are written in Japanese and passed through `tr()` (`app/src/i18n.ts`); English translations live in `app/src/locales/en.ts`, keyed by the Japanese string (untranslated strings fall back to Japanese).
- Supports `{0}` placeholders and context suffixes such as `"目次|tab"`; `index.html` `title` / `aria-label` / `placeholder` attributes are translated at startup via `translateDocument()`.
- Defaults to `navigator.language`, or `localStorage["sugotra.lang"]` when overridden in settings (reloads the window on change).
- Wrap new Japanese strings in `app/src/*.ts` and export all keys for `locales/en.ts`:
  - `cd app && bun scripts/i18n-wrap.ts [--keys out.json]` (rewrites string/template literals into `tr(...)`; leaves existing `tr()` calls, imports, type literals, and property names untouched).

## Admin policy

- Place a read-only `policy.json` next to the executable (loaded by the `policy` command in `app/src-tauri/src/main.rs`).
- Example: `{"disable": ["ai", "file.openUrl"], "message": "Managed by IT"}`
  - `disable`: command IDs or dot-prefixes to remove (e.g. `"ai"` disables `"ai"` and `"ai.*"`).
  - `message`: optional notice shown in Settings → About (`このアプリについて`).

## Where it keeps things

Paths are defined in `app/src-tauri/src/store.rs` and `app/src-tauri/src/log.rs`:

| What                                                      | Windows                                 | Linux (XDG fallback)                                        |
| --------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------- |
| Settings (JSON, only values differing from defaults)      | `%APPDATA%\SugotraPDF\settings.json`    | `$XDG_CONFIG_HOME` / `~/.config/sugotrapdf/settings.json`   |
| History, per-file view, pins, bookmarks, session (SQLite) | `%LOCALAPPDATA%\SugotraPDF\library.db`  | `$XDG_DATA_HOME` / `~/.local/share/sugotrapdf/library.db`   |
| Log (Rust, JS, and C++ crashes; prior run `*.prev.log`)   | `%LOCALAPPDATA%\SugotraPDF\sugotra.log` | `$XDG_STATE_HOME` / `~/.local/state/sugotrapdf/sugotra.log` |

- On first start, SumatraPDF's `SumatraPDF-settings.txt` (from `%LOCALAPPDATA%\SumatraPDF`) is imported once (read-only) for matching preferences and file history.

## Shortcuts

`Ctrl+K` palette (type a number to jump to a page), `Ctrl+E` annotation tools, `Ctrl+O` open, `Ctrl+W` close tab, `Ctrl+=` / `Ctrl+-` zoom, `Ctrl+0` fit page, `Ctrl+1` actual size (100%), `Ctrl+2` fit width, `Ctrl+3` fit content, `Ctrl+G` go to page, `F11` fullscreen.
