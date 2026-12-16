//! Windows, screens, processes and the screen capture.

use super::R;
use serde_json::{json, Value};
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject,
    EnumDisplayMonitors, GetDC, GetDIBits, GetMonitorInfoW, ReleaseDC, SelectObject, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HDC, HMONITOR, MONITORINFO, SRCCOPY,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetGUIThreadInfo, GetSystemMetrics, GetWindow,
    GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, RealGetWindowClassW, GUITHREADINFO, GWL_STYLE, GW_OWNER, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

/// Coordinates and captures in physical pixels on every screen, whatever
/// its scaling (150 %...).
pub fn dpi_aware() {
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

pub fn com_init() {
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
}

pub fn foreground() -> HWND {
    unsafe { GetForegroundWindow() }
}

pub fn title_of(window: HWND) -> String {
    let mut buffer = [0u16; 1024];
    let length = unsafe { GetWindowTextW(window, &mut buffer) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

pub fn pid_of(window: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    pid
}

pub fn hwnd_from(text: &str) -> HWND {
    HWND(text.trim().parse::<i64>().unwrap_or(0) as isize as *mut core::ffi::c_void)
}

fn owner(window: HWND) -> HWND {
    unsafe { GetWindow(window, GW_OWNER) }.unwrap_or_default()
}

/// Whether the active window is still the one the gestures were meant for:
/// the same window, another of the same application, or a popup it owns.
pub fn related(expected: HWND, expected_pid: u32, current: HWND) -> bool {
    if current == expected || current.is_invalid() {
        return true;
    }
    if expected_pid != 0 && pid_of(current) == expected_pid {
        return true;
    }
    let mut up = owner(current);
    for _ in 0..8 {
        if up.is_invalid() {
            break;
        }
        if up == expected || (expected_pid != 0 && pid_of(up) == expected_pid) {
            return true;
        }
        up = owner(up);
    }
    false
}

fn integrity_of(process: HANDLE) -> i64 {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(process, TOKEN_QUERY, &mut token).is_err() {
            return -1;
        }
        let mut length = 0u32;
        let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut length);
        let mut result = -1;
        if length > 0 {
            let mut buffer = vec![0u8; length as usize];
            if GetTokenInformation(
                token,
                TokenIntegrityLevel,
                Some(buffer.as_mut_ptr().cast()),
                length,
                &mut length,
            )
            .is_ok()
            {
                let label = &*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL);
                let sid = label.Label.Sid;
                let count = *GetSidSubAuthorityCount(sid) as u32;
                if count > 0 {
                    result = *GetSidSubAuthority(sid, count - 1) as i64;
                }
            }
        }
        let _ = CloseHandle(token);
        result
    }
}

/// Windows (UIPI) drops the input a normal program sends to a window run as
/// administrator: detected beforehand, from the integrity levels.
pub fn foreground_above_us() -> bool {
    let pid = pid_of(foreground());
    if pid == 0 {
        return false;
    }
    let mine = integrity_of(unsafe { GetCurrentProcess() });
    let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
    else {
        // A process this one cannot even query: unknown, not blocked.
        return false;
    };
    let theirs = integrity_of(process);
    let _ = unsafe { CloseHandle(process) };
    if theirs < 0 {
        return (0..0x3000).contains(&mine);
    }
    mine >= 0 && theirs > mine
}

/// A classic Win32 edit box that masks what is typed (ES_PASSWORD).
pub fn is_password_edit(window: HWND) -> bool {
    if window.is_invalid() {
        return false;
    }
    let mut buffer = [0u16; 256];
    let length = unsafe { RealGetWindowClassW(window, &mut buffer) } as usize;
    let class = String::from_utf16_lossy(&buffer[..length.min(256)]).to_lowercase();
    class.contains("edit") && (unsafe { GetWindowLongW(window, GWL_STYLE) } & 0x20) != 0
}

pub fn focus_is_password_edit() -> bool {
    let thread = unsafe { GetWindowThreadProcessId(foreground(), None) };
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetGUIThreadInfo(thread, &mut info) }.is_err() {
        return false;
    }
    is_password_edit(info.hwndFocus)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

pub struct Display {
    pub index: usize,
    pub primary: bool,
    pub bounds: Bounds,
}

impl Display {
    pub fn to_json(&self) -> Value {
        json!({"index": self.index, "primary": self.primary, "x": self.bounds.x, "y": self.bounds.y, "width": self.bounds.width, "height": self.bounds.height})
    }
}

pub fn virtual_bounds() -> Bounds {
    unsafe {
        Bounds {
            x: GetSystemMetrics(SM_XVIRTUALSCREEN),
            y: GetSystemMetrics(SM_YVIRTUALSCREEN),
            width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
            height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
        }
    }
}

unsafe extern "system" fn monitor(
    handle: HMONITOR,
    _: HDC,
    _: *mut RECT,
    data: LPARAM,
) -> windows::core::BOOL {
    let list = unsafe { &mut *(data.0 as *mut Vec<(bool, Bounds)>) };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(handle, &mut info) }.as_bool() {
        let r = info.rcMonitor;
        list.push((
            info.dwFlags & 1 != 0,
            Bounds {
                x: r.left,
                y: r.top,
                width: r.right - r.left,
                height: r.bottom - r.top,
            },
        ));
    }
    true.into()
}

/// Index 0 is the main screen, then left to right: the order the model sees.
pub fn displays() -> Vec<Display> {
    let mut list: Vec<(bool, Bounds)> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(monitor),
            LPARAM(&mut list as *mut _ as isize),
        );
    }
    list.sort_by_key(|(primary, b)| (!*primary, b.x, b.y));
    list.into_iter()
        .enumerate()
        .map(|(index, (primary, bounds))| Display {
            index,
            primary,
            bounds,
        })
        .collect()
}

pub fn window_bounds() -> Bounds {
    let handle = foreground();
    if !handle.is_invalid() && !unsafe { IsIconic(handle) }.as_bool() {
        let mut rect = RECT::default();
        // The DWM frame excludes the invisible resize borders.
        let mut found = unsafe {
            DwmGetWindowAttribute(
                handle,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut rect as *mut _ as *mut _,
                std::mem::size_of::<RECT>() as u32,
            )
        }
        .is_ok();
        if !found {
            found = unsafe { GetWindowRect(handle, &mut rect) }.is_ok();
        }
        let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
        if found && w > 40 && h > 40 {
            return Bounds {
                x: rect.left,
                y: rect.top,
                width: w,
                height: h,
            };
        }
    }
    virtual_bounds()
}

pub fn clamp(b: Bounds) -> Bounds {
    let v = virtual_bounds();
    let x = v.x.max(b.x);
    let y = v.y.max(b.y);
    let right = (v.x + v.width).min(b.x + b.width);
    let bottom = (v.y + v.height).min(b.y + b.height);
    Bounds {
        x,
        y,
        width: (right - x).max(1),
        height: (bottom - y).max(1),
    }
}

pub struct Shot {
    pub pixels: Vec<u8>,
    pub width: usize,
    pub height: usize,
}

/// The screen area, top-down BGRA, through GDI like the PowerShell bridge
/// (CopyFromScreen, SRCCOPY): what is shown to the user, at full resolution.
pub fn capture(b: Bounds) -> R<Shot> {
    let (w, h) = (b.width.max(1), b.height.max(1));
    unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("capture: GetDC".into());
        }
        let memory = CreateCompatibleDC(Some(screen));
        let bitmap = CreateCompatibleBitmap(screen, w, h);
        let previous = SelectObject(memory, bitmap.into());
        let copied = BitBlt(memory, 0, 0, w, h, Some(screen), b.x, b.y, SRCCOPY);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; (w * h * 4) as usize];
        SelectObject(memory, previous);
        let lines = GetDIBits(
            memory,
            bitmap,
            0,
            h as u32,
            Some(pixels.as_mut_ptr().cast()),
            &mut info,
            DIB_RGB_COLORS,
        );
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        copied.map_err(|e| format!("capture: {}", e.message()))?;
        if lines != h {
            return Err("capture: GetDIBits".into());
        }
        Ok(Shot {
            pixels,
            width: w as usize,
            height: h as usize,
        })
    }
}

fn process_name(pid: u32) -> String {
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buffer = [0u16; 1024];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(process);
        if !ok {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buffer[..size as usize]);
        let file = path.rsplit(['\\', '/']).next().unwrap_or("").to_owned();
        file.strip_suffix(".exe")
            .or_else(|| file.strip_suffix(".EXE"))
            .map(str::to_owned)
            .unwrap_or(file)
    }
}

unsafe extern "system" fn top_window(window: HWND, data: LPARAM) -> windows::core::BOOL {
    let list = unsafe { &mut *(data.0 as *mut Vec<(u32, HWND)>) };
    if unsafe { IsWindowVisible(window) }.as_bool() && owner(window).is_invalid() {
        let pid = pid_of(window);
        if !list.iter().any(|(p, _)| *p == pid) {
            list.push((pid, window));
        }
    }
    true.into()
}

/// The applications with a main window (Get-Process MainWindowTitle): name
/// order, at most 25.
pub fn open_windows() -> Vec<Value> {
    let mut list: Vec<(u32, HWND)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(top_window), LPARAM(&mut list as *mut _ as isize));
    }
    let mut entries: Vec<(String, u32, String)> = list
        .into_iter()
        .filter_map(|(pid, window)| {
            let title = title_of(window);
            (!title.is_empty()).then(|| (process_name(pid), pid, title))
        })
        .collect();
    entries.sort_by(|a, b| {
        a.0.to_lowercase()
            .cmp(&b.0.to_lowercase())
            .then(a.1.cmp(&b.1))
    });
    entries
        .into_iter()
        .take(25)
        .map(|(app, _, title)| json!({"title": title, "app": app}))
        .collect()
}
