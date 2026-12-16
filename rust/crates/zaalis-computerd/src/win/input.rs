//! Simulated input through SendInput, whose answer is checked: fewer events
//! inserted than sent means Windows refused them (secure desktop, locked
//! session), and the gesture must not be reported as done.

use super::keys::extended;
use super::{Ctx, R};
use windows::Win32::Foundation::{GetLastError, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYBD_EVENT_FLAGS, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};

const KEYUP: u32 = 0x2;
const UNICODE: u32 = 0x4;

fn key_record(vk: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: KEYBD_EVENT_FLAGS(flags),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn mouse_record(flags: u32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: data as _,
                dwFlags: MOUSE_EVENT_FLAGS(flags),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn flush(batch: &mut Vec<INPUT>) -> R<()> {
    if batch.is_empty() {
        return Ok(());
    }
    let count = batch.len();
    let sent = unsafe { SendInput(batch, std::mem::size_of::<INPUT>() as i32) } as usize;
    let error = unsafe { GetLastError() }.0;
    batch.clear();
    if sent != count {
        return Err(format!(
            "input-blocked: SendInput a insere {sent}/{count} evenements (erreur Windows {error})"
        )
        .into());
    }
    Ok(())
}

pub fn mouse(flags: u32) -> R<()> {
    flush(&mut vec![mouse_record(flags, 0)])
}

pub fn move_to(x: i32, y: i32) -> R<()> {
    unsafe { SetCursorPos(x, y) }.map_err(|e| {
        format!(
            "input-blocked: SetCursorPos refuse (erreur Windows {})",
            e.code().0 & 0xFFFF
        )
        .into()
    })
}

pub fn cursor() -> R<(i32, i32)> {
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }?;
    Ok((point.x, point.y))
}

fn is_down(vk: i32) -> bool {
    (unsafe { GetAsyncKeyState(vk) } as u16 & 0x8000) != 0
}

/// Releases a key only if it is down.
pub fn release_key(vk: u16) -> R<bool> {
    if !is_down(vk as i32) {
        return Ok(false);
    }
    flush(&mut vec![key_record(vk, 0, extended(vk) | KEYUP)])?;
    Ok(true)
}

pub fn release_button(vk: i32, up: u32) -> R<bool> {
    if !is_down(vk) {
        return Ok(false);
    }
    mouse(up)?;
    Ok(true)
}

/// Every character is sent as itself (KEYEVENTF_UNICODE), whatever the
/// keyboard layout; the clipboard is never touched. Counts UTF-16 units.
pub fn type_text(ctx: &Ctx, text: &str) -> R<usize> {
    let mut batch = Vec::new();
    let mut typed = 0;
    for unit in text.encode_utf16() {
        if unit == '\r' as u16 {
            continue;
        }
        if unit == '\n' as u16 || unit == '\t' as u16 {
            let vk = if unit == '\n' as u16 { 0x0D } else { 0x09 };
            batch.push(key_record(vk, 0, 0));
            batch.push(key_record(vk, 0, KEYUP));
        } else {
            batch.push(key_record(0, unit, UNICODE));
            batch.push(key_record(0, unit, UNICODE | KEYUP));
        }
        typed += 1;
        if batch.len() >= 64 {
            flush(&mut batch)?;
            ctx.sleep(12)?;
        }
    }
    flush(&mut batch)?;
    Ok(typed)
}

pub fn press(modifiers: &[u16], up: bool) -> R<()> {
    let mut batch: Vec<INPUT> = if up {
        modifiers
            .iter()
            .rev()
            .map(|vk| key_record(*vk, 0, extended(*vk) | KEYUP))
            .collect()
    } else {
        modifiers
            .iter()
            .map(|vk| key_record(*vk, 0, extended(*vk)))
            .collect()
    };
    flush(&mut batch)
}

pub fn chord(modifiers: &[u16], vk: u16, repeat: usize) -> R<()> {
    press(modifiers, false)?;
    let mut batch = Vec::new();
    for _ in 0..repeat {
        batch.push(key_record(vk, 0, extended(vk)));
        batch.push(key_record(vk, 0, extended(vk) | KEYUP));
    }
    let pressed = flush(&mut batch);
    press(modifiers, true)?;
    pressed
}

/// Holds a key (and its modifiers) down, then releases them in reverse
/// order. A cancel releases them at once.
pub fn hold(ctx: &Ctx, modifiers: &[u16], vk: u16, ms: u64) -> R<()> {
    press(modifiers, false)?;
    if vk != 0 {
        if let Err(error) = flush(&mut vec![key_record(vk, 0, extended(vk))]) {
            press(modifiers, true)?;
            return Err(error);
        }
    }
    let waited = ctx.sleep(ms);
    if vk != 0 {
        flush(&mut vec![key_record(vk, 0, extended(vk) | KEYUP)])?;
    }
    press(modifiers, true)?;
    waited
}

/// Wheel notches.
pub fn wheel(notches: i32, horizontal: bool) -> R<()> {
    flush(&mut vec![mouse_record(
        if horizontal { 0x1000 } else { 0x0800 },
        notches * 120,
    )])
}
