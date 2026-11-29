// SumatraPDF's DDE server (service "SUMATRA", topic "control"), which TeX
// editors such as WinEdt and TeXnicCenter use for forward search:
//   [ForwardSearch("<pdf>","<source>",<line>,<col>[,<newwindow>,<focus>])]
//   [ForwardSearch("<source>",<line>,<col>[,<newwindow>,<focus>])]
//   [Open("<file>"[,<newwindow>,<focus>,<forcerefresh>])]
//   [GotoNamedDest("<file>","<dest>")]
//   [GotoPage("<file>",<page>)]
// Commands become the same requests as command-line arguments (tex::Cli).

use crate::tex::{Cli, Forward};

// one command's arguments, quotes removed
#[cfg_attr(not(windows), allow(dead_code))]
fn split_args(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for ch in s.chars() {
        match ch {
            '"' => quoted = !quoted,
            ',' if !quoted => out.push(std::mem::take(&mut cur).trim().to_string()),
            c => cur.push(c),
        }
    }
    out.push(cur.trim().to_string());
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse(cmds: &str) -> Vec<Cli> {
    let mut out = Vec::new();
    let mut rest = cmds.trim();
    while let Some(open) = rest.find('[') {
        // the closing ']' outside quotes
        let body = &rest[open + 1..];
        let mut quoted = false;
        let mut end = None;
        for (i, ch) in body.char_indices() {
            match ch {
                '"' => quoted = !quoted,
                ']' if !quoted => {
                    end = Some(i);
                    break;
                }
                _ => {}
            }
        }
        let Some(end) = end else { break };
        let cmd = &body[..end];
        rest = &body[end + 1..];
        let Some(paren) = cmd.find('(') else { continue };
        let name = cmd[..paren].trim().to_ascii_lowercase();
        let trimmed = cmd[paren + 1..].trim_end();
        let inner = trimmed.strip_suffix(')').unwrap_or(trimmed);
        let a = split_args(inner);
        let num = |i: usize| a.get(i).and_then(|v| v.parse::<i32>().ok());
        let mut cli = Cli::default();
        match name.as_str() {
            "forwardsearch" => {
                // with the PDF first, or just the source
                let (pdf, src, at) = if num(1).is_some() {
                    (None, a.first().cloned(), 1)
                } else {
                    (a.first().cloned(), a.get(1).cloned(), 2)
                };
                let Some(src) = src else { continue };
                cli.forward = Some(Forward {
                    pdf: pdf.clone(),
                    src,
                    line: num(at).unwrap_or(0),
                    col: num(at + 1).unwrap_or(0),
                });
                cli.files = pdf.into_iter().collect();
                cli.focus = num(at + 3).unwrap_or(0) != 0;
            }
            "open" => {
                cli.files = a.first().cloned().into_iter().collect();
                cli.focus = num(2).unwrap_or(1) != 0;
            }
            "gotonameddest" => {
                cli.files = a.first().cloned().into_iter().collect();
                cli.named_dest = a.get(1).cloned();
            }
            "gotopage" => {
                cli.files = a.first().cloned().into_iter().collect();
                cli.page = num(1);
            }
            _ => continue,
        }
        out.push(cli);
    }
    out
}

#[cfg(windows)]
fn decode_acp(bytes: &[u8]) -> String {
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_ACP};
    // Trim trailing NULs before decoding
    let trimmed = match bytes.iter().position(|&b| b == 0) {
        Some(pos) => &bytes[..pos],
        None => bytes,
    };
    if trimmed.is_empty() {
        return String::new();
    }
    unsafe {
        let len = MultiByteToWideChar(
            CP_ACP,
            0,
            trimmed.as_ptr(),
            trimmed.len() as i32,
            std::ptr::null_mut(),
            0,
        );
        if len <= 0 {
            return String::from_utf8_lossy(trimmed).into_owned();
        }
        let mut wide = vec![0u16; len as usize];
        let got = MultiByteToWideChar(
            CP_ACP,
            0,
            trimmed.as_ptr(),
            trimmed.len() as i32,
            wide.as_mut_ptr(),
            len,
        );
        if got <= 0 {
            return String::from_utf8_lossy(trimmed).into_owned();
        }
        String::from_utf16_lossy(&wide[..got as usize])
    }
}

#[cfg(windows)]
pub fn start(on_command: impl Fn(Cli) + Send + Sync + 'static) {
    use std::sync::OnceLock;
    use windows_sys::Win32::System::DataExchange::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetMessageW, TranslateMessage, MSG,
    };

    static HANDLER: OnceLock<Box<dyn Fn(Cli) + Send + Sync>> = OnceLock::new();
    static TOPIC: OnceLock<usize> = OnceLock::new();
    static SERVER: OnceLock<usize> = OnceLock::new();
    let _ = HANDLER.set(Box::new(on_command));

    unsafe extern "system" fn callback(
        typ: u32,
        _fmt: u32,
        _conv: HCONV,
        hsz1: HSZ,
        hsz2: HSZ,
        data: HDDEDATA,
        _d1: usize,
        _d2: usize,
    ) -> HDDEDATA {
        let topic = *TOPIC.get().unwrap_or(&0) as HSZ;
        let server = *SERVER.get().unwrap_or(&0) as HSZ;
        match typ {
            XTYP_CONNECT => {
                let ok = unsafe {
                    DdeCmpStringHandles(hsz1, topic) == 0 && DdeCmpStringHandles(hsz2, server) == 0
                };
                ok as usize as HDDEDATA
            }
            XTYP_EXECUTE => {
                if unsafe { DdeCmpStringHandles(hsz1, topic) } != 0 {
                    return std::ptr::null_mut();
                }
                const MAX_DDE_BYTES: usize = 64 * 1024;
                let n = unsafe { DdeGetData(data, std::ptr::null_mut(), 0, 0) } as usize;
                if n == 0 || n > MAX_DDE_BYTES {
                    crate::log::line(&format!("dde: rejecting payload of {n} bytes"));
                    return std::ptr::null_mut();
                }
                let mut buf = vec![0u8; n];
                unsafe { DdeGetData(data, buf.as_mut_ptr(), n as u32, 0) };
                // a Unicode client sends UTF-16LE (optionally with BOM), others the Windows ANSI code page
                let text = if n >= 2 && buf[0] == 0xFF && buf[1] == 0xFE {
                    let w: Vec<u16> = buf[2..]
                        .chunks_exact(2)
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
                        .collect();
                    String::from_utf16_lossy(&w)
                } else if n >= 2 && buf[1] == 0 {
                    let w: Vec<u16> = buf
                        .chunks_exact(2)
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
                        .collect();
                    String::from_utf16_lossy(&w)
                } else {
                    decode_acp(&buf)
                };
                let text = text.trim_end_matches('\0').to_string();
                crate::log::line(&format!("dde: {text}"));
                if let Some(h) = HANDLER.get() {
                    for cli in parse(&text) {
                        h(cli);
                    }
                }
                DDE_FACK as usize as HDDEDATA
            }
            _ => std::ptr::null_mut(),
        }
    }

    std::thread::spawn(|| unsafe {
        let mut inst: u32 = 0;
        let flags = APPCLASS_STANDARD
            | APPCMD_FILTERINITS
            | CBF_FAIL_ADVISES
            | CBF_FAIL_REQUESTS
            | CBF_FAIL_POKES
            | CBF_SKIP_ALLNOTIFICATIONS;
        if DdeInitializeW(&mut inst, Some(callback), flags, 0) != DMLERR_NO_ERROR {
            crate::log::line("dde: initialize failed");
            return;
        }
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let server = DdeCreateStringHandleW(inst, wide("SUMATRA").as_ptr(), CP_WINUNICODE);
        let topic = DdeCreateStringHandleW(inst, wide("control").as_ptr(), CP_WINUNICODE);
        let _ = SERVER.set(server as usize);
        let _ = TOPIC.set(topic as usize);
        if DdeNameService(inst, server, std::ptr::null_mut(), DNS_REGISTER).is_null() {
            crate::log::line("dde: SUMATRA is taken (is SumatraPDF running?)");
        }
        // DDEML talks through this thread's messages
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
}

#[cfg(not(windows))]
pub fn start(_on_command: impl Fn(Cli) + Send + Sync + 'static) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward() {
        let c = parse(r#"[ForwardSearch("C:\a b\x.pdf","C:\a b\x.tex",42,0,0,1)]"#);
        let f = c[0].forward.as_ref().unwrap();
        assert_eq!(
            (f.pdf.as_deref(), f.src.as_str(), f.line),
            (Some(r"C:\a b\x.pdf"), r"C:\a b\x.tex", 42)
        );
        assert!(c[0].focus);
        let c = parse(r#"[ForwardSearch("x.tex",7,0)][Open("y.pdf",0,1,0)]"#);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].forward.as_ref().unwrap().pdf, None);
        assert_eq!(c[1].files, vec!["y.pdf"]);
    }
}
