'use strict';

// PowerShell: the resident helper that looks at the screen, clicks and types.
// The action bridge, run by Windows PowerShell 5.1 for each action.
// Windows PowerShell 5.1 syntax only: one `??` or `?.` breaks every action.
const BRIDGE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public struct ZaalisRect { public int Left; public int Top; public int Right; public int Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct ZaalisMouseInput { public int Dx; public int Dy; public uint Data; public uint Flags; public uint Time; public IntPtr Extra; }
[StructLayout(LayoutKind.Sequential)] public struct ZaalisKeyInput { public ushort Vk; public ushort Scan; public uint Flags; public uint Time; public IntPtr Extra; }
[StructLayout(LayoutKind.Explicit)] public struct ZaalisInputData { [FieldOffset(0)] public ZaalisMouseInput Mouse; [FieldOffset(0)] public ZaalisKeyInput Key; }
[StructLayout(LayoutKind.Sequential)] public struct ZaalisInputRecord { public uint Type; public ZaalisInputData Data; }
public static class ZaalisInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out ZaalisRect r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out ZaalisRect r, int size);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int command);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern short VkKeyScanW(char ch);
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, ZaalisInputRecord[] inputs, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint RealGetWindowClass(IntPtr h, StringBuilder name, uint size);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowStyle(IntPtr h, int index);
  [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo { public int Size; public uint Flags; public IntPtr Active; public IntPtr Focus; public IntPtr Capture; public IntPtr MenuOwner; public IntPtr MoveSize; public IntPtr Caret; public ZaalisRect CaretRect; }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  // A classic Win32 edit box that masks what is typed (ES_PASSWORD): UI
  // Automation does not always report those as password fields.
  public static bool IsPasswordEdit(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    StringBuilder name = new StringBuilder(256);
    RealGetWindowClass(h, name, 256);
    return name.ToString().IndexOf("edit", StringComparison.OrdinalIgnoreCase) >= 0 && (GetWindowStyle(h, -16) & 0x20) != 0;
  }
  public static bool FocusIsPasswordEdit() {
    uint pid;
    GuiThreadInfo info = new GuiThreadInfo();
    info.Size = Marshal.SizeOf(typeof(GuiThreadInfo));
    if (!GetGUIThreadInfo(GetWindowThreadProcessId(GetForegroundWindow(), out pid), ref info)) return false;
    return IsPasswordEdit(info.Focus);
  }

  static ZaalisInputRecord KeyRecord(ushort vk, ushort scan, uint flags) {
    ZaalisInputRecord record = new ZaalisInputRecord();
    record.Type = 1;
    record.Data.Key.Vk = vk; record.Data.Key.Scan = scan; record.Data.Key.Flags = flags;
    return record;
  }
  // Windows takes nothing while the session is locked or a UAC question is
  // up: said as such instead of reporting a gesture that never happened.
  static void Flush(List<ZaalisInputRecord> batch) {
    if (batch.Count == 0) return;
    uint sent = SendInput((uint)batch.Count, batch.ToArray(), Marshal.SizeOf(typeof(ZaalisInputRecord)));
    batch.Clear();
    if (sent == 0) throw new InvalidOperationException("desktop-locked");
  }
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  // Lifts every mouse button and key still down, after a gesture was cut.
  public static int ReleaseAll() {
    int lifted = 0;
    uint[] up = new uint[] { 0x04, 0x10, 0, 0x40 };
    for (int b = 0; b < 4; b++) {
      if (up[b] != 0 && (GetAsyncKeyState(b == 3 ? 4 : b + 1) & 0x8000) != 0) { mouse_event(up[b], 0, 0, 0, UIntPtr.Zero); lifted++; }
    }
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    for (int vk = 0x08; vk < 0xFF; vk++) {
      if ((GetAsyncKeyState(vk) & 0x8000) != 0) batch.Add(KeyRecord((ushort)vk, 0, Extended((ushort)vk) | 2));
    }
    lifted += batch.Count;
    Flush(batch);
    return lifted;
  }
  [StructLayout(LayoutKind.Sequential)] struct ScreenPoint { public int X; public int Y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(ScreenPoint point);
  public static uint ProcessAt(int x, int y) {
    ScreenPoint point = new ScreenPoint(); point.X = x; point.Y = y;
    uint pid = 0;
    GetWindowThreadProcessId(WindowFromPoint(point), out pid);
    return pid;
  }
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int what, out int value, int size, out int needed);
  // 1: runs as administrator, 0: does not, -1: Windows would not say.
  static int Elevated(uint pid) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return -1;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 8, out token)) return -1;
      try { int value, needed; return GetTokenInformation(token, 20, out value, 4, out needed) ? (value != 0 ? 1 : 0) : -1; }
      finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
  // Windows silently drops what a normal program sends to the window of an
  // administrator one. Only a certain answer counts.
  public static bool Unreachable(uint pid) {
    return pid != 0 && Elevated(pid) == 1 && Elevated((uint)System.Diagnostics.Process.GetCurrentProcess().Id) == 0;
  }
  public static bool ForegroundUnreachable() {
    uint pid = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    return Unreachable(pid);
  }
  // Navigation keys live on the extended part of the keyboard: without the
  // flag, some applications read the arrows as the numeric keypad.
  static uint Extended(ushort vk) {
    return ((vk >= 0x21 && vk <= 0x28) || vk == 0x2C || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5D) ? 1u : 0u;
  }
  // Every character is sent as itself (KEYEVENTF_UNICODE), whatever the
  // keyboard layout: accents and symbols arrive intact and the user's
  // clipboard is never touched.
  public static int TypeText(string text) {
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    int typed = 0;
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n' || c == '\t') {
        ushort vk = (ushort)(c == '\n' ? 0x0D : 0x09);
        batch.Add(KeyRecord(vk, 0, 0)); batch.Add(KeyRecord(vk, 0, 2));
      } else {
        batch.Add(KeyRecord(0, c, 4)); batch.Add(KeyRecord(0, c, 6));
      }
      typed++;
      if (batch.Count >= 64) { Flush(batch); Thread.Sleep(12); }
    }
    Flush(batch);
    return typed;
  }
  public static void Press(ushort[] modifiers, bool up) {
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    if (up) { for (int i = modifiers.Length - 1; i >= 0; i--) batch.Add(KeyRecord(modifiers[i], 0, Extended(modifiers[i]) | 2)); }
    else { foreach (ushort vk in modifiers) batch.Add(KeyRecord(vk, 0, Extended(vk))); }
    Flush(batch);
  }
  public static void Chord(ushort[] modifiers, ushort vk, int repeat) {
    Press(modifiers, false);
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    for (int i = 0; i < repeat; i++) { batch.Add(KeyRecord(vk, 0, Extended(vk))); batch.Add(KeyRecord(vk, 0, Extended(vk) | 2)); }
    Flush(batch);
    Press(modifiers, true);
  }
  // Holds a key (and its modifiers) down for a while, then releases it in
  // reverse order. vk 0 holds the modifiers alone.
  public static void Hold(ushort[] modifiers, ushort vk, int milliseconds) {
    Press(modifiers, false);
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    if (vk != 0) { batch.Add(KeyRecord(vk, 0, Extended(vk))); Flush(batch); }
    Thread.Sleep(milliseconds);
    if (vk != 0) { batch.Add(KeyRecord(vk, 0, Extended(vk) | 2)); Flush(batch); }
    Press(modifiers, true);
  }
  // Wheel notches, in the unsigned field Windows expects.
  public static void Wheel(int notches, bool horizontal) {
    mouse_event(horizontal ? 0x1000u : 0x0800u, 0, 0, unchecked((uint)(notches * 120)), UIntPtr.Zero);
  }
  public static bool Focus(IntPtr window) {
    if (window == IntPtr.Zero) return false;
    if (IsIconic(window)) ShowWindow(window, 9);
    uint pid;
    uint foreground = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint self = GetCurrentThreadId();
    bool attached = foreground != 0 && foreground != self && AttachThreadInput(self, foreground, true);
    BringWindowToTop(window);
    SetForegroundWindow(window);
    if (attached) AttachThreadInput(self, foreground, false);
    if (GetForegroundWindow() == window) return true;
    // Windows hands the foreground only to the process behind the last input:
    // a lone Alt tap makes this process that one.
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(window);
    Thread.Sleep(60);
    return GetForegroundWindow() == window;
  }
  // A 64x36 grey thumbnail of the capture, as hex: enough to tell whether the
  // screen changed after an action, even when no text or control did.
  public static string Signature(System.Drawing.Bitmap source) {
    using (System.Drawing.Bitmap small = new System.Drawing.Bitmap(64, 36)) {
      using (System.Drawing.Graphics g = System.Drawing.Graphics.FromImage(small)) {
        g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
        g.DrawImage(source, 0, 0, 64, 36);
      }
      StringBuilder hex = new StringBuilder(64 * 36 * 2);
      for (int y = 0; y < 36; y++) {
        for (int x = 0; x < 64; x++) {
          System.Drawing.Color c = small.GetPixel(x, y);
          hex.Append(((c.R * 299 + c.G * 587 + c.B * 114) / 1000).ToString("x2"));
        }
      }
      return hex.ToString();
    }
  }
}
'@
# A PowerShell child process is DPI-unaware by default.  On a 4K screen at
# 150% that makes every capture and every cursor coordinate land in scaled
# pixels instead of real ones, so clicks miss their target.  Must run before
# System.Drawing / System.Windows.Forms initialise the DPI context.
try { [void][ZaalisInput]::SetProcessDpiAwareness(2) } catch { try { [void][ZaalisInput]::SetProcessDPIAware() } catch {} }
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
# A long text does not fit in an environment variable: it comes in a file.
$payload = $env:ZAALIS_COMPUTER_ACTION
if ($env:ZAALIS_COMPUTER_ACTION_FILE) { $payload = [IO.File]::ReadAllText($env:ZAALIS_COMPUTER_ACTION_FILE) }
$a = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
$script:StopBar = [uint32]0
if ($env:ZAALIS_OVERLAY_PID) { $script:StopBar = [uint32]$env:ZAALIS_OVERLAY_PID }
# Inside a batch, a step's result ends that step only: it is handed back to
# the batch loop instead of ending the process.
$script:Batching = $false
$script:StepResult = $null
$script:ByText = $null
function Result($obj) {
  # A target found by its text only is reported with the line it was read in.
  if ($script:ByText) { $obj.by_text = $script:ByText; $script:ByText = $null }
  if ($script:Batching) { $script:StepResult = $obj; throw 'zaalis-step-done' }
  [Console]::Out.Write(($obj | ConvertTo-Json -Compress -Depth 8)); exit
}
function ActiveTitle {
  $b = New-Object Text.StringBuilder 1024
  [void][ZaalisInput]::GetWindowText([ZaalisInput]::GetForegroundWindow(), $b, $b.Capacity)
  return $b.ToString()
}
function Ui { Add-Type -AssemblyName WindowsBase, UIAutomationClient, UIAutomationTypes }
function VirtualBounds {
  $s = [Windows.Forms.SystemInformation]::VirtualScreen
  return @{ x=$s.Left; y=$s.Top; width=$s.Width; height=$s.Height }
}
# Index 0 is the main screen, then left to right: the order the model sees.
function Displays {
  $list = @()
  $i = 0
  foreach ($s in @([Windows.Forms.Screen]::AllScreens | Sort-Object @{ Expression = { -not $_.Primary } }, @{ Expression = { $_.Bounds.Left } }, @{ Expression = { $_.Bounds.Top } })) {
    $list += @{ index=$i; primary=[bool]$s.Primary; x=$s.Bounds.Left; y=$s.Bounds.Top; width=$s.Bounds.Width; height=$s.Bounds.Height }
    $i++
  }
  return ,$list
}
function WindowBounds {
  $handle = [ZaalisInput]::GetForegroundWindow()
  $rect = New-Object ZaalisRect
  if ($handle -ne [IntPtr]::Zero -and -not [ZaalisInput]::IsIconic($handle)) {
    # The DWM frame excludes the invisible resize borders GetWindowRect counts.
    $found = $false
    try { $found = ([ZaalisInput]::DwmGetWindowAttribute($handle, 9, [ref]$rect, 16) -eq 0) } catch {}
    if (-not $found) { $found = [ZaalisInput]::GetWindowRect($handle, [ref]$rect) }
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    if ($found -and $w -gt 40 -and $h -gt 40) { return @{ x=$rect.Left; y=$rect.Top; width=$w; height=$h } }
  }
  return (VirtualBounds)
}
function ClampBounds($b) {
  $v = VirtualBounds
  $x = [Math]::Max([int]$v.x, [int]$b.x)
  $y = [Math]::Max([int]$v.y, [int]$b.y)
  $right = [Math]::Min([int]$v.x + [int]$v.width, [int]$b.x + [int]$b.width)
  $bottom = [Math]::Min([int]$v.y + [int]$v.height, [int]$b.y + [int]$b.height)
  return @{ x=$x; y=$y; width=[Math]::Max(1, $right - $x); height=[Math]::Max(1, $bottom - $y) }
}
function Capture($bounds, $maxDimension) {
  $b = ClampBounds $bounds
  $bmp = New-Object Drawing.Bitmap -ArgumentList @([int]$b.width, [int]$b.height)
  $g = [Drawing.Graphics]::FromImage($bmp)
  try { $g.CopyFromScreen([int]$b.x, [int]$b.y, 0, 0, $bmp.Size) } catch { throw 'desktop-locked' }
  $g.Dispose()
  # A 4K screenshot costs a fortune in tokens for detail no model can use.
  # Downscale past maxDimension; the caller converts click coordinates back to
  # screen pixels, so the model never has to know this happened.
  $out = $bmp
  $limit = [int]$maxDimension
  if ($limit -gt 0) {
    $longest = [Math]::Max($bmp.Width, $bmp.Height)
    if ($longest -gt $limit) {
      $ratio = $limit / $longest
      $w = [Math]::Max(1, [int][Math]::Round($bmp.Width * $ratio))
      $h = [Math]::Max(1, [int][Math]::Round($bmp.Height * $ratio))
      $resized = New-Object Drawing.Bitmap -ArgumentList @($w, $h)
      $rg = [Drawing.Graphics]::FromImage($resized)
      $rg.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $rg.DrawImage($bmp, 0, 0, $w, $h)
      $rg.Dispose(); $bmp.Dispose()
      $out = $resized
    }
  }
  return @{ bitmap=$out; capture=@{x=$b.x;y=$b.y;width=$b.width;height=$b.height}; image_width=$out.Width; image_height=$out.Height }
}
# Windows' own OCR (Windows.Media.Ocr, in the user's languages) on the image
# the model receives, so every frame is already in that image's pixels.
function Recognize($png) {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) { throw 'ocr-unavailable: aucune langue OCR installée' }
  $asTask = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -match '^IAsyncOperation.1$' })[0]
  $await = {
    param($operation, $type)
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    if (-not $task.Wait(8000)) { throw 'ocr-timeout' }
    return $task.Result
  }
  $memory = New-Object IO.MemoryStream -ArgumentList (,$png)
  $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
  $decoder = & $await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = & $await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  return (& $await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult]))
}
function Ocr($png, $limit) {
  $recognized = Recognize $png
  $lines = @()
  foreach ($line in $recognized.Lines) {
    if ($lines.Count -ge $limit) { break }
    $left = [double]::MaxValue; $top = [double]::MaxValue; $right = 0.0; $bottom = 0.0
    foreach ($word in $line.Words) {
      $r = $word.BoundingRect
      $left = [Math]::Min($left, $r.X); $top = [Math]::Min($top, $r.Y)
      $right = [Math]::Max($right, $r.X + $r.Width); $bottom = [Math]::Max($bottom, $r.Y + $r.Height)
    }
    if ($right -le 0) { continue }
    $lines += @{ text=$line.Text; frame=@([int]$left, [int]$top, [int]($right - $left), [int]($bottom - $top)); center=@([int](($left + $right) / 2), [int](($top + $bottom) / 2)) }
  }
  return ,$lines
}
# The role of an element, without the ControlType. prefix. Legacy WinForms
# and Win32 controls come through as bare panes: their window class still says
# what they are.
function RoleOf($info) {
  $role = $info.ControlType.ProgrammaticName -replace '^ControlType\.', ''
  if ($role -eq 'Pane' -and $info.ClassName) {
    $class = [string]$info.ClassName
    if ($class -match '(^|\.)(EDIT|RichEdit\w*)(\.|$)') { return 'Edit' }
    if ($class -match '(^|\.)BUTTON(\.|$)') { return 'Button' }
    if ($class -match '(^|\.)STATIC(\.|$)') { return 'Text' }
    if ($class -match '(^|\.)(LISTBOX|SysListView32)(\.|$)') { return 'List' }
    if ($class -match '(^|\.)COMBOBOX(\.|$)') { return 'ComboBox' }
    if ($class -match '(^|\.)SysTreeView32(\.|$)') { return 'Tree' }
  }
  return $role
}
# The foreground window's controls through UI Automation, breadth first under
# a time budget, with frames converted to the pixels of the captured image.
function UiTree($handle, $shot, $limit) {
  Ui
  $A = [System.Windows.Automation.AutomationElement]
  $valueProperty = [System.Windows.Automation.ValuePattern]::ValueProperty
  $request = New-Object System.Windows.Automation.CacheRequest
  foreach ($p in @($A::NameProperty, $A::ControlTypeProperty, $A::BoundingRectangleProperty, $A::IsEnabledProperty, $A::IsOffscreenProperty, $A::AutomationIdProperty, $A::HasKeyboardFocusProperty, $A::IsPasswordProperty, $A::ClassNameProperty, $A::NativeWindowHandleProperty, $valueProperty)) { $request.Add($p) }
  $request.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $cap = $shot.capture
  $scaleX = [double]$cap.width / [double]$shot.image_width
  $scaleY = [double]$cap.height / [double]$shot.image_height
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $elements = @()
  $queue = New-Object System.Collections.Queue
  $activation = $request.Activate()
  try {
    $queue.Enqueue(@($A::FromHandle($handle).GetUpdatedCache($request), 0))
    $visited = 0
    while ($queue.Count -gt 0 -and $elements.Count -lt $limit -and $visited -lt 5000 -and $clock.ElapsedMilliseconds -lt 2500) {
      $item = $queue.Dequeue()
      $element = $item[0]; $depth = [int]$item[1]
      $visited++
      $c = $element.Cached
      $r = $c.BoundingRectangle
      if (-not $c.IsOffscreen -and -not $r.IsEmpty -and $r.Width -ge 2 -and $r.Height -ge 2) {
        $role = RoleOf $c
        $name = [string]$c.Name
        $interactive = $role -match '^(Button|SplitButton|Edit|CheckBox|RadioButton|ComboBox|MenuItem|TabItem|ListItem|TreeItem|DataItem|Hyperlink|Slider|Spinner|HeaderItem|Document|List|Tree|Table)$'
        $left = [Math]::Max(0.0, ($r.X - $cap.x) / $scaleX)
        $top = [Math]::Max(0.0, ($r.Y - $cap.y) / $scaleY)
        $right = [Math]::Min([double]$shot.image_width, ($r.X + $r.Width - $cap.x) / $scaleX)
        $bottom = [Math]::Min([double]$shot.image_height, ($r.Y + $r.Height - $cap.y) / $scaleY)
        if (($name -or $interactive) -and $right - $left -ge 1 -and $bottom - $top -ge 1 -and $depth -gt 0) {
          if ($name.Length -gt 240) { $name = $name.Substring(0, 240) }
          $entry = @{ role=$role; label=$name; frame=@([int]$left, [int]$top, [int]($right - $left), [int]($bottom - $top)); center=@([int](($left + $right) / 2), [int](($top + $bottom) / 2)) }
          if ($c.AutomationId -and $c.AutomationId -notmatch '^\d+$') { $entry.id = [string]$c.AutomationId }
          if (-not $c.IsEnabled) { $entry.enabled = $false }
          if ($c.HasKeyboardFocus) { $entry.focused = $true }
          if ($c.IsPassword -or ($role -eq 'Edit' -and [ZaalisInput]::IsPasswordEdit([IntPtr][int64]$c.NativeWindowHandle))) { $entry.password = $true }
          else {
            $value = $element.GetCachedPropertyValue($valueProperty)
            if ($value -is [string] -and $value -and $value -ne $name) { if ($value.Length -gt 300) { $value = $value.Substring(0, 300) }; $entry.value = $value }
          }
          $elements += $entry
        }
      }
      if ($depth -lt 40) {
        $child = $walker.GetFirstChild($element, $request)
        while ($null -ne $child) { $queue.Enqueue(@($child, ($depth + 1))); $child = $walker.GetNextSibling($child, $request) }
      }
    }
  } finally { $activation.Dispose() }
  return @{ application=(ActiveTitle); focusedWindow=(ActiveTitle); elements=$elements; truncated=($queue.Count -gt 0) }
}
function WindowClass($handle) {
  try { return [string][System.Windows.Automation.AutomationElement]::FromHandle($handle).Current.ClassName } catch { return '' }
}
function OpenWindows {
  $list = @()
  foreach ($p in @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle })) {
    if ($list.Count -ge 25) { break }
    $list += @{ title=$p.MainWindowTitle; app=$p.ProcessName }
  }
  return ,$list
}
# The name of the control an action would trigger, when it is a button, menu
# entry or link whose label matches the pattern of irreversible actions.
function SensitiveName($element, $pattern) {
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  for ($i = 0; $i -lt 4 -and $null -ne $element; $i++) {
    $info = $element.Current
    $name = [string]$info.Name
    if ((RoleOf $info) -match '^(Button|SplitButton|MenuItem|Hyperlink)$' -and $name -and $name -match $pattern) { return $name }
    $element = $walker.GetParent($element)
  }
  return $null
}
function GuardPoint($x, $y) {
  if (-not $a.guard) { return }
  $name = $null
  try {
    Ui
    $point = New-Object System.Windows.Point -ArgumentList ([double]$x), ([double]$y)
    $name = SensitiveName ([System.Windows.Automation.AutomationElement]::FromPoint($point)) ([string]$a.guard)
  } catch {}
  if ($name) { Result @{ok=$false;error='sensitive-target';target=$name} }
}
function GuardFocus {
  if (-not $a.guard) { return }
  $name = $null
  try { Ui; $name = SensitiveName ([System.Windows.Automation.AutomationElement]::FocusedElement) ([string]$a.guard) } catch {}
  if ($name) { Result @{ok=$false;error='sensitive-target';target=$name} }
}
function Letters($s) { return ((Plain $s) -replace '[^\p{L}\p{N}]', '') }
# A text drawn on screen, for applications that describe no control to Windows
# (Blender, games, many creative tools): where it is, whole lines first, then
# consecutive words of a line. Read at twice the size: their text is small.
function TextPlaces($wanted) {
  $target = Letters $wanted
  if (-not $target) { return ,@() }
  $shot = Capture (WindowBounds) 0
  $factor = 1
  if ([Math]::Max($shot.image_width, $shot.image_height) -le 2600) { $factor = 2 }
  $picture = $shot.bitmap
  if ($factor -ne 1) {
    $picture = New-Object Drawing.Bitmap -ArgumentList @(($shot.image_width * $factor), ($shot.image_height * $factor))
    $g = [Drawing.Graphics]::FromImage($picture)
    $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($shot.bitmap, 0, 0, $picture.Width, $picture.Height)
    $g.Dispose(); $shot.bitmap.Dispose()
  }
  $memory = New-Object IO.MemoryStream
  $picture.Save($memory, [Drawing.Imaging.ImageFormat]::Png)
  $picture.Dispose()
  $whole = @(); $part = @()
  foreach ($line in (Recognize $memory.ToArray()).Lines) {
    $words = @($line.Words)
    $keys = @($words | ForEach-Object { Letters $_.Text })
    for ($i = 0; $i -lt $words.Count; $i++) {
      if (-not $keys[$i]) { continue }
      $joined = ''
      for ($j = $i; $j -lt $words.Count -and $joined.Length -lt $target.Length; $j++) {
        $joined += $keys[$j]
        if ($joined -ne $target) { continue }
        $first = $words[$i].BoundingRect; $last = $words[$j].BoundingRect
        $place = @{ role='OcrText'; line=[string]$line.Text; enabled=$true; x=[int]($shot.capture.x + ($first.X + $last.X + $last.Width) / 2 / $factor); y=[int]($shot.capture.y + ($first.Y + $first.Height / 2) / $factor) }
        if (($keys -join '') -eq $target) { $whole += $place } else { $part += $place }
        break
      }
    }
  }
  if ($whole.Count -gt 0) { return ,$whole }
  return ,$part
}
# The control a gesture names instead of giving coordinates: by automation id,
# else by exact name, in the active window then in its application's menus and
# dialogs, else by the text read on screen. Waits a little, so a batch can open
# a menu and pick an entry.
function LocateElement {
  if (-not $a.element) { return }
  Ui
  $Element = [System.Windows.Automation.AutomationElement]
  $wanted = [string]$a.element
  $byId = New-Object System.Windows.Automation.PropertyCondition -ArgumentList $Element::AutomationIdProperty, $wanted
  $byName = New-Object System.Windows.Automation.PropertyCondition -ArgumentList $Element::NameProperty, $wanted, ([System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $places = @()
  $described = $null
  do {
    $window = $Element::FromHandle([ZaalisInput]::GetForegroundWindow())
    $roots = @($window)
    foreach ($attempt in @('window', 'process')) {
      if ($attempt -eq 'process') {
        $same = New-Object System.Windows.Automation.PropertyCondition -ArgumentList $Element::ProcessIdProperty, $window.Current.ProcessId
        $roots = @($Element::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $same))
      }
      foreach ($condition in @($byId, $byName)) {
        $seen = @()
        foreach ($root in $roots) {
          foreach ($e in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
            try {
              $info = $e.Current
              $r = $info.BoundingRectangle
              if ($info.IsOffscreen -or $r.IsEmpty -or $r.Width -lt 2 -or $r.Height -lt 2) { continue }
              $seen += @{ role=(RoleOf $info); enabled=$info.IsEnabled; x=[int]($r.X + $r.Width / 2); y=[int]($r.Y + $r.Height / 2) }
            } catch {}
          }
        }
        # A button and the caption drawn on it share a name: the button counts.
        $active = @($seen | Where-Object { $_.role -notmatch '^(Text|Group|Pane|Window|Image|Custom)$' })
        if ($active.Count -gt 0) { $seen = $active }
        if ($seen.Count -gt 0) { $places = $seen; break }
      }
      if ($places.Count -gt 0) { break }
    }
    if ($places.Count -eq 1 -and $places[0].enabled) { break }
    if ($places.Count -gt 1) { break }
    if ($places.Count -eq 0) {
      # Few controls described: the text on screen is read at once, not last.
      if ($null -eq $described) { $described = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition -ArgumentList $Element::IsOffscreenProperty, $false)).Count }
      if ($described -lt 15 -or $clock.ElapsedMilliseconds -gt 1500) {
        try { $places = @(TextPlaces $wanted) } catch {}
        if ($places.Count -gt 0) {
          # Nothing but its text names this button: the text is what is vetted.
          if ($a.guard -and $wanted -match [string]$a.guard) { Result @{ok=$false;error='sensitive-target';target=$wanted} }
          break
        }
      }
    }
    Start-Sleep -Milliseconds 100
  } while ($clock.ElapsedMilliseconds -lt 2000)
  if ($places.Count -eq 0) { Result @{ok=$false;error='element-not-found'} }
  if ($places.Count -gt 1) { Result @{ok=$false;error='element-ambiguous'} }
  if ($places[0].line) { $script:ByText = @{ line=$places[0].line; x=$places[0].x; y=$places[0].y } }
  $a | Add-Member -NotePropertyName x -NotePropertyValue $places[0].x -Force
  $a | Add-Member -NotePropertyName y -NotePropertyValue $places[0].y -Force
}
# Moves the pointer, or says why nothing under it can be reached.
function PointAt($x, $y) {
  $px = [int]$x; $py = [int]$y
  $under = [uint32]0
  try { $under = [ZaalisInput]::ProcessAt($px, $py) } catch {}
  if ($script:StopBar -ne 0 -and $under -eq $script:StopBar) { Result @{ok=$false;error='stop-button'} }
  $refused = $false
  try { $refused = [ZaalisInput]::Unreachable($under) } catch {}
  if ($refused) { Result @{ok=$false;error='elevated-window'} }
  if (-not [ZaalisInput]::SetCursorPos($px, $py)) { Result @{ok=$false;error='desktop-locked'} }
}
function KeysReach {
  $refused = $false
  try { $refused = [ZaalisInput]::ForegroundUnreachable() } catch {}
  if ($refused) { Result @{ok=$false;error='elevated-window'} }
}
function ModifierKeys($names) {
  $keys = New-Object 'System.Collections.Generic.List[uint16]'
  foreach ($m in @($names)) {
    $vk = 0
    switch -regex ([string]$m) {
      '^(ctrl|control)$' { $vk = 0x11 }
      '^(alt|option|opt)$' { $vk = 0x12 }
      '^shift$' { $vk = 0x10 }
      '^(win|windows|cmd|command|meta|super)$' { $vk = 0x5B }
    }
    if ($vk -and -not $keys.Contains([uint16]$vk)) { $keys.Add([uint16]$vk) }
  }
  return ,$keys
}
function MouseFlags($button) {
  if ($button -eq 'right') { return @(0x08, 0x10) }
  if ($button -eq 'middle') { return @(0x20, 0x40) }
  return @(0x02, 0x04)
}
# Virtual-key code of a key name or character; adds the Shift/Ctrl/Alt a
# character needs on this layout to $mods. -1: unknown name, -2: a character
# this keyboard layout cannot produce.
function KeyCode($k, $mods) {
  $named = @{ enter=0x0D; return=0x0D; tab=0x09; escape=0x1B; esc=0x1B; backspace=0x08; delete=0x2E; del=0x2E; insert=0x2D; ins=0x2D; up=0x26; down=0x28; left=0x25; right=0x27; home=0x24; end=0x23; pageup=0x21; pagedown=0x22; pgup=0x21; pgdn=0x22; space=0x20; printscreen=0x2C; prtsc=0x2C; pause=0x13; capslock=0x14; numlock=0x90; scrolllock=0x91; menu=0x5D; apps=0x5D; win=0x5B; windows=0x5B; ctrl=0x11; control=0x11; alt=0x12; shift=0x10; volumeup=0xAF; volumedown=0xAE; volumemute=0xAD; medianext=0xB0; mediaprev=0xB1; mediastop=0xB2; mediaplaypause=0xB3; browserback=0xA6; browserforward=0xA7; browserrefresh=0xA8; browserhome=0xAC; multiply=0x6A; add=0x6B; subtract=0x6D; decimal=0x6E; divide=0x6F }
  if ($named.ContainsKey($k)) { return [int]$named[$k] }
  if ($k -match '^f([1-9]|1[0-9]|2[0-4])$') { return 0x6F + [int]$Matches[1] }
  if ($k -match '^numpad([0-9])$') { return 0x60 + [int]$Matches[1] }
  if ($k.Length -eq 1) {
    $scan = [int][ZaalisInput]::VkKeyScanW([char]$k)
    if ($scan -eq -1) { return -2 }
    $state = ($scan -shr 8) -band 0xFF
    if (($state -band 1) -and -not $mods.Contains([uint16]0x10)) { $mods.Add([uint16]0x10) }
    if (($state -band 2) -and -not $mods.Contains([uint16]0x11)) { $mods.Add([uint16]0x11) }
    if (($state -band 4) -and -not $mods.Contains([uint16]0x12)) { $mods.Add([uint16]0x12) }
    return ($scan -band 0xFF)
  }
  return -1
}
function FocusIsPassword {
  $secret = [ZaalisInput]::FocusIsPasswordEdit()
  if (-not $secret) { try { Ui; $focused = [System.Windows.Automation.AutomationElement]::FocusedElement; $secret = ($null -ne $focused -and $focused.Current.IsPassword) } catch {} }
  return [bool]$secret
}
# Whether a key press would put text into the focused field: a character
# without Ctrl/Alt/Win, or a paste (Ctrl+V, Shift+Insert).
function KeyWrites($k, $userMods) {
  $chord = $userMods.Contains([uint16]0x11) -or $userMods.Contains([uint16]0x12) -or $userMods.Contains([uint16]0x5B)
  if ($k.Length -eq 1 -and -not $chord) { return $true }
  if ($k -eq 'v' -and $userMods.Contains([uint16]0x11)) { return $true }
  if (($k -eq 'insert' -or $k -eq 'ins') -and $userMods.Contains([uint16]0x10)) { return $true }
  return $false
}
# Brings the top-level window of an application already open to the front.
function OpenWindowFor($name) {
  $key = ($name -replace '\.exe$', '').ToLower()
  $aliases = @{ edge='msedge'; calc='calculatorapp' }
  $process = $key
  if ($aliases.ContainsKey($key)) { $process = $aliases[$key] }
  $windows = @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle })
  $match = $null
  if ($name -match '^[A-Za-z]:\\|^\\\\') { $match = $windows | Where-Object { $_.Path -eq $name } | Select-Object -First 1 }
  else {
    $match = $windows | Where-Object { $_.ProcessName -eq $process } | Select-Object -First 1
    if (-not $match -and $name.Length -ge 3) {
      $match = $windows | Where-Object { $t = $_.MainWindowTitle; $t -eq $name -or $t -like ('* - ' + $name) -or $t -like ($name + ' *') } | Select-Object -First 1
    }
  }
  return $match
}
function Plain($s) {
  $d = ([string]$s).Normalize([Text.NormalizationForm]::FormD)
  return (($d.ToCharArray() | Where-Object { [Globalization.CharUnicodeInfo]::GetUnicodeCategory($_) -ne [Globalization.UnicodeCategory]::NonSpacingMark }) -join '').ToLower().Trim()
}
# An application from the Start menu, by the name it shows there.
function StartApp($name) {
  $wanted = Plain $name
  $apps = @()
  try { $apps = @(Get-StartApps | ForEach-Object { @{ name=$_.Name; id=$_.AppID; link=$null } }) } catch {}
  if ($apps.Count -eq 0) {
    foreach ($dir in @((Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'), (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'))) {
      if (Test-Path $dir) { $apps += @(Get-ChildItem -Path $dir -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object { @{ name=$_.BaseName; id=$null; link=$_.FullName } }) }
    }
  }
  $pick = $null
  foreach ($rule in @('exact', 'prefix', 'word')) {
    foreach ($app in $apps) {
      $n = Plain $app.name
      if (($rule -eq 'exact' -and $n -eq $wanted) -or ($rule -eq 'prefix' -and $n.StartsWith($wanted)) -or ($rule -eq 'word' -and (' ' + $n + ' ').Contains(' ' + $wanted + ' '))) { $pick = $app; break }
    }
    if ($pick) { break }
  }
  $suggestions = @()
  if (-not $pick) {
    $first = ($wanted -split '\s+')[0]
    if ($first.Length -ge 3) { $suggestions = @($apps | Where-Object { (Plain $_.name).Contains($first.Substring(0, 3)) } | Select-Object -First 8 | ForEach-Object { $_.name }) }
  }
  return @{ app=$pick; suggestions=$suggestions }
}
function WaitForeground($previous) {
  for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 250
    $now = [ZaalisInput]::GetForegroundWindow()
    if ($now -ne $previous -and (ActiveTitle)) { return }
  }
}
function Dispatch {
if ($a.action -eq 'status' -or $a.action -eq 'request_permissions') { Result @{ok=$true; accessibility=$true; screenRecording=$true} }
if ($a.action -eq 'overlay_start' -or $a.action -eq 'overlay_stop') { Result @{ok=$true} }
if ($a.action -eq 'activate_app' -or $a.action -eq 'open_terminal') {
  $p = 'powershell.exe'
  $known = @{
    notepad = (Join-Path $env:WINDIR 'System32\notepad.exe')
    calc = (Join-Path $env:WINDIR 'System32\calc.exe')
    mspaint = (Join-Path $env:WINDIR 'System32\mspaint.exe')
    explorer = (Join-Path $env:WINDIR 'explorer.exe')
    cmd = (Join-Path $env:WINDIR 'System32\cmd.exe')
    powershell = (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe')
  }
  $isPath = $false
  $isKnown = $false
  if ($a.action -eq 'activate_app') {
    $p = [string]$a.path
    $isPath = $p -match '^(?:[A-Za-z]:\\|\\\\).+\.(exe|cmd|bat)$'
    $isKnown = $p -match '^(?i:notepad|calc|mspaint|chrome|edge|msedge|firefox|code|explorer|cmd|powershell)(\.exe)?$'
    if (-not $isPath -and -not $isKnown -and $p -notmatch '^[\p{L}\p{N}][\p{L}\p{N} ._+&''()-]{0,79}$') { Result @{ok=$false;error='invalid-application'} }
    # System administration tools stay out of reach of the agent.
    if ($p -match '(?i)regedit|registre|registry|diskpart|diskmgmt|gpedit|secpol|bcdedit|\bmmc\b') { Result @{ok=$false;error='application-refused'} }
    $open = OpenWindowFor $p
    if ($open) {
      [void][ZaalisInput]::Focus($open.MainWindowHandle)
      Start-Sleep -Milliseconds 150
      Result @{ok=$true;activated=$true;application=(ActiveTitle)}
    }
  }
  $previous = [ZaalisInput]::GetForegroundWindow()
  if ($a.action -eq 'open_terminal' -or $isPath -or $isKnown) {
    # Windows 11 puts Store "app execution aliases" on PATH for several of these
    # names.  Those are reparse points Start-Process cannot launch ("le systeme ne
    # trouve pas toutes les informations requises"), so resolve the well-known
    # ones to their real binary before launching.
    $key = ($p -replace '\.exe$','').ToLower()
    if ($known.ContainsKey($key) -and (Test-Path $known[$key])) { $p = $known[$key] }
    try { Start-Process -FilePath $p }
    # Only for the names above: a path from the model never reaches cmd.
    catch { if (-not $isKnown -and $a.action -ne 'open_terminal') { throw }; Start-Process -FilePath (Join-Path $env:WINDIR 'System32\cmd.exe') -ArgumentList @('/c','start','',$p) -WindowStyle Hidden }
    $resolved = $p
  } else {
    $found = StartApp $p
    if (-not $found.app) { Result @{ok=$false;error='application-not-found';suggestions=$found.suggestions} }
    if ($found.app.id) { Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList ('shell:AppsFolder\' + $found.app.id) }
    else { Start-Process -FilePath $found.app.link }
    $resolved = $found.app.name
  }
  WaitForeground $previous
  Result @{ok=$true;launched=$true;resolved=$resolved;application=(ActiveTitle)}
}
if ($a.action -eq 'move') {
  LocateElement
  PointAt $a.x $a.y
  Result @{ok=$true}
}
if ($a.action -eq 'click' -or $a.action -eq 'double_click' -or $a.action -eq 'triple_click') {
  LocateElement
  GuardPoint $a.x $a.y
  $flags = MouseFlags ([string]$a.button)
  $mods = (ModifierKeys $a.modifiers).ToArray()
  PointAt $a.x $a.y
  Start-Sleep -Milliseconds 40
  [ZaalisInput]::Press($mods, $false)
  $count = 1
  if ($a.action -eq 'double_click') { $count = 2 }
  if ($a.action -eq 'triple_click') { $count = 3 }
  for ($i = 0; $i -lt $count; $i++) {
    if ($i -gt 0) { Start-Sleep -Milliseconds 70 }
    [ZaalisInput]::mouse_event($flags[0],0,0,0,[UIntPtr]::Zero)
    [ZaalisInput]::mouse_event($flags[1],0,0,0,[UIntPtr]::Zero)
  }
  [ZaalisInput]::Press($mods, $true)
  Result @{ok=$true}
}
if ($a.action -eq 'drag') {
  $steps = 16
  $pause = 25
  if ($a.duration) { $pause = [Math]::Max(5, [int]([double]$a.duration * 1000 / $steps)) }
  PointAt $a.x $a.y
  Start-Sleep -Milliseconds 60
  [ZaalisInput]::mouse_event(0x02,0,0,0,[UIntPtr]::Zero)
  for ($i = 1; $i -le $steps; $i++) {
    Start-Sleep -Milliseconds $pause
    [void][ZaalisInput]::SetCursorPos([int]([double]$a.x + ([double]$a.to_x - [double]$a.x) * $i / $steps), [int]([double]$a.y + ([double]$a.to_y - [double]$a.y) * $i / $steps))
  }
  Start-Sleep -Milliseconds 60
  [ZaalisInput]::mouse_event(0x04,0,0,0,[UIntPtr]::Zero)
  Result @{ok=$true}
}
if ($a.action -eq 'scroll') {
  if ($null -ne $a.x -and $null -ne $a.y) { PointAt $a.x $a.y; Start-Sleep -Milliseconds 40 }
  # dy > 0 goes down the page, dx > 0 to the right: the wheel's own sign is
  # the opposite for vertical scrolling.
  if ([int]$a.dy -ne 0) { [ZaalisInput]::Wheel((0 - [int]$a.dy), $false) }
  if ([int]$a.dx -ne 0) { [ZaalisInput]::Wheel([int]$a.dx, $true) }
  Result @{ok=$true}
}
if ($a.action -eq 'release') { Result @{ok=$true;lifted=[ZaalisInput]::ReleaseAll()} }
if ($a.action -eq 'type') {
  KeysReach
  # Never type into a password field, whatever the text.
  if (FocusIsPassword) { Result @{ok=$false;error='password-field'} }
  $typed = [ZaalisInput]::TypeText([string]$a.text)
  Result @{ok=$true;typed=$typed}
}
if ($a.action -eq 'key' -or $a.action -eq 'hold_key') {
  KeysReach
  $k = ([string]$a.key).ToLower()
  $userMods = ModifierKeys $a.modifiers
  $mods = ModifierKeys $a.modifiers
  $vk = KeyCode $k $mods
  if ($vk -eq -1) { Result @{ok=$false;error=('unknown-key: ' + $k)} }
  # Typing a character or pasting into a password field is typing a password.
  if ((KeyWrites $k $userMods) -and (FocusIsPassword)) { Result @{ok=$false;error='password-field'} }
  if ($vk -eq -2) {
    # Not on this keyboard layout: the character itself is sent instead.
    if ($mods.Count -gt 0 -or $a.action -eq 'hold_key') { Result @{ok=$false;error=('unknown-key: ' + $k)} }
    [void][ZaalisInput]::TypeText($k)
    Result @{ok=$true}
  }
  if ($a.action -eq 'hold_key') {
    $ms = 1000
    if ($a.seconds) { $ms = [int]([double]$a.seconds * 1000) }
    $ms = [Math]::Max(50, [Math]::Min(10000, $ms))
    # Holding a modifier alone: it is the key, not an extra.
    $held = [uint16]$vk
    if ($mods.Contains($held)) { [void]$mods.Remove($held) }
    [ZaalisInput]::Hold($mods.ToArray(), $held, $ms)
    Result @{ok=$true;held_ms=$ms}
  }
  if ($vk -eq 0x0D -or $vk -eq 0x20) { GuardFocus }
  $repeat = 1
  if ($a.repeat) { $repeat = [Math]::Max(1, [Math]::Min(30, [int]$a.repeat)) }
  [ZaalisInput]::Chord($mods.ToArray(), [uint16]$vk, $repeat)
  Result @{ok=$true}
}
if ($a.action -eq 'mouse_down' -or $a.action -eq 'mouse_up') {
  if ($null -ne $a.x -and $null -ne $a.y) {
    if ($a.action -eq 'mouse_up') { GuardPoint $a.x $a.y }
    PointAt $a.x $a.y
    Start-Sleep -Milliseconds 40
  }
  $flags = MouseFlags ([string]$a.button)
  if ($a.action -eq 'mouse_down') { [ZaalisInput]::mouse_event($flags[0],0,0,0,[UIntPtr]::Zero) }
  else { [ZaalisInput]::mouse_event($flags[1],0,0,0,[UIntPtr]::Zero) }
  Result @{ok=$true}
}
if ($a.action -eq 'cursor_position') {
  $p = [Windows.Forms.Cursor]::Position
  Result @{ok=$true;x=$p.X;y=$p.Y}
}
if ($a.action -eq 'clipboard_read') {
  # Another application may hold the clipboard open for a moment.
  $text = $null
  $failure = 'clipboard-busy'
  for ($i = 0; $i -lt 6 -and $null -eq $text; $i++) {
    try { $text = [Windows.Forms.Clipboard]::GetText() } catch { $failure = $_.Exception.Message; Start-Sleep -Milliseconds 80 }
  }
  if ($null -eq $text) { Result @{ok=$false;error=$failure} }
  $hasText = [Windows.Forms.Clipboard]::ContainsText()
  $hasImage = $false
  $hasFiles = $false
  try { $hasImage = [Windows.Forms.Clipboard]::ContainsImage(); $hasFiles = [Windows.Forms.Clipboard]::ContainsFileDropList() } catch {}
  $files = @()
  if ($hasFiles) { try { foreach ($f in [Windows.Forms.Clipboard]::GetFileDropList()) { if ($files.Count -lt 50) { $files += [string]$f } } } catch {} }
  Result @{ok=$true;text=$text;has_text=$hasText;has_image=$hasImage;files=$files}
}
if ($a.action -eq 'clipboard_write') {
  $failure = $null
  # copy=true: the text stays on the clipboard after this process exits.
  try { [Windows.Forms.Clipboard]::SetDataObject([string]$a.text, $true, 10, 100) } catch { $failure = $_.Exception.Message }
  if ($failure) { Result @{ok=$false;error=('clipboard: ' + $failure)} }
  Result @{ok=$true;length=([string]$a.text).Length}
}
if ($a.action -eq 'observe' -or $a.action -eq 'inspect') {
  $target = 'active_window'
  if ($a.action -eq 'observe') { $target = 'display' }
  elseif ($a.target) { $target = [string]$a.target }
  $displays = Displays
  $handle = [ZaalisInput]::GetForegroundWindow()
  if ($target -eq 'region') { $bounds = @{x=[int]$a.x;y=[int]$a.y;width=[int]$a.width;height=[int]$a.height} }
  elseif ($target -eq 'display') {
    $bounds = VirtualBounds
    if ($null -ne $a.display_index -and [int]$a.display_index -lt $displays.Count) { $bounds = $displays[[int]$a.display_index] }
  }
  else { $bounds = WindowBounds }
  $maxDim = 1600
  if ($a.max_dimension) { $maxDim = [int]$a.max_dimension }
  $shot = Capture $bounds $maxDim
  $stream = New-Object IO.MemoryStream
  $shot.bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
  $png = $stream.ToArray()
  $signature = [ZaalisInput]::Signature($shot.bitmap)
  $shot.bitmap.Dispose()
  $title = ActiveTitle
  $out = @{ok=$true;mime='image/png';target=$target;capture=$shot.capture;image_width=$shot.image_width;image_height=$shot.image_height;application=$title;displays=$displays;signature=$signature}
  if ($a.include_image -ne $false) { $out.image = [Convert]::ToBase64String($png) }
  if ($a.action -eq 'inspect') {
    $out.ocr = @()
    $out.ui = @{application=$title;focusedWindow=$title;elements=@();truncated=$false}
    if ($a.include_ocr -ne $false) { try { $out.ocr = Ocr $png 100 } catch { $out.ocrError = $_.Exception.Message } }
    if ($a.include_ui -ne $false -and $handle -ne [IntPtr]::Zero) {
      $limit = 220
      if ($a.max_elements) { $limit = [int]$a.max_elements }
      try {
        $out.ui = UiTree $handle $shot $limit
        # Browsers and Electron applications describe their page only once
        # someone asks: the first answer has no page in it.
        if (@($out.ui.elements | Where-Object { $_.role -eq 'Document' }).Count -eq 0 -and (WindowClass $handle) -like 'Chrome_WidgetWin*') { Start-Sleep -Milliseconds 700; $out.ui = UiTree $handle $shot $limit }
      } catch { $out.uiError = $_.Exception.Message }
    }
    try { $out.open_windows = OpenWindows } catch {}
  }
  Result $out
}
if ($a.action -eq 'menus') {
  Ui
  $A = [System.Windows.Automation.AutomationElement]
  $C = [System.Windows.Automation.ControlType]
  $root = $A::FromHandle([ZaalisInput]::GetForegroundWindow())
  $menus = @()
  $bars = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition -ArgumentList $A::ControlTypeProperty, $C::MenuBar))
  foreach ($bar in $bars) {
    foreach ($item in $bar.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition -ArgumentList $A::ControlTypeProperty, $C::MenuItem))) {
      if ($item.Current.Name) { $menus += [string]$item.Current.Name }
    }
  }
  Result @{ok=$true;application=(ActiveTitle);menus=$menus}
}
Result @{ok=$false;error=('unsupported-action: ' + [string]$a.action)}
}
# Several gestures in one process: no PowerShell start-up nor C# compilation
# between them, so a click-type-Enter sequence runs as fast as a person would.
# With look, the window is inspected in the same process once they are done.
if ($a.action -eq 'batch' -or $a.look) {
  $single = $a.action -ne 'batch'
  $look = $a.look
  $steps = @($a)
  if (-not $single) { $steps = @($a.actions) }
  $outcomes = @()
  $okAll = $true
  $script:Batching = $true
  foreach ($step in $steps) {
    $a = $step
    $script:StepResult = $null
    if ([string]$step.action -eq 'wait') {
      $ms = 1000
      if ($step.seconds) { $ms = [int]([double]$step.seconds * 1000) }
      Start-Sleep -Milliseconds ([Math]::Max(50, [Math]::Min(10000, $ms)))
      $script:StepResult = @{ok=$true}
    } else {
      try { Dispatch } catch { if ($null -eq $script:StepResult) { $script:StepResult = @{ok=$false;error=('' + $_.Exception.GetBaseException().Message)} } }
    }
    $r = $script:StepResult
    if ($null -eq $r) { $r = @{ok=$false;error='no-result'} }
    $outcomes += $r
    if (-not $r.ok) { $okAll = $false; break }
    # Lets the application react before the next gesture.
    Start-Sleep -Milliseconds 60
  }
  $answer = @{ok=$okAll;steps=$outcomes}
  if ($single) { $answer = $outcomes[0] }
  if ($look) {
    # The application draws the result of the last gesture first.
    Start-Sleep -Milliseconds 250
    $a = $look
    $script:StepResult = $null
    try { Dispatch } catch { if ($null -eq $script:StepResult) { $script:StepResult = @{ok=$false;error=('' + $_.Exception.GetBaseException().Message)} } }
    $answer.look = $script:StepResult
  }
  $script:Batching = $false
  Result $answer
}
$failure = $null
try { Dispatch } catch { $failure = $_.Exception.GetBaseException() }
if ($failure) { Result @{ok=$false;error=('' + $failure.Message)} }
`;

module.exports = { BRIDGE_SCRIPT };
