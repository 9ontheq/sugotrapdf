// The window's system menu (Restore, Move, Size, Minimize, Maximize, Close)
// at the pointer, for a right-click on the custom title bar: what a native
// title bar shows there. Windows only; elsewhere the page shows its own menu.

#[tauri::command]
pub fn system_menu(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{HWND, POINT};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnableMenuItem, GetCursorPos, GetSystemMenu, IsZoomed, PostMessageW,
            SetMenuDefaultItem, TrackPopupMenu, MF_ENABLED, MF_GRAYED, SC_CLOSE, SC_MAXIMIZE,
            SC_MOVE, SC_RESTORE, SC_SIZE, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_SYSCOMMAND,
        };
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        unsafe {
            let menu = GetSystemMenu(hwnd, 0);
            if menu.is_null() {
                return Err("no system menu".into());
            }
            // the states a native title bar would set
            let max = IsZoomed(hwnd) != 0;
            let on = |b: bool| if b { MF_ENABLED } else { MF_GRAYED };
            EnableMenuItem(menu, SC_RESTORE, on(max));
            EnableMenuItem(menu, SC_MOVE, on(!max));
            EnableMenuItem(menu, SC_SIZE, on(!max));
            EnableMenuItem(menu, SC_MAXIMIZE, on(!max));
            SetMenuDefaultItem(menu, SC_CLOSE, 0);
            let mut pt = POINT { x: 0, y: 0 };
            GetCursorPos(&mut pt);
            let cmd = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                pt.x,
                pt.y,
                0,
                hwnd,
                std::ptr::null(),
            );
            if cmd != 0 {
                PostMessageW(hwnd, WM_SYSCOMMAND, cmd as usize, 0);
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("unsupported".into())
    }
}
