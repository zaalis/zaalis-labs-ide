//! The Windows engine: the action loop, then one module per kind of work.
//! Every action mirrors the PowerShell bridge of `windows-computer.js`: same
//! fields, same errors, same timings between gestures.

mod input;
mod keys;
mod ocr;
mod sys;
mod uia;

use base64::Engine as _;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::{png, resample};

/// Why an action ended early: a message (becomes `{ok:false,error}`) or a
/// complete answer (a refusal that names its target, for example).
pub enum Fail {
    Msg(String),
    Answer(Value),
}

impl From<String> for Fail {
    fn from(message: String) -> Self {
        Fail::Msg(message)
    }
}

impl From<&str> for Fail {
    fn from(message: &str) -> Self {
        Fail::Msg(message.to_owned())
    }
}

impl From<windows::core::Error> for Fail {
    fn from(error: windows::core::Error) -> Self {
        Fail::Msg(error.message().to_string())
    }
}

pub type R<T> = Result<T, Fail>;

fn answer(result: R<Value>) -> Value {
    match result {
        Ok(value) => value,
        Err(Fail::Msg(message)) => json!({"ok": false, "error": message}),
        Err(Fail::Answer(value)) => value,
    }
}

/// One request in progress: its cancel flag.
pub struct Ctx {
    cancel: Arc<AtomicBool>,
}

impl Ctx {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    /// Sleeps in small slices, ending at once on a cancel.
    pub fn sleep(&self, ms: u64) -> R<()> {
        let end = Instant::now() + Duration::from_millis(ms);
        loop {
            if self.cancelled() {
                return Err("stopped".into());
            }
            let now = Instant::now();
            if now >= end {
                return Ok(());
            }
            std::thread::sleep((end - now).min(Duration::from_millis(10)));
        }
    }
}

// --- Reading the request, the way PowerShell reads it ---------------------

/// `[int]$a.key`: a number rounded half to even, absent or invalid -> 0.
pub fn int(a: &Value, key: &str) -> i32 {
    num(a, key).map(|n| n.round_ties_even() as i32).unwrap_or(0)
}

pub fn num(a: &Value, key: &str) -> Option<f64> {
    match a.get(key)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    }
}

pub fn text(a: &Value, key: &str) -> String {
    match a.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// PowerShell truthiness of a field: absent, null, false, 0 and "" are false.
fn truthy(a: &Value, key: &str) -> bool {
    match a.get(key) {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|v| v != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `$a.key -ne $false`: only an explicit false turns it off.
fn not_false(a: &Value, key: &str) -> bool {
    !matches!(a.get(key), Some(Value::Bool(false)))
}

fn present(a: &Value, key: &str) -> bool {
    !matches!(a.get(key), None | Some(Value::Null))
}

fn list(a: &Value, key: &str) -> Vec<String> {
    match a.get(key) {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|v| !v.is_null())
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string())
            })
            .collect(),
        Some(Value::String(s)) => vec![s.clone()],
        _ => Vec::new(),
    }
}

// --- The loop -------------------------------------------------------------

pub fn run() {
    sys::dpi_aware();
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let running: Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>> = Arc::new(Mutex::new(HashMap::new()));
    let mut workers: Vec<std::thread::JoinHandle<()>> = Vec::new();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(id) = message.get("cancel").and_then(Value::as_u64) {
            if let Some(flag) = running
                .lock()
                .map(|map| map.get(&id).cloned())
                .ok()
                .flatten()
            {
                flag.store(true, Ordering::Relaxed);
            }
            continue;
        }
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            continue;
        };
        let action = message.get("action").cloned().unwrap_or(Value::Null);
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = running.lock() {
            map.insert(id, cancel.clone());
        }
        let (out, running) = (out.clone(), running.clone());
        workers.retain(|worker| !worker.is_finished());
        workers.push(std::thread::spawn(move || {
            sys::com_init();
            let ctx = Ctx { cancel };
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| perform(&ctx, &action)))
                    .unwrap_or_else(|_| json!({"ok": false, "error": "computerd-panic"}));
            if let Ok(mut map) = running.lock() {
                map.remove(&id);
            }
            let line = json!({"id": id, "result": result}).to_string();
            if let Ok(mut out) = out.lock() {
                let _ = writeln!(out, "{line}");
                let _ = out.flush();
            }
        }));
    }
    // Input closed: the requests already started still answer.
    for worker in workers {
        let _ = worker.join();
    }
}

/// One action, then (`after`) the calm screen it left.
fn perform(ctx: &Ctx, a: &Value) -> Value {
    let mut result = if text(a, "action") == "batch" {
        answer(batch(ctx, a))
    } else {
        answer(dispatch(ctx, a))
    };
    if let Some(spec) = a.get("after").filter(|spec| spec.is_object()) {
        if result.get("ok") == Some(&Value::Bool(true)) && !ctx.cancelled() {
            let looked = (|| -> R<Value> {
                let (ms, stable) = settle(ctx, int(spec, "max_ms"))?;
                let mut look = look(spec)?;
                look["settled_ms"] = json!(ms);
                look["stable"] = json!(stable);
                Ok(look)
            })();
            match looked {
                Ok(look) => result["after"] = look,
                Err(Fail::Msg(message)) => result["afterError"] = json!(message),
                Err(Fail::Answer(value)) => result["afterError"] = json!(value.to_string()),
            }
        }
    }
    result
}

const GESTURES: [&str; 10] = [
    "click",
    "double_click",
    "triple_click",
    "drag",
    "scroll",
    "type",
    "key",
    "hold_key",
    "mouse_down",
    "mouse_up",
];

fn dispatch(ctx: &Ctx, a: &Value) -> R<Value> {
    let action = text(a, "action");
    if ctx.cancelled() {
        return Err("stopped".into());
    }
    match action.as_str() {
        "status" | "request_permissions" => {
            return Ok(json!({"ok": true, "accessibility": true, "screenRecording": true}))
        }
        "release_inputs" => return release_inputs(a),
        "cursor_position" => {
            let (x, y) = input::cursor()?;
            return Ok(json!({"ok": true, "x": x, "y": y}));
        }
        "observe" | "inspect" => return look(a),
        "wait" => {
            let ms = if truthy(a, "seconds") {
                (num(a, "seconds").unwrap_or(1.0) * 1000.0).round_ties_even() as i64
            } else {
                1000
            };
            ctx.sleep(ms.clamp(50, 10_000) as u64)?;
            return Ok(json!({"ok": true}));
        }
        _ => {}
    }
    // Windows drops the input a normal program sends to a window run as
    // administrator: say so instead of acting blind.
    if GESTURES.contains(&action.as_str()) && sys::foreground_above_us() {
        return Err(Fail::Answer(
            json!({"ok": false, "error": "input-blocked-elevated", "window": sys::title_of(sys::foreground())}),
        ));
    }
    match action.as_str() {
        "move" => {
            input::move_to(int(a, "x"), int(a, "y"))?;
            Ok(json!({"ok": true}))
        }
        "click" | "double_click" | "triple_click" => {
            guard_point(a, int(a, "x"), int(a, "y"))?;
            let (down, up) = keys::mouse_flags(&text(a, "button"));
            let mods = keys::modifier_keys(&list(a, "modifiers"));
            input::move_to(int(a, "x"), int(a, "y"))?;
            ctx.sleep(40)?;
            input::press(&mods, false)?;
            let count = match action.as_str() {
                "double_click" => 2,
                "triple_click" => 3,
                _ => 1,
            };
            let clicked = (|| -> R<()> {
                for i in 0..count {
                    if i > 0 {
                        std::thread::sleep(Duration::from_millis(70));
                    }
                    input::mouse(down)?;
                    input::mouse(up)?;
                }
                Ok(())
            })();
            input::press(&mods, true)?;
            clicked?;
            Ok(json!({"ok": true}))
        }
        "drag" => {
            let steps = 16;
            let pause = if truthy(a, "duration") {
                ((num(a, "duration").unwrap_or(0.0) * 1000.0 / steps as f64).round_ties_even()
                    as i64)
                    .max(5)
            } else {
                25
            } as u64;
            let (x, y) = (num(a, "x").unwrap_or(0.0), num(a, "y").unwrap_or(0.0));
            let (tx, ty) = (num(a, "to_x").unwrap_or(0.0), num(a, "to_y").unwrap_or(0.0));
            input::move_to(x.round_ties_even() as i32, y.round_ties_even() as i32)?;
            ctx.sleep(60)?;
            input::mouse(keys::LEFT_DOWN)?;
            let moved = (|| -> R<()> {
                for i in 1..=steps {
                    ctx.sleep(pause)?;
                    let f = i as f64 / steps as f64;
                    input::move_to(
                        (x + (tx - x) * f).round_ties_even() as i32,
                        (y + (ty - y) * f).round_ties_even() as i32,
                    )?;
                }
                ctx.sleep(60)
            })();
            // The button always comes back up, even after a stop.
            input::mouse(keys::LEFT_UP)?;
            moved?;
            Ok(json!({"ok": true}))
        }
        "scroll" => {
            if present(a, "x") && present(a, "y") {
                input::move_to(int(a, "x"), int(a, "y"))?;
                ctx.sleep(40)?;
            }
            // dy > 0 goes down the page: the wheel's sign is the opposite.
            if int(a, "dy") != 0 {
                input::wheel(-int(a, "dy"), false)?;
            }
            if int(a, "dx") != 0 {
                input::wheel(int(a, "dx"), true)?;
            }
            Ok(json!({"ok": true}))
        }
        "type" => {
            // Never type into a password field, whatever the text.
            if focus_is_password() {
                return Err("password-field".into());
            }
            let typed = input::type_text(ctx, &text(a, "text"))?;
            Ok(json!({"ok": true, "typed": typed}))
        }
        "key" | "hold_key" => key(ctx, a, &action),
        "mouse_down" | "mouse_up" => {
            if present(a, "x") && present(a, "y") {
                if action == "mouse_up" {
                    guard_point(a, int(a, "x"), int(a, "y"))?;
                }
                input::move_to(int(a, "x"), int(a, "y"))?;
                ctx.sleep(40)?;
            }
            let (down, up) = keys::mouse_flags(&text(a, "button"));
            input::mouse(if action == "mouse_down" { down } else { up })?;
            Ok(json!({"ok": true}))
        }
        _ => Err(format!("unsupported-action: {action}").into()),
    }
}

fn key(ctx: &Ctx, a: &Value, action: &str) -> R<Value> {
    let k = text(a, "key").to_lowercase();
    let user_mods = keys::modifier_keys(&list(a, "modifiers"));
    let mut mods = user_mods.clone();
    let vk = keys::key_code(&k, &mut mods);
    if vk == -1 {
        return Err(format!("unknown-key: {k}").into());
    }
    // Typing a character or pasting into a password field is typing a password.
    if keys::key_writes(&k, &user_mods) && focus_is_password() {
        return Err("password-field".into());
    }
    if vk == -2 {
        // Not on this keyboard layout: the character itself is sent instead.
        if !mods.is_empty() || action == "hold_key" {
            return Err(format!("unknown-key: {k}").into());
        }
        input::type_text(ctx, &k)?;
        return Ok(json!({"ok": true}));
    }
    if action == "hold_key" {
        let ms = if truthy(a, "seconds") {
            (num(a, "seconds").unwrap_or(1.0) * 1000.0).round_ties_even() as i64
        } else {
            1000
        }
        .clamp(50, 10_000);
        // Holding a modifier alone: it is the key, not an extra.
        let held = vk as u16;
        mods.retain(|m| *m != held);
        input::hold(ctx, &mods, held, ms as u64)?;
        return Ok(json!({"ok": true, "held_ms": ms}));
    }
    if vk == 0x0D || vk == 0x20 {
        guard_focus(a)?;
    }
    let repeat = if truthy(a, "repeat") {
        int(a, "repeat").clamp(1, 30)
    } else {
        1
    };
    input::chord(&mods, vk as u16, repeat as usize)?;
    Ok(json!({"ok": true}))
}

fn release_inputs(a: &Value) -> R<Value> {
    // After a stop: lift what the cut gesture may have left down, and only that.
    let mut released = Vec::new();
    for k in list(a, "keys") {
        if k.is_empty() {
            continue;
        }
        let mut mods = Vec::new();
        let mut vk = keys::key_code(&k.to_lowercase(), &mut mods);
        if vk <= 0 {
            let alone = keys::modifier_keys(std::slice::from_ref(&k));
            if let Some(first) = alone.first() {
                vk = *first as i32;
            }
        }
        if vk > 0 && input::release_key(vk as u16)? {
            released.push(json!(k));
        }
    }
    for b in list(a, "buttons") {
        let (vk, up) = match b.as_str() {
            "right" => (0x02, keys::RIGHT_UP),
            "middle" => (0x04, keys::MIDDLE_UP),
            _ => (0x01, keys::LEFT_UP),
        };
        if !b.is_empty() && input::release_button(vk, up)? {
            released.push(json!(format!("mouse_{b}")));
        }
    }
    Ok(json!({"ok": true, "released": released}))
}

fn focus_is_password() -> bool {
    sys::focus_is_password_edit()
        || uia::Uia::new()
            .map(|u| u.focused_is_password())
            .unwrap_or(false)
}

fn guard_pattern(a: &Value) -> Option<regex::Regex> {
    let pattern = text(a, "guard");
    if pattern.is_empty() {
        return None;
    }
    // PowerShell's -match ignores case.
    regex::Regex::new(&format!("(?i){pattern}")).ok()
}

fn guard_point(a: &Value, x: i32, y: i32) -> R<()> {
    let Some(pattern) = guard_pattern(a) else {
        return Ok(());
    };
    if let Some(name) = uia::Uia::new()
        .ok()
        .and_then(|u| u.sensitive_at(x, y, &pattern))
    {
        return Err(Fail::Answer(
            json!({"ok": false, "error": "sensitive-target", "target": name}),
        ));
    }
    Ok(())
}

fn guard_focus(a: &Value) -> R<()> {
    let Some(pattern) = guard_pattern(a) else {
        return Ok(());
    };
    if let Some(name) = uia::Uia::new()
        .ok()
        .and_then(|u| u.sensitive_focus(&pattern))
    {
        return Err(Fail::Answer(
            json!({"ok": false, "error": "sensitive-target", "target": name}),
        ));
    }
    Ok(())
}

// --- Looking --------------------------------------------------------------

/// Samples the active window every ~90 ms until three samples in a row match
/// (about 200 ms of calm), or max_ms passes.
fn settle(ctx: &Ctx, max_ms: i32) -> R<(u64, bool)> {
    let max_ms = if max_ms <= 0 { 1500 } else { max_ms.min(5000) } as u128;
    let watch = Instant::now();
    ctx.sleep(60)?;
    let mut previous: Option<String> = None;
    let mut calm = 0;
    loop {
        let shot = sys::capture(sys::clamp(sys::window_bounds()))?;
        let signature = resample::signature(&shot.pixels, shot.width, shot.height);
        if previous
            .as_deref()
            .is_some_and(|p| resample::signature_distance(p, &signature) <= 1)
        {
            calm += 1;
        } else {
            calm = 0;
        }
        previous = Some(signature);
        let elapsed = watch.elapsed().as_millis();
        if calm >= 2 {
            return Ok((elapsed as u64, true));
        }
        if elapsed >= max_ms {
            return Ok((elapsed as u64, false));
        }
        ctx.sleep(90)?;
    }
}

/// observe or inspect, as an action or as the state after a gesture.
fn look(q: &Value) -> R<Value> {
    let action = text(q, "action");
    let target = if action == "observe" {
        "display".to_owned()
    } else if truthy(q, "target") {
        text(q, "target")
    } else {
        "active_window".to_owned()
    };
    let displays = sys::displays();
    let handle = sys::foreground();
    let bounds = match target.as_str() {
        "region" => sys::Bounds {
            x: int(q, "x"),
            y: int(q, "y"),
            width: int(q, "width"),
            height: int(q, "height"),
        },
        "display" => {
            let index = present(q, "display_index").then(|| int(q, "display_index"));
            match index {
                Some(i) if i >= 0 && (i as usize) < displays.len() => displays[i as usize].bounds,
                _ => sys::virtual_bounds(),
            }
        }
        _ => sys::window_bounds(),
    };
    let max_dim = if truthy(q, "max_dimension") {
        int(q, "max_dimension")
    } else {
        1600
    };
    let area = sys::clamp(bounds);
    let full = sys::capture(area)?;
    let (mut width, mut height, mut pixels) = (full.width, full.height, full.pixels);
    let longest = width.max(height);
    if max_dim > 0 && longest > max_dim as usize {
        let ratio = max_dim as f64 / longest as f64;
        let (w, h) = (
            ((width as f64 * ratio).round() as usize).max(1),
            ((height as f64 * ratio).round() as usize).max(1),
        );
        pixels = resample::downscale(&pixels, width, height, w, h);
        width = w;
        height = h;
    }
    let signature = resample::signature(&pixels, width, height);
    let title = sys::title_of(handle);
    let capture = json!({"x": area.x, "y": area.y, "width": area.width, "height": area.height});
    let mut out = Map::new();
    out.insert("ok".into(), json!(true));
    out.insert("mime".into(), json!("image/png"));
    out.insert("target".into(), json!(target));
    out.insert("capture".into(), capture);
    out.insert("image_width".into(), json!(width));
    out.insert("image_height".into(), json!(height));
    out.insert("application".into(), json!(title));
    out.insert(
        "displays".into(),
        Value::Array(displays.iter().map(sys::Display::to_json).collect()),
    );
    out.insert("signature".into(), json!(signature));
    out.insert(
        "foreground".into(),
        json!({"hwnd": (handle.0 as i64).to_string(), "pid": sys::pid_of(handle), "title": title}),
    );
    if not_false(q, "include_image") {
        out.insert(
            "image".into(),
            json!(
                base64::engine::general_purpose::STANDARD.encode(png::encode_bgra(
                    &pixels,
                    width as u32,
                    height as u32
                ))
            ),
        );
    }
    if action == "inspect" {
        out.insert("ocr".into(), json!([]));
        out.insert("ui".into(), json!({"application": title, "focusedWindow": title, "elements": [], "truncated": false}));
        if not_false(q, "include_ocr") {
            match ocr::read(&pixels, width as u32, height as u32, 100) {
                Ok(lines) => {
                    out.insert("ocr".into(), Value::Array(lines));
                }
                Err(Fail::Msg(m)) => {
                    out.insert("ocrError".into(), json!(m));
                }
                Err(Fail::Answer(v)) => {
                    out.insert("ocrError".into(), json!(v.to_string()));
                }
            }
        }
        if not_false(q, "include_ui") && !handle.is_invalid() {
            let limit = if truthy(q, "max_elements") {
                int(q, "max_elements")
            } else {
                220
            };
            let view = uia::View {
                x: area.x as f64,
                y: area.y as f64,
                scale_x: area.width as f64 / width as f64,
                scale_y: area.height as f64 / height as f64,
                width: width as f64,
                height: height as f64,
            };
            match uia::Uia::new().and_then(|u| u.tree(handle, &view, limit.max(0) as usize)) {
                Ok((elements, truncated)) => {
                    out.insert("ui".into(), json!({"application": title, "focusedWindow": title, "elements": elements, "truncated": truncated}));
                }
                Err(Fail::Msg(m)) => {
                    out.insert("uiError".into(), json!(m));
                }
                Err(Fail::Answer(v)) => {
                    out.insert("uiError".into(), json!(v.to_string()));
                }
            }
        }
        out.insert("open_windows".into(), Value::Array(sys::open_windows()));
    }
    Ok(Value::Object(out))
}

// --- Batch ----------------------------------------------------------------

/// Several gestures in one request. The active window is checked before each
/// gesture: if it changed to an unrelated application while nothing in the
/// batch explains it, the batch stops instead of typing into the wrong
/// window. Dialogs, menus and other windows of the same application pass.
fn batch(ctx: &Ctx, a: &Value) -> R<Value> {
    let steps: Vec<Value> = a
        .get("actions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut outcomes = Vec::new();
    let mut notes = Vec::new();
    let mut ok_all = true;
    let mut expected = sys::foreground();
    let mut expected_pid = sys::pid_of(expected);
    let mut may_change = false;
    if truthy(a, "expect_window")
        && !steps.is_empty()
        && text(&steps[0], "action") != "activate_app"
    {
        let want = sys::hwnd_from(&text(a, "expect_window"));
        if !sys::related(want, sys::pid_of(want), expected) {
            return Ok(
                json!({"ok": false, "steps": [{"ok": false, "error": "foreground-changed", "from": sys::title_of(want), "to": sys::title_of(expected)}]}),
            );
        }
    }
    for step in &steps {
        let name = text(step, "action");
        if ![
            "wait",
            "cursor_position",
            "clipboard_read",
            "clipboard_write",
            "activate_app",
        ]
        .contains(&name.as_str())
        {
            let now = sys::foreground();
            if !sys::related(expected, expected_pid, now) {
                if may_change {
                    notes.push(json!(format!(
                        "fenetre active : {} -> {}",
                        sys::title_of(expected),
                        sys::title_of(now)
                    )));
                    expected = now;
                    expected_pid = sys::pid_of(now);
                } else {
                    outcomes.push(json!({"ok": false, "error": "foreground-changed", "from": sys::title_of(expected), "to": sys::title_of(now)}));
                    ok_all = false;
                    break;
                }
            } else if !now.is_invalid() {
                expected = now;
            }
            may_change = false;
        }
        let result = answer(dispatch(ctx, step));
        let ok = result.get("ok") == Some(&Value::Bool(true));
        outcomes.push(result);
        if !ok {
            ok_all = false;
            break;
        }
        let mods = list(step, "modifiers");
        let k = text(step, "key").to_lowercase();
        if ["click", "double_click", "triple_click", "mouse_up"].contains(&name.as_str())
            || (name == "key"
                && (["enter", "return", "escape", "esc", "win", "windows"].contains(&k.as_str())
                    || mods.iter().any(|m| m == "win" || m == "alt" || m == "ctrl")))
        {
            may_change = true;
        }
        // Lets the application react before the next gesture.
        if ctx.sleep(60).is_err() {
            break;
        }
    }
    if ctx.cancelled() {
        return Err("stopped".into());
    }
    Ok(json!({"ok": ok_all, "steps": outcomes, "notes": notes}))
}
