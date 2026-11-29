// Links the C++ engines and runs tauri-build. Build the engines first:
//   Linux:   bun cmd/ng-build.ts -linux -rel core_smoke
//   Windows: bun cmd/ng-build.ts -rel core_smoke
//
// SUMATRA_CORE_CONFIG picks the ng config (default "rel"; Windows must use a
// release config: ng's dbg uses the debug CRT, which Rust can't link with).
// SUMATRA_CORE_LIB_DIR overrides the whole library directory.

use std::env;
use std::path::PathBuf;

// link order of the ng `core_smoke` target: sumatra-core first, deps after
const CORE_LIBS: &[&str] = &[
    "sumatra-core",
    "app",
    "appver",
    "engines",
    "base",
    "a-unrar",
    "lzma",
    "mupdf",
    "cmark-gfm",
    "a-gumbo",
    "a-mujs",
    "a-extract",
    "a-harfbuzz",
    "a-freetype",
    "a-lcms2",
    "a-openjpeg",
    "a-jbig2dec",
    "libjpeg-turbo",
    "a-libarchive",
    "zxing",
    "tesseract",
    "leptonica",
    "chmdec",
    "msdes",
    "djvudec",
    "jxldec",
    "heicdec",
    "dav1d",
    "a-brotli",
    "a-libwebp",
    "a-zopfli",
    "synctex",
    "a-zlib",
];

// system libraries base/ and the engines use on Linux
const LINUX_SYS_LIBS: &[&str] = &[
    "stdc++",
    "X11",
    "pangocairo-1.0",
    "pango-1.0",
    "harfbuzz",
    "cairo",
    "gdk_pixbuf-2.0",
    "gio-2.0",
    "gobject-2.0",
    "glib-2.0",
    "fontconfig",
    "freetype",
    "ssl",
    "crypto",
    "Xcursor",
    "Xi",
    "m",
    "pthread",
];

// system libraries base/ and the engines use on Windows (ng's test_engines winLibs)
const WINDOWS_SYS_LIBS: &[&str] = &[
    "advapi32",
    "comctl32",
    "comdlg32",
    "crypt32",
    "gdi32",
    "gdiplus",
    "kernel32",
    "msimg32",
    "ole32",
    "oleaut32",
    "shell32",
    "shlwapi",
    "urlmon",
    "user32",
    "version",
    "windowscodecs",
    "winspool",
    "wintrust",
];

// ng-build output dir for this target: out/linux/<config> or out/win/<config>
fn out_dir(plat: &str) -> PathBuf {
    if let Ok(dir) = env::var("SUMATRA_CORE_LIB_DIR") {
        // points at .../lib; the embedded resource sits one level up
        return PathBuf::from(dir).join("..");
    }
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    // Windows: always rel. ng builds dbg with the debug CRT (/MTd), which
    // Rust can't link against
    let config = env::var("SUMATRA_CORE_CONFIG").unwrap_or_else(|_| "rel".into());
    manifest.join("../../out").join(plat).join(config)
}

fn require(path: PathBuf, plat_flag: &str) -> PathBuf {
    if !path.exists() {
        panic!(
            "missing {}: run `bun cmd/ng-build.ts{plat_flag} -rel core_smoke` first",
            path.display()
        );
    }
    println!("cargo:rerun-if-changed={}", path.display());
    path
}

fn link_linux() {
    let dir = out_dir("linux");
    // the libs reference each other in both directions: link them as a group
    println!("cargo:rustc-link-arg=-Wl,--start-group");
    for name in CORE_LIBS {
        let lib = require(dir.join("lib").join(format!("lib{name}.a")), " -linux");
        println!("cargo:rustc-link-arg={}", lib.display());
    }
    println!("cargo:rustc-link-arg=-Wl,--end-group");

    // the embedded resource archive (fonts, ...) the app lib reads (gEmbeddedLzsa)
    let embedded = require(dir.join("embedded.o"), " -linux");
    println!("cargo:rustc-link-arg={}", embedded.display());

    for name in LINUX_SYS_LIBS {
        println!("cargo:rustc-link-arg=-l{name}");
    }
}

// ng builds with the static CRT (/MT); .cargo/config.toml makes Rust match
fn link_windows() {
    let dir = out_dir("win");
    // link.exe searches all libs repeatedly, so no grouping is needed
    for name in CORE_LIBS {
        let lib = require(dir.join("lib").join(format!("{name}.lib")), "");
        println!("cargo:rustc-link-arg={}", lib.display());
    }

    // the embedded archive is an RCDATA resource (IDR_EMBEDDED_PAK) there
    let embedded = require(dir.join("embedded.res"), "");
    println!("cargo:rustc-link-arg={}", embedded.display());

    // the main thread's stack: Windows' 1 MB default against Linux's 8 MB
    println!("cargo:rustc-link-arg=/STACK:8388608");

    // the whole process on the static CRT: some default-lib directive asks for
    // the DLL UCRT (ucrt.lib), which would give the engines a second heap
    for name in ["ucrt.lib", "msvcrt.lib", "vcruntime.lib"] {
        println!("cargo:rustc-link-arg=/NODEFAULTLIB:{name}");
    }
    println!("cargo:rustc-link-arg=libucrt.lib");

    for name in WINDOWS_SYS_LIBS {
        println!("cargo:rustc-link-lib=dylib={name}");
    }
}

fn link_core() {
    println!("cargo:rerun-if-env-changed=SUMATRA_CORE_LIB_DIR");
    println!("cargo:rerun-if-env-changed=SUMATRA_CORE_CONFIG");

    match env::var("CARGO_CFG_TARGET_OS").unwrap().as_str() {
        "linux" => link_linux(),
        "windows" => link_windows(),
        os => panic!("sugotrapdf: linking the engines isn't set up for {os} yet"),
    }
}

fn main() {
    link_core();
    tauri_build::build();
}
