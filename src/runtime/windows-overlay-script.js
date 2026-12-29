'use strict';

// PowerShell: the halo and the cursor shown while the assistant drives the PC.
// Windows PowerShell 5.1 syntax only: one `??` or `?.` breaks every action.
const OVERLAY_SCRIPT = String.raw`
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Threading;
public static class ZaalisOverlayNative {
  [DllImport("user32.dll", SetLastError=true)] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", SetLastError=true)] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint affinity);
  // Leaves the frame and the bar out of screen captures: the animated border
  // would otherwise make every capture look different. Before Windows 10 2004
  // the same call paints them black instead, so it is not made there.
  public static void HideFromCapture(IntPtr hWnd, int build) {
    if (build >= 19041) SetWindowDisplayAffinity(hWnd, 0x11);
  }
}
// The user's own Escape key stops the work. The Escape the assistant presses is
// marked by Windows as injected and goes through to the application.
public static class ZaalisEscape {
  delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWindowsHookEx(int id, Hook hook, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
  [DllImport("user32.dll")] static extern int GetMessage(IntPtr message, IntPtr window, uint first, uint last);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  static Hook keep;
  static bool swallowed;
  public static volatile bool Pressed;
  static bool Held(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }
  static IntPtr OnKey(int code, IntPtr message, IntPtr data) {
    if (code >= 0 && Marshal.ReadInt32(data) == 0x1B && (Marshal.ReadInt32(data, 8) & 0x10) == 0) {
      int what = message.ToInt32();
      // Ctrl+Shift+Escape, Alt+Escape and the like stay Windows shortcuts.
      if (what == 0x100 && !Held(0x10) && !Held(0x11) && !Held(0x12) && !Held(0x5B) && !Held(0x5C)) { Pressed = true; swallowed = true; return (IntPtr)1; }
      if (what == 0x101 && swallowed) { swallowed = false; return (IntPtr)1; }
    }
    return CallNextHookEx(IntPtr.Zero, code, message, data);
  }
  // On a thread of its own: a busy window must never slow the keyboard down.
  public static void Listen() {
    Thread thread = new Thread(delegate() {
      keep = OnKey;
      if (SetWindowsHookEx(13, keep, GetModuleHandle(null), 0) == IntPtr.Zero) return;
      IntPtr message = Marshal.AllocHGlobal(64);
      while (GetMessage(message, IntPtr.Zero, 0, 0) > 0) { }
    });
    thread.IsBackground = true; thread.Start();
  }
}
// The violet outline around the user's own pointer, whatever its shape.
public static class ZaalisPointer {
  [StructLayout(LayoutKind.Sequential)] struct CursorInfo { public int Size; public int Flags; public IntPtr Cursor; public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct IconInfo { public bool Icon; public int HotX; public int HotY; public IntPtr Mask; public IntPtr Color; }
  [StructLayout(LayoutKind.Sequential)] struct BitmapInfo { public int Type; public int Width; public int Height; public int Stride; public ushort Planes; public ushort Bits; public IntPtr Data; }
  [StructLayout(LayoutKind.Sequential)] struct DibHeader { public int Size; public int Width; public int Height; public ushort Planes; public ushort Bits; public int Compression; public int ImageSize; public int Px; public int Py; public int Used; public int Important; }
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo info);
  [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon, out IconInfo info);
  [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int w, int h, uint step, IntPtr brush, uint flags);
  [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr module, IntPtr name);
  [DllImport("gdi32.dll", EntryPoint="GetObjectW")] static extern int GetObject(IntPtr handle, int size, out BitmapInfo info);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref DibHeader header, uint usage, out IntPtr bits, IntPtr section, uint offset);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr item);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr item);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  static IntPtr drawn; static bool drawnHidden;
  static volatile int width, height, hotX, hotY;
  public static int Width { get { return width; } }
  public static int Height { get { return height; } }
  static CursorInfo Now() { CursorInfo info = new CursorInfo(); info.Size = Marshal.SizeOf(typeof(CursorInfo)); GetCursorInfo(ref info); return info; }
  static byte[] Render(IntPtr cursor, int w, int h, byte ground) {
    DibHeader header = new DibHeader();
    header.Size = 40; header.Width = w; header.Height = -h; header.Planes = 1; header.Bits = 32;
    IntPtr bits, dc = CreateCompatibleDC(IntPtr.Zero), dib = CreateDIBSection(dc, ref header, 0, out bits, IntPtr.Zero, 0);
    IntPtr before = SelectObject(dc, dib);
    byte[] pixels = new byte[w * h * 4];
    for (int i = 0; i < pixels.Length; i++) pixels[i] = ground;
    Marshal.Copy(pixels, 0, bits, pixels.Length);
    DrawIconEx(dc, 0, 0, cursor, w, h, 0, IntPtr.Zero, 3);
    Marshal.Copy(bits, pixels, 0, pixels.Length);
    SelectObject(dc, before); DeleteObject(dib); DeleteDC(dc);
    return pixels;
  }
  static double Mix(double a, double b, double t) { return a + (b - a) * t; }
  // Premultiplied BGRA picture, or null when the pointer still looks the same.
  // Windows draws the real pointer above every window: it is only drawn here
  // while Windows hides it (typing, touch screen).
  public static byte[] Picture(double scale) {
    CursorInfo now = Now();
    bool hidden = now.Flags != 1 || now.Cursor == IntPtr.Zero;
    IntPtr cursor = now.Cursor != IntPtr.Zero ? now.Cursor : LoadCursor(IntPtr.Zero, (IntPtr)32512);
    if (cursor == drawn && hidden == drawnHidden) return null;
    IconInfo icon;
    if (!GetIconInfo(cursor, out icon)) return null;
    BitmapInfo bitmap;
    GetObject(icon.Color != IntPtr.Zero ? icon.Color : icon.Mask, Marshal.SizeOf(typeof(BitmapInfo)), out bitmap);
    int cw = bitmap.Width, ch = icon.Color != IntPtr.Zero ? bitmap.Height : bitmap.Height / 2;
    if (icon.Color != IntPtr.Zero) DeleteObject(icon.Color);
    if (icon.Mask != IntPtr.Zero) DeleteObject(icon.Mask);
    if (cw < 1 || ch < 1 || cw > 512 || ch > 512) return null;
    byte[] dark = Render(cursor, cw, ch, 0), light = Render(cursor, cw, ch, 255);
    double line = 2.5 * scale, glow = 9 * scale;
    int pad = (int)Math.Ceiling(glow) + 1, w = cw + 2 * pad, h = ch + 2 * pad;
    bool[] solid = new bool[w * h];
    int top = h, bottom = 0;
    for (int y = 0; y < ch; y++) for (int x = 0; x < cw; x++) {
      int i = (y * cw + x) * 4;
      if (255 - (light[i + 1] - dark[i + 1]) > 110) { solid[(y + pad) * w + x + pad] = true; top = Math.Min(top, y + pad); bottom = Math.Max(bottom, y + pad); }
    }
    if (bottom < top) return null;
    byte[] result = new byte[w * h * 4];
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
      double near = double.MaxValue;
      for (int v = Math.Max(0, y - pad); v <= Math.Min(h - 1, y + pad); v++) for (int u = Math.Max(0, x - pad); u <= Math.Min(w - 1, x + pad); u++)
        if (solid[v * w + u]) near = Math.Min(near, (u - x) * (u - x) + (v - y) * (v - y));
      near = Math.Sqrt(near);
      int at = (y * w + x) * 4;
      double alpha = near >= glow ? 0 : near <= line ? 1 : near < line + 1 ? Mix(1, 0.5, near - line) : 0.5 * Math.Pow(1 - (near - line) / (glow - line), 2);
      double t = Math.Max(0, Math.Min(1, (double)(y - top) / Math.Max(1, bottom - top)));
      double red = t < 0.5 ? Mix(0xD9, 0x9D, t * 2) : Mix(0x9D, 0x5B, t * 2 - 1);
      double green = t < 0.5 ? Mix(0xA8, 0x4A, t * 2) : Mix(0x4A, 0x16, t * 2 - 1);
      double blue = t < 0.5 ? Mix(0xFF, 0xFF, t * 2) : Mix(0xFF, 0xD0, t * 2 - 1);
      double cover = 0; int c = -1;
      if (hidden && x >= pad && y >= pad && x < pad + cw && y < pad + ch) { c = ((y - pad) * cw + x - pad) * 4; cover = Math.Max(0, Math.Min(255, 255 - (light[c + 1] - dark[c + 1]))) / 255.0; }
      result[at] = (byte)Math.Min(255, blue * alpha * (1 - cover) + (c < 0 ? 0 : (int)dark[c]));
      result[at + 1] = (byte)Math.Min(255, green * alpha * (1 - cover) + (c < 0 ? 0 : (int)dark[c + 1]));
      result[at + 2] = (byte)Math.Min(255, red * alpha * (1 - cover) + (c < 0 ? 0 : (int)dark[c + 2]));
      result[at + 3] = (byte)(255 * (alpha * (1 - cover) + cover));
    }
    drawn = cursor; drawnHidden = hidden;
    hotX = icon.HotX + pad; hotY = icon.HotY + pad; width = w; height = h;
    return result;
  }
  // Keeps the outline on the pointer, off the thread that draws it.
  public static void Follow(IntPtr window) {
    Thread thread = new Thread(delegate() {
      int lastX = int.MinValue, lastY = 0, lastW = 0, lastHot = 0;
      while (true) {
        CursorInfo now = Now();
        if (width > 0 && (now.X != lastX || now.Y != lastY || width != lastW || hotX != lastHot)) {
          lastX = now.X; lastY = now.Y; lastW = width; lastHot = hotX;
          ZaalisOverlayNative.SetWindowPos(window, new IntPtr(-1), now.X - hotX, now.Y - hotY, width, height, 0x4010);
        }
        Thread.Sleep(6);
      }
    });
    thread.IsBackground = true; thread.Priority = ThreadPriority.AboveNormal; thread.Start();
  }
}
'@
$build = 0
try { $build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber } catch {}
# Un powershell.exe lance depuis un service est DPI-unaware : sur un ecran 4K a
# 150%, la fenetre ne couvrirait qu'une partie du bureau. On declare donc la
# conscience par moniteur AVANT de creer la moindre fenetre, puis on positionne
# chaque fenetre en pixels physiques via SetWindowPos (WPF, lui, raisonne en
# unites logiques : les 28 px de bordure restent l'equivalent exact des 28 px
# CSS de macOS).
try { [void][ZaalisOverlayNative]::SetProcessDpiAwareness(2) } catch { try { [void][ZaalisOverlayNative]::SetProcessDPIAware() } catch {} }

$app = New-Object Windows.Application
$app.ShutdownMode = [Windows.ShutdownMode]::OnExplicitShutdown

# Une fenetre de bordure PAR ECRAN, comme l'overlay macOS : sur un poste
# multi-ecrans, chaque bureau recoit son propre cadre, au lieu d'un seul cadre
# autour du rectangle englobant qui laisserait les bords interieurs nus.
$overlays = @()
foreach ($display in [Windows.Forms.Screen]::AllScreens) {
$bounds = $display.Bounds
$w = [double]$bounds.Width
$h = [double]$bounds.Height

# Pas de brume : ses halos radiaux formaient un cercle visible dans le coin
# haut-gauche. Seul le cadre violet signale que l'IA pilote le PC.

# Bord interieur du cadre en plumes : chaque bande fait 80 px (le double des
# 40 px du navigateur). $wm/$hm placent les bandes droite et basse.
$wm = $w - 80; $hm = $h - 80

# Bordure d'activite = portage WPF du halo « setAiControlBorder » du navigateur
# zaalis, en violet et deux fois plus epais :
#  - un rectangle plein rempli d'un degrade horizontal qui DEFILE (SpreadMethod
#    Repeat + TranslateTransform anime), exactement le background-position 0->200%
#    du navigateur ;
#  - un OpacityMask en « cadre plume » : 4 bandes (haut/bas/gauche/droite), chacune
#    transparente au ras du bord, opaque a 20 px, re-transparente a 80 px. C'est la
#    transposition du -webkit-mask du navigateur (transparent, #000 10px, transparent
#    40px) porte au double. Les geometries sont en px ecran ; DrawingBrush Stretch=Fill
#    les remet a l'echelle 1:1 quel que soit le DPI.
#  - un BlurEffect qui diffuse le tout (equivalent du filter:blur), pose sur le
#    conteneur pour que le flou s'applique APRES le masque, comme en CSS.
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ShowInTaskbar="False" Topmost="True" ShowActivated="False" ResizeMode="NoResize" IsHitTestVisible="False">
  <Grid IsHitTestVisible="False" ClipToBounds="True">
    <Grid Opacity="0.8">
      <Grid.Effect><BlurEffect Radius="28"/></Grid.Effect>
      <Rectangle x:Name="Glow">
        <Rectangle.Fill>
          <LinearGradientBrush StartPoint="0,0.5" EndPoint="0.5,0.5" SpreadMethod="Repeat">
            <LinearGradientBrush.RelativeTransform><TranslateTransform x:Name="FlowShift" X="0" Y="0"/></LinearGradientBrush.RelativeTransform>
            <GradientStop Color="#D95B22AF" Offset="0"/>
            <GradientStop Color="#D99D59FF" Offset="0.25"/>
            <GradientStop Color="#D9C78CFF" Offset="0.5"/>
            <GradientStop Color="#D99D59FF" Offset="0.75"/>
            <GradientStop Color="#D95B22AF" Offset="1"/>
          </LinearGradientBrush>
        </Rectangle.Fill>
        <Rectangle.OpacityMask>
          <DrawingBrush Stretch="Fill">
            <DrawingBrush.Drawing>
              <DrawingGroup>
                <GeometryDrawing>
                  <GeometryDrawing.Geometry><RectangleGeometry Rect="0,0,$w,80"/></GeometryDrawing.Geometry>
                  <GeometryDrawing.Brush><LinearGradientBrush StartPoint="0,0" EndPoint="0,1"><GradientStop Color="#00FFFFFF" Offset="0"/><GradientStop Color="#FFFFFFFF" Offset="0.25"/><GradientStop Color="#00FFFFFF" Offset="1"/></LinearGradientBrush></GeometryDrawing.Brush>
                </GeometryDrawing>
                <GeometryDrawing>
                  <GeometryDrawing.Geometry><RectangleGeometry Rect="0,$hm,$w,80"/></GeometryDrawing.Geometry>
                  <GeometryDrawing.Brush><LinearGradientBrush StartPoint="0,0" EndPoint="0,1"><GradientStop Color="#00FFFFFF" Offset="0"/><GradientStop Color="#FFFFFFFF" Offset="0.75"/><GradientStop Color="#00FFFFFF" Offset="1"/></LinearGradientBrush></GeometryDrawing.Brush>
                </GeometryDrawing>
                <GeometryDrawing>
                  <GeometryDrawing.Geometry><RectangleGeometry Rect="0,0,80,$h"/></GeometryDrawing.Geometry>
                  <GeometryDrawing.Brush><LinearGradientBrush StartPoint="0,0" EndPoint="1,0"><GradientStop Color="#00FFFFFF" Offset="0"/><GradientStop Color="#FFFFFFFF" Offset="0.25"/><GradientStop Color="#00FFFFFF" Offset="1"/></LinearGradientBrush></GeometryDrawing.Brush>
                </GeometryDrawing>
                <GeometryDrawing>
                  <GeometryDrawing.Geometry><RectangleGeometry Rect="$wm,0,80,$h"/></GeometryDrawing.Geometry>
                  <GeometryDrawing.Brush><LinearGradientBrush StartPoint="0,0" EndPoint="1,0"><GradientStop Color="#00FFFFFF" Offset="0"/><GradientStop Color="#FFFFFFFF" Offset="0.75"/><GradientStop Color="#00FFFFFF" Offset="1"/></LinearGradientBrush></GeometryDrawing.Brush>
                </GeometryDrawing>
              </DrawingGroup>
            </DrawingBrush.Drawing>
          </DrawingBrush>
        </Rectangle.OpacityMask>
      </Rectangle>
    </Grid>
  </Grid>
</Window>
"@
$window = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $xaml))

# Defilement du degrade de la bordure : le brush est repete deux fois sur la
# largeur (EndPoint 0.5), donc translater de 0.5 fait glisser d'une tuile
# complete et boucle sans couture. 7 s lineaire, comme le navigateur.
$flow = $window.FindName('FlowShift')
$flowAnim = New-Object Windows.Media.Animation.DoubleAnimation
$flowAnim.From = 0.0
$flowAnim.To = 0.5
$flowAnim.Duration = New-Object Windows.Duration ([TimeSpan]::FromSeconds(7))
$flowAnim.RepeatBehavior = [Windows.Media.Animation.RepeatBehavior]::Forever

# GetNewClosure fige $bounds et $flowAnim pour CETTE iteration : sans cela, les
# gestionnaires liraient la derniere valeur de la boucle et tous les cadres se
# poseraient sur le meme ecran.
$window.add_SourceInitialized({
  $source = [Windows.PresentationSource]::FromVisual($this)
  # WS_EX_TRANSPARENT (0x20) + WS_EX_TOOLWINDOW (0x80000) : la fenetre laisse
  # passer clics et survol, et n'apparait ni dans la barre des taches ni en Alt+Tab.
  $extended = [ZaalisOverlayNative]::GetWindowLong($source.Handle, -20)
  [void][ZaalisOverlayNative]::SetWindowLong($source.Handle, -20, ($extended -bor 0x20 -bor 0x80000))
  # SWP_NOZORDER (0x4) + SWP_NOACTIVATE (0x10) : on ne fixe que la geometrie.
  [void][ZaalisOverlayNative]::SetWindowPos($source.Handle, [IntPtr]::Zero, $bounds.Left, $bounds.Top, $bounds.Width, $bounds.Height, 0x14)
  try { [ZaalisOverlayNative]::HideFromCapture($source.Handle, $build) } catch {}
}.GetNewClosure())
$window.add_ContentRendered({
  $flow.BeginAnimation([Windows.Media.TranslateTransform]::XProperty, $flowAnim)
}.GetNewClosure())
$overlays += $window
}

# Le rectangle du haut : une phrase, rien d'autre. Il laisse passer les clics,
# pour ne jamais gener l'onglet ou la barre de titre qu'il recouvre.
[xml]$dockXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ShowInTaskbar="False" Topmost="True" ShowActivated="False" ResizeMode="NoResize" IsHitTestVisible="False" Width="260" Height="40">
  <Border CornerRadius="12" Background="#E1180E2A" BorderBrush="#5CD6BBFF" BorderThickness="1">
    <TextBlock x:Name="Label" HorizontalAlignment="Center" VerticalAlignment="Center" Foreground="#F4ECFF" FontSize="13" FontWeight="SemiBold" Text="&#201;chap pour arr&#234;ter le travail"/>
  </Border>
</Window>
"@
$dock = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $dockXaml))
$dock.add_SourceInitialized({
  $source = [Windows.PresentationSource]::FromVisual($dock)
  $extended = [ZaalisOverlayNative]::GetWindowLong($source.Handle, -20)
  [void][ZaalisOverlayNative]::SetWindowLong($source.Handle, -20, ($extended -bor 0x8080020))
  # M11 : echelle reelle de l'ecran principal, SetWindowPos raisonne en pixels.
  $scale = $source.CompositionTarget.TransformToDevice.M11
  if (-not $scale -or $scale -le 0) { $scale = 1 }
  $dockW = [int](260 * $scale)
  $work = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  [void][ZaalisOverlayNative]::SetWindowPos($source.Handle, [IntPtr]::Zero, [int]($work.Left + ($work.Width - $dockW) / 2), [int]($work.Top + 14 * $scale), $dockW, [int](40 * $scale), 0x14)
  try { [ZaalisOverlayNative]::HideFromCapture($source.Handle, $build) } catch {}
})

# Le contour violet autour du pointeur de l'utilisateur.
[xml]$pointerXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ShowInTaskbar="False" Topmost="True" ShowActivated="False" ResizeMode="NoResize" IsHitTestVisible="False" Width="40" Height="40"><Image x:Name="Shape" Stretch="Fill"/></Window>
"@
$pointer = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $pointerXaml))
$shape = $pointer.FindName('Shape')
$script:PointerScale = 1.0
$drawPointer = {
  $pixels = [ZaalisPointer]::Picture($script:PointerScale)
  if ($pixels) {
    $w = [ZaalisPointer]::Width; $h = [ZaalisPointer]::Height
    $shape.Source = [Windows.Media.Imaging.BitmapSource]::Create($w, $h, 96, 96, [Windows.Media.PixelFormats]::Pbgra32, $null, $pixels, $w * 4)
  }
}
$pointer.add_SourceInitialized({
  $source = [Windows.PresentationSource]::FromVisual($pointer)
  $extended = [ZaalisOverlayNative]::GetWindowLong($source.Handle, -20)
  [void][ZaalisOverlayNative]::SetWindowLong($source.Handle, -20, ($extended -bor 0x8080020))
  $m11 = $source.CompositionTarget.TransformToDevice.M11
  if ($m11 -gt 0) { $script:PointerScale = [double]$m11 }
  try { [ZaalisOverlayNative]::HideFromCapture($source.Handle, $build) } catch {}
  & $drawPointer
  [ZaalisPointer]::Follow($source.Handle)
})
$script:Stopping = $false
$tick = New-Object Windows.Threading.DispatcherTimer
$tick.Interval = [TimeSpan]::FromMilliseconds(30)
$tick.add_Tick({
  try { & $drawPointer } catch {}
  if ($script:Stopping) {
    $script:Stopping = $false
    try {
      $uri = "http://127.0.0.1:$($env:ZAALIS_OVERLAY_PORT)/api/automation/stop-bridge"
      Invoke-RestMethod -Method Post -Uri $uri -Headers @{ 'x-zaalis-computer' = $env:ZAALIS_OVERLAY_SECRET } -TimeoutSec 8 | Out-Null
      $app.Shutdown()
    } catch {
      # The AI may still be working: the rectangle stays until the stop is done.
      $dock.FindName('Label').Text = 'R' + [char]0xE9 + 'essayez ' + [char]0xC9 + 'chap'
    }
    [ZaalisEscape]::Pressed = $false
  } elseif ([ZaalisEscape]::Pressed) {
    # Shown first, then stopped at the next tick: the call holds the window.
    $dock.FindName('Label').Text = 'Arr' + [char]0xEA + 't' + [char]0x2026
    $script:Stopping = $true
  }
})
# Zaalis closed or crashed: the frame does not stay on the screen without it.
$parent = $null
try { $parent = Get-Process -Id ([int]$env:ZAALIS_OVERLAY_PARENT) } catch {}
$watch = New-Object Windows.Threading.DispatcherTimer
$watch.Interval = [TimeSpan]::FromSeconds(2)
$watch.add_Tick({ if ($null -eq $parent -or $parent.HasExited) { $app.Shutdown() } })
$watch.Start()

foreach ($overlay in $overlays) { $overlay.Show() }
$dock.Show()
$pointer.Show()
[ZaalisEscape]::Listen()
$tick.Start()
$app.Run() | Out-Null
`;

module.exports = { OVERLAY_SCRIPT };
