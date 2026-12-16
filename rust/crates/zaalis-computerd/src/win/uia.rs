//! UI Automation: the active window's controls, sensitive targets and
//! password fields, through the COM client (the same data the PowerShell
//! bridge reads through .NET).

use super::sys::is_password_edit;
use super::R;
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::time::Instant;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_BSTR};
use windows::Win32::UI::Accessibility::*;

/// The captured image the frames are converted to.
pub struct View {
    pub x: f64,
    pub y: f64,
    pub scale_x: f64,
    pub scale_y: f64,
    pub width: f64,
    pub height: f64,
}

pub struct Uia {
    automation: IUIAutomation,
}

/// `ControlType.ProgrammaticName` without its prefix.
fn control_name(id: i32) -> &'static str {
    const NAMES: [&str; 41] = [
        "Button",
        "Calendar",
        "CheckBox",
        "ComboBox",
        "Edit",
        "Hyperlink",
        "Image",
        "ListItem",
        "List",
        "Menu",
        "MenuBar",
        "MenuItem",
        "ProgressBar",
        "RadioButton",
        "ScrollBar",
        "Slider",
        "Spinner",
        "StatusBar",
        "Tab",
        "TabItem",
        "Text",
        "ToolBar",
        "ToolTip",
        "Tree",
        "TreeItem",
        "Custom",
        "Group",
        "Thumb",
        "DataGrid",
        "DataItem",
        "Document",
        "SplitButton",
        "Window",
        "Pane",
        "Header",
        "HeaderItem",
        "Table",
        "TitleBar",
        "Separator",
        "SemanticZoom",
        "AppBar",
    ];
    usize::try_from(id - 50000)
        .ok()
        .and_then(|i| NAMES.get(i))
        .copied()
        .unwrap_or("Custom")
}

/// The role of an element. Legacy WinForms and Win32 controls come through as
/// bare panes: their window class still says what they are.
fn role_of(control_type: i32, class: &str) -> String {
    let role = control_name(control_type);
    if role == "Pane" && !class.is_empty() {
        let parts: Vec<String> = class.split('.').map(str::to_lowercase).collect();
        let has = |names: &[&str]| {
            parts
                .iter()
                .any(|p| names.iter().any(|n| p == &n.to_lowercase()))
        };
        if has(&["EDIT"]) || parts.iter().any(|p| p.starts_with("richedit")) {
            return "Edit".into();
        }
        if has(&["BUTTON"]) {
            return "Button".into();
        }
        if has(&["STATIC"]) {
            return "Text".into();
        }
        if has(&["LISTBOX", "SysListView32"]) {
            return "List".into();
        }
        if has(&["COMBOBOX"]) {
            return "ComboBox".into();
        }
        if has(&["SysTreeView32"]) {
            return "Tree".into();
        }
    }
    role.into()
}

const INTERACTIVE: [&str; 19] = [
    "Button",
    "SplitButton",
    "Edit",
    "CheckBox",
    "RadioButton",
    "ComboBox",
    "MenuItem",
    "TabItem",
    "ListItem",
    "TreeItem",
    "DataItem",
    "Hyperlink",
    "Slider",
    "Spinner",
    "HeaderItem",
    "Document",
    "List",
    "Tree",
    "Table",
];

fn cut(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= max {
        text.to_owned()
    } else {
        String::from_utf16_lossy(&units[..max])
    }
}

fn round(v: f64) -> i64 {
    v.round_ties_even() as i64
}

impl Uia {
    pub fn new() -> R<Self> {
        let automation: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }?;
        Ok(Self { automation })
    }

    /// The window's controls, breadth first under a time budget.
    pub fn tree(&self, window: HWND, view: &View, limit: usize) -> R<(Vec<Value>, bool)> {
        unsafe {
            let request = self.automation.CreateCacheRequest()?;
            for property in [
                UIA_NamePropertyId,
                UIA_ControlTypePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_AutomationIdPropertyId,
                UIA_HasKeyboardFocusPropertyId,
                UIA_IsPasswordPropertyId,
                UIA_ClassNamePropertyId,
                UIA_NativeWindowHandlePropertyId,
                UIA_ValueValuePropertyId,
            ] {
                request.AddProperty(property)?;
            }
            request.SetTreeFilter(&self.automation.ControlViewCondition()?)?;
            let walker = self.automation.ControlViewWalker()?;
            let clock = Instant::now();
            let mut elements = Vec::new();
            let mut queue = VecDeque::new();
            queue.push_back((
                self.automation
                    .ElementFromHandleBuildCache(window, &request)?,
                0u32,
            ));
            let mut visited = 0;
            while let Some((element, depth)) = (!(elements.len() >= limit
                || visited >= 5000
                || clock.elapsed().as_millis() >= 2500))
                .then(|| queue.pop_front())
                .flatten()
            {
                visited += 1;
                let r = element.CachedBoundingRectangle().unwrap_or_default();
                let (rw, rh) = ((r.right - r.left) as f64, (r.bottom - r.top) as f64);
                if !element
                    .CachedIsOffscreen()
                    .map(|b| b.as_bool())
                    .unwrap_or(false)
                    && rw >= 2.0
                    && rh >= 2.0
                {
                    let class = element
                        .CachedClassName()
                        .map(|s| s.to_string())
                        .unwrap_or_default();
                    let role = role_of(
                        element.CachedControlType().map(|t| t.0).unwrap_or(0),
                        &class,
                    );
                    let mut name = element
                        .CachedName()
                        .map(|s| s.to_string())
                        .unwrap_or_default();
                    let interactive = INTERACTIVE.contains(&role.as_str());
                    let left = ((r.left as f64 - view.x) / view.scale_x).max(0.0);
                    let top = ((r.top as f64 - view.y) / view.scale_y).max(0.0);
                    let right = view.width.min((r.right as f64 - view.x) / view.scale_x);
                    let bottom = view.height.min((r.bottom as f64 - view.y) / view.scale_y);
                    if (!name.is_empty() || interactive)
                        && right - left >= 1.0
                        && bottom - top >= 1.0
                        && depth > 0
                    {
                        name = cut(&name, 240);
                        let mut entry = Map::new();
                        entry.insert("role".into(), json!(role));
                        entry.insert("label".into(), json!(name));
                        entry.insert(
                            "frame".into(),
                            json!([
                                round(left),
                                round(top),
                                round(right - left),
                                round(bottom - top)
                            ]),
                        );
                        entry.insert(
                            "center".into(),
                            json!([round((left + right) / 2.0), round((top + bottom) / 2.0)]),
                        );
                        let id = element
                            .CachedAutomationId()
                            .map(|s| s.to_string())
                            .unwrap_or_default();
                        if !id.is_empty() && !id.bytes().all(|b| b.is_ascii_digit()) {
                            entry.insert("id".into(), json!(id));
                        }
                        if !element
                            .CachedIsEnabled()
                            .map(|b| b.as_bool())
                            .unwrap_or(true)
                        {
                            entry.insert("enabled".into(), json!(false));
                        }
                        if element
                            .CachedHasKeyboardFocus()
                            .map(|b| b.as_bool())
                            .unwrap_or(false)
                        {
                            entry.insert("focused".into(), json!(true));
                        }
                        let password = element
                            .CachedIsPassword()
                            .map(|b| b.as_bool())
                            .unwrap_or(false)
                            || (role == "Edit"
                                && is_password_edit(
                                    element.CachedNativeWindowHandle().unwrap_or_default(),
                                ));
                        if password {
                            entry.insert("password".into(), json!(true));
                        } else if let Some(value) =
                            cached_string(&element, UIA_ValueValuePropertyId)
                        {
                            if !value.is_empty() && value != name {
                                entry.insert("value".into(), json!(cut(&value, 300)));
                            }
                        }
                        elements.push(Value::Object(entry));
                    }
                }
                if depth < 40 {
                    let mut child = walker
                        .GetFirstChildElementBuildCache(&element, &request)
                        .ok();
                    while let Some(current) = child {
                        child = walker
                            .GetNextSiblingElementBuildCache(&current, &request)
                            .ok();
                        queue.push_back((current, depth + 1));
                    }
                }
            }
            Ok((elements, !queue.is_empty()))
        }
    }

    /// The name of the control an action would trigger, when it is a button,
    /// menu entry or link whose label matches the pattern.
    fn sensitive(
        &self,
        element: Option<IUIAutomationElement>,
        pattern: &regex::Regex,
    ) -> Option<String> {
        unsafe {
            let walker = self.automation.ControlViewWalker().ok()?;
            let mut element = element;
            for _ in 0..4 {
                let current = element?;
                let class = current
                    .CurrentClassName()
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let role = role_of(
                    current.CurrentControlType().map(|t| t.0).unwrap_or(0),
                    &class,
                );
                let name = current
                    .CurrentName()
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                if ["Button", "SplitButton", "MenuItem", "Hyperlink"].contains(&role.as_str())
                    && !name.is_empty()
                    && pattern.is_match(&name)
                {
                    return Some(name);
                }
                element = walker.GetParentElement(&current).ok();
            }
            None
        }
    }

    pub fn sensitive_at(&self, x: i32, y: i32, pattern: &regex::Regex) -> Option<String> {
        let element = unsafe { self.automation.ElementFromPoint(POINT { x, y }) }.ok();
        self.sensitive(element, pattern)
    }

    pub fn sensitive_focus(&self, pattern: &regex::Regex) -> Option<String> {
        let element = unsafe { self.automation.GetFocusedElement() }.ok();
        self.sensitive(element, pattern)
    }

    pub fn focused_is_password(&self) -> bool {
        unsafe {
            self.automation
                .GetFocusedElement()
                .and_then(|e| e.CurrentIsPassword())
                .map(|b| b.as_bool())
                .unwrap_or(false)
        }
    }
}

/// A cached string property (the Value pattern's text), when there is one.
fn cached_string(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> Option<String> {
    unsafe {
        let mut variant: VARIANT = element.GetCachedPropertyValue(property).ok()?;
        let inner = &variant.Anonymous.Anonymous;
        let text = (inner.vt == VT_BSTR).then(|| inner.Anonymous.bstrVal.to_string());
        let _ = VariantClear(&mut variant);
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roles_read_like_dotnet_and_legacy_classes_say_what_they_are() {
        assert_eq!(role_of(50000, ""), "Button");
        assert_eq!(role_of(50040, ""), "AppBar");
        assert_eq!(
            role_of(50033, "WindowsForms10.EDIT.app.0.141b42a_r6_ad1"),
            "Edit"
        );
        assert_eq!(role_of(50033, "WindowsForms10.BUTTON.app.0.1"), "Button");
        assert_eq!(role_of(50033, "RichEdit20W"), "Edit");
        assert_eq!(role_of(50033, "SysListView32"), "List");
        assert_eq!(role_of(50033, "WindowsForms10.Window.8.app"), "Pane");
        assert_eq!(cut("abcdef", 3), "abc");
    }
}
