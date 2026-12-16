//! Key names, modifiers and mouse flags, as the PowerShell bridge reads them.

use windows::Win32::UI::Input::KeyboardAndMouse::VkKeyScanW;

pub const LEFT_DOWN: u32 = 0x02;
pub const LEFT_UP: u32 = 0x04;
pub const RIGHT_DOWN: u32 = 0x08;
pub const RIGHT_UP: u32 = 0x10;
pub const MIDDLE_DOWN: u32 = 0x20;
pub const MIDDLE_UP: u32 = 0x40;

pub fn mouse_flags(button: &str) -> (u32, u32) {
    match button {
        "right" => (RIGHT_DOWN, RIGHT_UP),
        "middle" => (MIDDLE_DOWN, MIDDLE_UP),
        _ => (LEFT_DOWN, LEFT_UP),
    }
}

pub fn modifier_keys(names: &[String]) -> Vec<u16> {
    let mut keys = Vec::new();
    for name in names {
        let vk = match name.to_lowercase().as_str() {
            "ctrl" | "control" => 0x11,
            "alt" | "option" | "opt" => 0x12,
            "shift" => 0x10,
            "win" | "windows" | "cmd" | "command" | "meta" | "super" => 0x5B,
            _ => 0,
        };
        if vk != 0 && !keys.contains(&vk) {
            keys.push(vk);
        }
    }
    keys
}

fn named(k: &str) -> Option<u16> {
    Some(match k {
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "escape" | "esc" => 0x1B,
        "backspace" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "up" => 0x26,
        "down" => 0x28,
        "left" => 0x25,
        "right" => 0x27,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" => 0x21,
        "pagedown" | "pgdn" => 0x22,
        "space" => 0x20,
        "printscreen" | "prtsc" => 0x2C,
        "pause" => 0x13,
        "capslock" => 0x14,
        "numlock" => 0x90,
        "scrolllock" => 0x91,
        "menu" | "apps" => 0x5D,
        "win" | "windows" => 0x5B,
        "ctrl" | "control" => 0x11,
        "alt" => 0x12,
        "shift" => 0x10,
        "volumeup" => 0xAF,
        "volumedown" => 0xAE,
        "volumemute" => 0xAD,
        "medianext" => 0xB0,
        "mediaprev" => 0xB1,
        "mediastop" => 0xB2,
        "mediaplaypause" => 0xB3,
        "browserback" => 0xA6,
        "browserforward" => 0xA7,
        "browserrefresh" => 0xA8,
        "browserhome" => 0xAC,
        "multiply" => 0x6A,
        "add" => 0x6B,
        "subtract" => 0x6D,
        "decimal" => 0x6E,
        "divide" => 0x6F,
        _ => return None,
    })
}

/// Virtual-key code of a key name or character; adds the Shift/Ctrl/Alt a
/// character needs on this layout to `mods`. -1: unknown name, -2: a
/// character this keyboard layout cannot produce.
pub fn key_code(k: &str, mods: &mut Vec<u16>) -> i32 {
    if let Some(vk) = named(k) {
        return vk as i32;
    }
    if let Some(n) = k.strip_prefix('f').and_then(|n| n.parse::<i32>().ok()) {
        if (1..=24).contains(&n)
            && !k[1..].starts_with('0')
            && k[1..].bytes().all(|b| b.is_ascii_digit())
        {
            return 0x6F + n;
        }
    }
    if let Some(n) = k.strip_prefix("numpad").and_then(|n| n.parse::<i32>().ok()) {
        if (0..=9).contains(&n) && k.len() == 7 && k.as_bytes()[6].is_ascii_digit() {
            return 0x60 + n;
        }
    }
    let units: Vec<u16> = k.encode_utf16().collect();
    if units.len() == 1 {
        let scan = unsafe { VkKeyScanW(units[0]) } as i32;
        if scan == -1 {
            return -2;
        }
        let state = (scan >> 8) & 0xFF;
        for (bit, vk) in [(1, 0x10u16), (2, 0x11), (4, 0x12)] {
            if state & bit != 0 && !mods.contains(&vk) {
                mods.push(vk);
            }
        }
        return scan & 0xFF;
    }
    -1
}

/// Whether a key press would put text into the focused field: a character
/// without Ctrl/Alt/Win, or a paste (Ctrl+V, Shift+Insert).
pub fn key_writes(k: &str, user_mods: &[u16]) -> bool {
    let chord = user_mods.iter().any(|m| [0x11, 0x12, 0x5B].contains(m));
    if k.encode_utf16().count() == 1 && !chord {
        return true;
    }
    if k == "v" && user_mods.contains(&0x11) {
        return true;
    }
    (k == "insert" || k == "ins") && user_mods.contains(&0x10)
}

/// Navigation keys live on the extended part of the keyboard: without the
/// flag, some applications read the arrows as the numeric keypad.
pub fn extended(vk: u16) -> u32 {
    if (0x21..=0x28).contains(&vk) || [0x2C, 0x2D, 0x2E, 0x5B, 0x5D].contains(&vk) {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_function_keys_and_modifiers_map_like_the_powershell_bridge() {
        let mut mods = Vec::new();
        assert_eq!(key_code("enter", &mut mods), 0x0D);
        assert_eq!(key_code("f5", &mut mods), 0x74);
        assert_eq!(key_code("f24", &mut mods), 0x87);
        assert_eq!(key_code("f25", &mut mods), -1);
        assert_eq!(key_code("f+5", &mut mods), -1);
        assert_eq!(key_code("f05", &mut mods), -1);
        assert_eq!(key_code("numpad7", &mut mods), 0x67);
        assert_eq!(key_code("pasunetouche", &mut mods), -1);
        assert!(mods.is_empty());
        assert_eq!(
            modifier_keys(&["Ctrl".into(), "shift".into(), "ctrl".into(), "cmd".into()]),
            vec![0x11, 0x10, 0x5B]
        );
        assert!(key_writes("a", &[0x10]));
        assert!(!key_writes("a", &[0x11]));
        assert!(key_writes("v", &[0x11]));
        assert!(key_writes("insert", &[0x10]));
        assert!(!key_writes("enter", &[]));
        assert_eq!(extended(0x25), 1);
        assert_eq!(extended(0x41), 0);
        assert_eq!(mouse_flags("right"), (0x08, 0x10));
    }
}
