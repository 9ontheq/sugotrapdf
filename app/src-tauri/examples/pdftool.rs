// cargo run --release --example pdftool -- clean args… [+ tool args…]:
// runs mupdf tools through the core one after another on one thread, as
// the app's core thread does (for trying arguments)
use std::ffi::CString;
use std::os::raw::{c_char, c_int};

extern "C" {
    fn sp_init() -> c_int;
    fn sp_pdf_tool(tool: *const c_char, args: *const *const c_char, n: c_int) -> c_int;
}

fn main() {
    let all: Vec<String> = std::env::args().skip(1).collect();
    std::thread::Builder::new()
        .stack_size(2 << 20)
        .spawn(move || {
            unsafe { sp_init() };
            for run in all.split(|a| a == "+") {
                let mut a = run.to_vec();
                let tool = CString::new(a.remove(0)).unwrap();
                let c: Vec<CString> = a
                    .iter()
                    .map(|s| CString::new(s.as_str()).unwrap())
                    .collect();
                let p: Vec<*const c_char> = c.iter().map(|c| c.as_ptr()).collect();
                let r = unsafe { sp_pdf_tool(tool.as_ptr(), p.as_ptr(), p.len() as c_int) };
                println!("result {r}");
            }
        })
        .unwrap()
        .join()
        .unwrap();
}
