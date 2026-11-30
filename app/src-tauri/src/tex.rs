// LaTeX integration, as SumatraPDF does it:
//   inverse search: a double click on the PDF runs the editor's command
//     line, with %f (source file), %l (line) and %c (column) filled in
//   forward search: the editor starts us with
//     -forward-search <source> <line>  (or sends DDE [ForwardSearch(...)])
// Also the other command-line arguments SumatraPDF takes that matter here.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Clone, Debug)]
pub struct Editor {
    pub name: String,
    pub cmd: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Forward {
    pub pdf: Option<String>,
    pub src: String,
    pub line: i32,
    pub col: i32,
}

// what a launch (or DDE) asks for
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Cli {
    pub files: Vec<String>,
    pub page: Option<i32>,
    pub named_dest: Option<String>,
    pub search: Option<String>,
    pub forward: Option<Forward>,
    // -inverse-search: becomes the setting, as in SumatraPDF
    pub inverse_search: Option<String>,
    pub focus: bool,
}

// flags that take a value we don't use: skipped with it
const SKIP_WITH_VALUE: &[&str] = &[
    "zoom",
    "view",
    "scroll",
    "lang",
    "print-to",
    "print-settings",
    "bgcolor",
    "bg-color",
    "fwdsearch-offset",
    "fwdsearch-width",
    "fwdsearch-color",
    "fwdsearch-permanent",
    "manga-mode",
    "appdata",
    "plugin",
    "stress-test",
    "n",
];

// a path as people write it: Windows' canonicalize gives \\?\C:\… and
// \\?\UNC\server\…, which other apps and the reader don't expect
pub fn plain_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

pub fn parse_args(args: &[String], cwd: &Path) -> Cli {
    let mut cli = Cli {
        focus: true,
        ..Default::default()
    };
    let abs = |p: &str| -> String {
        let pb = PathBuf::from(p);
        let full = if pb.is_absolute() { pb } else { cwd.join(pb) };
        plain_path(&std::fs::canonicalize(&full).unwrap_or(full))
    };
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        let flag = a
            .strip_prefix("--")
            .or_else(|| a.strip_prefix('-'))
            .or_else(|| {
                if cfg!(windows) {
                    a.strip_prefix('/')
                } else {
                    None
                }
            })
            .map(|f| f.to_ascii_lowercase());
        let next = |k: usize| args.get(i + k).cloned();
        match flag.as_deref() {
            None => cli.files.push(abs(a)),
            Some("page") => {
                cli.page = next(1).and_then(|v| v.parse().ok());
                i += 1;
            }
            Some("named-dest") | Some("nameddest") => {
                cli.named_dest = next(1);
                i += 1;
            }
            Some("search") => {
                cli.search = next(1);
                i += 1;
            }
            Some("inverse-search") => {
                cli.inverse_search = next(1);
                i += 1;
            }
            Some("forward-search") | Some("fwdsearch") => {
                if let (Some(src), Some(line)) = (next(1), next(2)) {
                    cli.forward = Some(Forward {
                        pdf: None,
                        src: abs(&src),
                        line: line.parse().unwrap_or(0),
                        col: 0,
                    });
                }
                i += 2;
            }
            Some(f) if SKIP_WITH_VALUE.contains(&f) => i += 1,
            // -reuse-instance, -new-window, -restrict, … : nothing to do
            Some(_) => {}
        }
        i += 1;
    }
    // the PDF a forward search is about: the file named with it
    if let Some(fw) = cli.forward.as_mut() {
        fw.pdf = cli.files.last().cloned();
    }
    cli
}

// ---- inverse search ----

// splits a command line template like SumatraPDF's InverseSearchCmdLine:
// whitespace separates, double quotes group (and are dropped)
fn split_template(t: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut any = false;
    for ch in t.chars() {
        match ch {
            '"' => {
                quoted = !quoted;
                any = true;
            }
            c if c.is_whitespace() && !quoted => {
                if any || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                any = false;
            }
            c => cur.push(c),
        }
    }
    if any || !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn fill(arg: &str, file: &str, line: i32, col: i32) -> String {
    let mut out = String::new();
    let mut it = arg.chars().peekable();
    while let Some(c) = it.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        match it.next() {
            Some('f') => out.push_str(file),
            Some('l') => out.push_str(&line.to_string()),
            Some('c') => out.push_str(&col.max(0).to_string()),
            Some('%') => out.push('%'),
            Some(o) => {
                out.push('%');
                out.push(o);
            }
            None => out.push('%'),
        }
    }
    out
}

// Reject UNC paths and control/macro/shell metacharacters in source file paths
fn is_safe_source_path(file: &str) -> bool {
    if file.is_empty() || file.starts_with(r"\\") || file.starts_with("//") {
        return false;
    }
    for ch in file.chars() {
        let c = ch as u32;
        if c < 0x20 || c == 0x7f {
            return false;
        }
        if matches!(
            ch,
            '"' | '\'' | '<' | '>' | '|' | '[' | ']' | ';' | '`' | '$' | '%'
        ) {
            return false;
        }
    }
    true
}

// each argument filled in on its own, so a file name never becomes two
// arguments or shell syntax
pub fn launch(template: &str, file: &str, line: i32, col: i32) -> Result<(), String> {
    if !is_safe_source_path(file) {
        return Err("unsafe-source-path".into());
    }
    let src = Path::new(file);
    if !src.is_file() {
        return Err("source-not-found".into());
    }
    let parts = split_template(template);
    let (prog, rest) = parts.split_first().ok_or("empty command")?;
    // Never substitute %f/%l/%c into the executable path itself
    if prog.contains('%') {
        return Err("unsafe-command".into());
    }
    let mut cmd = std::process::Command::new(prog);
    // VS Code and its forks: Code.exe started directly doesn't hand --goto
    // to the window that's already open; their `code` command runs it as
    // node with the CLI script instead, and so do we
    if let Some(cli) = vscode_cli(prog) {
        if !rest
            .iter()
            .any(|a| a.to_ascii_lowercase().ends_with("cli.js"))
        {
            cmd.arg(cli).env("ELECTRON_RUN_AS_NODE", "1");
        }
    }
    for a in rest {
        cmd.arg(fill(a, file, line, col));
    }
    if let Some(dir) = src.parent() {
        if dir.is_dir() {
            cmd.current_dir(dir);
        }
    }
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

// resources\app\out\cli.js next to Code.exe (or VSCodium.exe, Cursor.exe…),
// also in the versioned subfolder newer installs use
fn vscode_cli(prog: &str) -> Option<PathBuf> {
    let exe = Path::new(prog);
    let name = exe.file_name()?.to_string_lossy().to_ascii_lowercase();
    const EXES: &[&str] = &[
        "code.exe",
        "code - insiders.exe",
        "vscodium.exe",
        "cursor.exe",
        "windsurf.exe",
    ];
    if !EXES.contains(&name.as_str()) {
        return None;
    }
    let dir = exe.parent()?;
    let rel = Path::new("resources")
        .join("app")
        .join("out")
        .join("cli.js");
    let direct = dir.join(&rel);
    if direct.is_file() {
        return Some(direct);
    }
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path().join(&rel))
        .find(|p| p.is_file())
}

// ---- editors on this machine ----

#[cfg(windows)]
pub fn detect_editors() -> Vec<Editor> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    const CUR: &str = r"Software\Microsoft\Windows\CurrentVersion";
    enum Kind {
        BinaryPath,
        BinaryDir,
        SiblingPath,
    }
    // SumatraPDF's table (src/shared/AppTools.cpp), plus VS Code's
    // system-wide installer
    let rules: Vec<(&str, &str, &str, Kind, String, &str)> = vec![
        (
            "Visual Studio Code",
            "Code.exe",
            r#"--goto "%f:%l""#,
            Kind::BinaryPath,
            format!(r"{CUR}\Uninstall\{{771FD6B0-FA20-440A-A002-3B3BAC16DC50}}_is1"),
            "DisplayIcon",
        ),
        (
            "Visual Studio Code",
            "Code.exe",
            r#"--goto "%f:%l""#,
            Kind::BinaryPath,
            format!(r"{CUR}\Uninstall\{{EA457B21-F73E-494C-ACAB-524FDE069978}}_is1"),
            "DisplayIcon",
        ),
        (
            "WinEdt",
            "WinEdt.exe",
            r#""[Open(|%f|);SelPar(%l,8)]""#,
            Kind::BinaryPath,
            format!(r"{CUR}\App Paths\WinEdt.exe"),
            "",
        ),
        (
            "WinEdt",
            "WinEdt.exe",
            r#""[Open(|%f|);SelPar(%l,8)]""#,
            Kind::BinaryDir,
            r"Software\WinEdt".into(),
            "Install Root",
        ),
        (
            "Notepad++",
            "notepad++.exe",
            r#"-n%l "%f""#,
            Kind::BinaryPath,
            format!(r"{CUR}\App Paths\notepad++.exe"),
            "",
        ),
        (
            "Notepad++",
            "notepad++.exe",
            r#"-n%l "%f""#,
            Kind::BinaryDir,
            r"Software\Notepad++".into(),
            "",
        ),
        (
            "Notepad++",
            "notepad++.exe",
            r#"-n%l "%f""#,
            Kind::BinaryPath,
            format!(r"{CUR}\Uninstall\Notepad++"),
            "DisplayIcon",
        ),
        (
            "Sublime Text",
            "sublime_text.exe",
            r#""%f:%l:%c""#,
            Kind::BinaryPath,
            format!(r"{CUR}\Uninstall\Sublime Text_is1"),
            "DisplayIcon",
        ),
        (
            "Sublime Text",
            "sublime_text.exe",
            r#""%f:%l:%c""#,
            Kind::BinaryDir,
            format!(r"{CUR}\Uninstall\Sublime Text 3_is1"),
            "InstallLocation",
        ),
        (
            "Sublime Text",
            "sublime_text.exe",
            r#""%f:%l:%c""#,
            Kind::BinaryDir,
            format!(r"{CUR}\Uninstall\Sublime Text 2_is1"),
            "InstallLocation",
        ),
        (
            "TeXnicCenter",
            "TeXnicCenter.exe",
            r#"/ddecmd "[goto('%f', '%l')]""#,
            Kind::BinaryDir,
            r"Software\ToolsCenter\TeXnicCenterNT".into(),
            "AppPath",
        ),
        (
            "TeXnicCenter",
            "TeXnicCenter.exe",
            r#"/ddecmd "[goto('%f', '%l')]""#,
            Kind::BinaryDir,
            format!(r"{CUR}\Uninstall\TeXnicCenter_is1"),
            "InstallLocation",
        ),
        (
            "TeXnicCenter",
            "TEXCNTR.exe",
            r#"/ddecmd "[goto('%f', '%l')]""#,
            Kind::BinaryDir,
            r"Software\ToolsCenter\TeXnicCenter".into(),
            "AppPath",
        ),
        (
            "WinShell",
            "WinShell.exe",
            r#"-c "%f" -l %l"#,
            Kind::BinaryDir,
            format!(r"{CUR}\Uninstall\WinShell_is1"),
            "InstallLocation",
        ),
        (
            "gVim",
            "gvim.exe",
            r#""%f" +%l"#,
            Kind::BinaryPath,
            r"Software\Vim\Gvim".into(),
            "path",
        ),
        (
            "Texmaker",
            "texmaker.exe",
            r#""%f" -line %l"#,
            Kind::SiblingPath,
            format!(r"{CUR}\Uninstall\Texmaker"),
            "UninstallString",
        ),
        (
            "TeXworks",
            "TeXworks.exe",
            r#"-p=%l "%f""#,
            Kind::BinaryDir,
            format!(r"{CUR}\Uninstall\{{41DA4817-4D2A-4D83-AD02-6A2D95DC8DCB}}_is1"),
            "InstallLocation",
        ),
        (
            "TeXstudio",
            "texstudio.exe",
            r#""%f" -line %l"#,
            Kind::BinaryDir,
            format!(r"{CUR}\Uninstall\TeXstudio"),
            "InstallLocation",
        ),
    ];
    let read = |key: &str, value: &str| -> Option<String> {
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            if let Ok(k) = RegKey::predef(root).open_subkey(key) {
                if let Ok(v) = k.get_value::<String, _>(value) {
                    return Some(v);
                }
            }
        }
        None
    };
    let mut out: Vec<Editor> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut add = |name: &str, exe: PathBuf, args: &str| {
        let key = exe.to_string_lossy().to_lowercase();
        if seen.contains(&key) || !exe.is_file() {
            return;
        }
        seen.push(key);
        out.push(Editor {
            name: name.into(),
            cmd: format!("\"{}\" {}", exe.display(), args),
        });
    };
    for (name, bin, args, kind, key, value) in &rules {
        let Some(raw) = read(key, value) else {
            continue;
        };
        // DisplayIcon may be "path,0" and quoted
        let raw = raw.trim().trim_matches('"');
        let raw = raw.split(',').next().unwrap_or(raw).trim_matches('"');
        let p = PathBuf::from(raw);
        let exe = match kind {
            Kind::BinaryPath => p,
            Kind::BinaryDir => p.join(bin),
            Kind::SiblingPath => p.parent().map(|d| d.join(bin)).unwrap_or(p),
        };
        add(name, exe, args);
    }
    // VS Code's per-user install, where the registry entry is often missing
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let exe = PathBuf::from(local).join(r"Programs\Microsoft VS Code\Code.exe");
        add("Visual Studio Code", exe, r#"--goto "%f:%l""#);
    }
    out
}

#[cfg(not(windows))]
pub fn detect_editors() -> Vec<Editor> {
    let rules = [
        ("Visual Studio Code", "code", r#"--goto "%f:%l""#),
        ("VSCodium", "codium", r#"--goto "%f:%l""#),
        ("Zed", "zed", r#""%f:%l""#),
        ("Sublime Text", "subl", r#""%f:%l:%c""#),
        ("TeXstudio", "texstudio", r#""%f" --line %l"#),
        ("Texmaker", "texmaker", r#""%f" -line %l"#),
        ("Kate", "kate", r#"--line %l -- "%f""#),
        ("gVim", "gvim", r#"--remote-silent +%l -- "%f""#),
        ("Emacs", "emacsclient", r#"-n +%l -- "%f""#),
        ("gedit", "gedit", r#"+%l -- "%f""#),
    ];
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    rules
        .iter()
        .filter_map(|(name, bin, args)| {
            let exe = dirs.iter().map(|d| d.join(bin)).find(|p| p.is_file())?;
            Some(Editor {
                name: (*name).into(),
                cmd: format!("\"{}\" {}", exe.display(), args),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain() {
        assert_eq!(plain_path(Path::new(r"\\?\E:\a\b.pdf")), r"E:\a\b.pdf");
        assert_eq!(
            plain_path(Path::new(r"\\?\UNC\srv\share\b.pdf")),
            r"\\srv\share\b.pdf"
        );
        assert_eq!(plain_path(Path::new("/tmp/x.pdf")), "/tmp/x.pdf");
    }

    #[test]
    fn template() {
        assert_eq!(
            split_template(r#""C:\Program Files\Code.exe" --goto "%f:%l""#),
            vec![r"C:\Program Files\Code.exe", "--goto", "%f:%l"]
        );
        assert_eq!(fill("%f:%l:%c", "a b.tex", 3, 0), "a b.tex:3:0");
        assert_eq!(fill("100%%", "", 0, 0), "100%");
    }

    #[test]
    fn args() {
        let a: Vec<String> = [
            "-reuse-instance",
            "/tmp/x.pdf",
            "-forward-search",
            "/tmp/x.tex",
            "12",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let c = parse_args(&a, Path::new("/"));
        assert_eq!(c.files, vec!["/tmp/x.pdf"]);
        let f = c.forward.unwrap();
        assert_eq!(
            (f.src.as_str(), f.line, f.pdf.as_deref()),
            ("/tmp/x.tex", 12, Some("/tmp/x.pdf"))
        );
    }
}

#[cfg(test)]
mod vscode_tests {
    use super::vscode_cli;
    use std::fs;

    #[test]
    fn finds_vscode_cli_script() {
        let root = std::env::temp_dir().join(format!("sp-vscode-{}", std::process::id()));
        let rel = ["resources", "app", "out", "cli.js"].iter().collect::<std::path::PathBuf>();
        // classic layout: next to Code.exe
        let a = root.join("a");
        fs::create_dir_all(a.join(&rel).parent().unwrap()).unwrap();
        fs::write(a.join(&rel), "").unwrap();
        assert_eq!(vscode_cli(a.join("Code.exe").to_str().unwrap()), Some(a.join(&rel)));
        // versioned subfolder
        let b = root.join("b");
        fs::create_dir_all(b.join("1a2b3c").join(&rel).parent().unwrap()).unwrap();
        fs::write(b.join("1a2b3c").join(&rel), "").unwrap();
        assert_eq!(vscode_cli(b.join("Code.exe").to_str().unwrap()), Some(b.join("1a2b3c").join(&rel)));
        // other editors are left alone
        assert_eq!(vscode_cli(a.join("texstudio.exe").to_str().unwrap()), None);
        let _ = fs::remove_dir_all(&root);
    }
}
