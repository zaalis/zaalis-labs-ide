'use strict';

// Windows implementation of the shared computer contract.  All arguments are
// passed to PowerShell as base64 JSON, never interpolated into a shell command.
//
// IMPORTANT: this script runs under Windows PowerShell 5.1 (powershell.exe),
// not PowerShell 7.  Language features added in 7 -- `??`, `?.`, `? :` --
// are parse errors here, and PowerShell parses the *whole* script before
// running a single line, so one such token breaks every action, not just the
// one that contains it.  Keep this script to 5.1 syntax only.
const computerd = require('./windows-computerd');
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

let overlayProcess = null;

// Overlay d'activité du contrôle de bureau : un cadre violet animé autour de
// chaque écran et la barre de contrôle, sans la brume des éditions macOS et
// Linux (ses halos formaient un cercle visible en haut à gauche).  C'est un
// processus WPF séparé et traversant (WS_EX_TRANSPARENT), donc il ne modifie
// jamais le chemin d'entrée réel utilisé par le pont de contrôle.
//
// La barre du bas porte le bouton « Arrêter le travail » : elle est, elle,
// cliquable, et appelle /api/automation/stop-bridge avec le secret tiré au
// lancement du serveur — jamais avec la session de l'utilisateur.
function startOverlay({ port, secret }) {
  if (overlayProcess && overlayProcess.exitCode == null) return { ok: true, pid: overlayProcess.pid };
  const script = String.raw`
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class ZaalisOverlayNative {
  [DllImport("user32.dll", SetLastError=true)] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", SetLastError=true)] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
  // WDA_EXCLUDEFROMCAPTURE (0x11, Windows 10 2004+) : visible a l'ecran,
  // absent des captures (celles du modele comprises).
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint affinity);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}

// Reprise en main (lot 2). Crochets bas niveau souris et clavier : Windows
// marque chaque entree synthetique (SendInput du pont, LLMHF_INJECTED ou
// LLKHF_INJECTED), ce qui separe les gestes de l'agent de ceux de
// l'utilisateur. Le pont place le curseur par SetCursorPos, qui ne passe pas
// par ces crochets. Un mouvement net de la vraie souris (ou un clic, ou la
// molette) met la tache en pause ; deux Echap en moins de 700 ms l'arretent.
// Rien n'est jamais avale : chaque evenement continue vers Windows.
public static class ZaalisTakeover {
  delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] struct MouseHook { public int x; public int y; public uint data; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KeyHook { public uint vk; public uint scan; public uint flags; public uint time; public IntPtr extra; }
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
  static HookProc mouseProc, keyProc; static IntPtr mouseHook, keyHook;
  static string baseUri, secret, logPath;
  public static volatile int Paused = 0;
  // Diagnostic (ZAALIS_OVERLAY_TAKEOVER_LOG) : evenements vus, injectes ou non.
  static long seenInjected = 0, seenUser = 0;
  static long graceUntil = 0, lastPausePost = 0, lastEscape = 0, windowStart = 0;
  static int anchorX, anchorY; static bool escapeDown = false;
  const int MoveThreshold = 24;

  public static void Start(string port, string key, string log) {
    baseUri = "http://127.0.0.1:" + port + "/api/automation/"; secret = key; logPath = log;
    mouseProc = OnMouse; keyProc = OnKey;
    IntPtr module = GetModuleHandle(null);
    mouseHook = SetWindowsHookEx(14, mouseProc, module, 0);
    keyHook = SetWindowsHookEx(13, keyProc, module, 0);
    System.Threading.ThreadPool.QueueUserWorkItem(delegate { Watch(); });
  }
  public static void Stop() { if (mouseHook != IntPtr.Zero) UnhookWindowsHookEx(mouseHook); if (keyHook != IntPtr.Zero) UnhookWindowsHookEx(keyHook); }
  static long Now() { return Environment.TickCount & 0x7fffffff; }

  static IntPtr OnMouse(int code, IntPtr wParam, IntPtr lParam) {
    try {
      if (code >= 0) {
        MouseHook m = (MouseHook)Marshal.PtrToStructure(lParam, typeof(MouseHook));
        int message = (int)wParam;
        if ((m.flags & 3) == 0) seenUser++; else seenInjected++;
        if ((m.flags & 3) == 0 && Paused == 0 && Now() >= graceUntil) {
          long now = Now();
          if (message == 0x200) {
            if (now - windowStart > 300) { windowStart = now; anchorX = m.x; anchorY = m.y; }
            else if (Math.Abs(m.x - anchorX) + Math.Abs(m.y - anchorY) >= MoveThreshold) RequestPause();
          } else if (message == 0x201 || message == 0x204 || message == 0x207 || message == 0x20A || message == 0x20B || message == 0x20E) RequestPause();
        }
      }
    } catch {}
    return CallNextHookEx(mouseHook, code, wParam, lParam);
  }

  static IntPtr OnKey(int code, IntPtr wParam, IntPtr lParam) {
    try {
      if (code >= 0) {
        KeyHook k = (KeyHook)Marshal.PtrToStructure(lParam, typeof(KeyHook));
        int message = (int)wParam;
        if ((k.flags & 0x12) == 0) seenUser++; else seenInjected++;
        if (k.vk == 0x1B && (k.flags & 0x12) == 0) {
          if (message == 0x100 || message == 0x104) {
            if (!escapeDown) {
              escapeDown = true;
              long now = Now();
              if (lastEscape != 0 && now - lastEscape <= 700) { lastEscape = 0; Post("stop-bridge"); }
              else lastEscape = now;
            }
          } else escapeDown = false;
        }
      }
    } catch {}
    return CallNextHookEx(keyHook, code, wParam, lParam);
  }

  static void RequestPause() {
    long now = Now();
    if (now - lastPausePost < 1000) return;
    lastPausePost = now;
    System.Threading.ThreadPool.QueueUserWorkItem(delegate {
      string answer = Post("pause-bridge");
      if (answer != null && answer.Contains("\"state\":\"paused\"")) Paused = 1;
    });
  }

  // Bouton Reprendre de la barre.
  public static void Resume() {
    graceUntil = Now() + 3000;
    System.Threading.ThreadPool.QueueUserWorkItem(delegate { string answer = Post("resume-bridge"); if (answer != null && !answer.Contains("\"state\":\"paused\"")) Paused = 0; });
  }

  // Pendant la pause, suit l'etat : une reprise ou un arret venus de l'IDE.
  static void Watch() {
    while (true) {
      System.Threading.Thread.Sleep(1000);
      if (!string.IsNullOrEmpty(logPath)) { try { System.IO.File.WriteAllText(logPath, "hooks=" + (mouseHook != IntPtr.Zero) + "," + (keyHook != IntPtr.Zero) + " injected=" + seenInjected + " user=" + seenUser + " paused=" + Paused); } catch {} }
      if (Paused == 0) continue;
      string answer = Post("state-bridge");
      if (answer != null && !answer.Contains("\"state\":\"paused\"")) { Paused = 0; graceUntil = Now() + 1500; }
    }
  }

  public static string Post(string route) {
    try {
      System.Net.HttpWebRequest request = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(baseUri + route);
      request.Method = "POST"; request.Timeout = 5000; request.ContentLength = 0; request.Proxy = null;
      request.Headers.Add("x-zaalis-computer", secret);
      using (System.Net.WebResponse response = request.GetResponse())
      using (System.IO.StreamReader reader = new System.IO.StreamReader(response.GetResponseStream())) return reader.ReadToEnd();
    } catch { return null; }
  }
}
'@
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
  # Le cadre se voyait dans les captures du modele (lot 4 : 33 % de la bordure
  # de l'image en violet) : il en est exclu, l'utilisateur le voit toujours.
  [void][ZaalisOverlayNative]::SetWindowDisplayAffinity($source.Handle, 0x11)
  # SWP_NOZORDER (0x4) + SWP_NOACTIVATE (0x10) : on ne fixe que la geometrie.
  [void][ZaalisOverlayNative]::SetWindowPos($source.Handle, [IntPtr]::Zero, $bounds.Left, $bounds.Top, $bounds.Width, $bounds.Height, 0x14)
}.GetNewClosure())
$window.add_ContentRendered({
  $flow.BeginAnimation([Windows.Media.TranslateTransform]::XProperty, $flowAnim)
}.GetNewClosure())
$overlays += $window
}

# Barre de controle : meme geometrie que le dock macOS (320 x 58, centree en bas
# de la zone de travail de l'ecran principal, 34 px de marge).
[xml]$dockXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" WindowStyle="None" AllowsTransparency="True" Background="Transparent" ShowInTaskbar="False" Topmost="True" ShowActivated="False" ResizeMode="NoResize" Width="320" Height="58">
  <Border CornerRadius="18" Background="#E1180E2A" BorderBrush="#5CD6BBFF" BorderThickness="1" Margin="0,2,0,2">
    <Grid Margin="13,0,13,0">
      <Grid.ColumnDefinitions><ColumnDefinition Width="Auto"/><ColumnDefinition Width="*"/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>
      <Ellipse Grid.Column="0" Width="9" Height="9" Fill="#B36CFF" VerticalAlignment="Center">
        <Ellipse.Style><Style TargetType="Ellipse"><Style.Triggers><EventTrigger RoutedEvent="Loaded"><BeginStoryboard><Storyboard AutoReverse="True" RepeatBehavior="Forever"><DoubleAnimation Storyboard.TargetProperty="Opacity" To="0.45" Duration="0:0:0.8"/></Storyboard></BeginStoryboard></EventTrigger></Style.Triggers></Style></Ellipse.Style>
      </Ellipse>
      <TextBlock x:Name="Label" Grid.Column="1" Margin="12,0,12,0" VerticalAlignment="Center" Foreground="#F4ECFF" FontSize="12" FontWeight="SemiBold" TextTrimming="CharacterEllipsis" Text="L'IA travaille sur ce PC"/>
      <Button x:Name="Resume" Grid.Column="1" Visibility="Collapsed" Margin="10,0,10,0" VerticalAlignment="Center" HorizontalAlignment="Left" Foreground="White" FontSize="12" FontWeight="Bold" BorderThickness="0" Padding="12,8,12,8" Cursor="Hand" Content="Reprendre" ToolTip="Vous avez la main : l'IA attend. Reprendre lui rend la main.">
        <Button.Template>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Chip" CornerRadius="11" Background="#6D3FD1"><ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" Margin="{TemplateBinding Padding}"/></Border>
            <ControlTemplate.Triggers><Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Chip" Property="Background" Value="#8653F0"/></Trigger></ControlTemplate.Triggers>
          </ControlTemplate>
        </Button.Template>
      </Button>
      <Button x:Name="Stop" Grid.Column="2" VerticalAlignment="Center" Foreground="White" FontSize="12" FontWeight="Bold" BorderThickness="0" Padding="12,8,12,8" Cursor="Hand" Content="Arr&#234;ter le travail">
        <Button.Template>
          <ControlTemplate TargetType="Button">
            <Border x:Name="Chip" CornerRadius="11" Background="#DB3D56"><ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" Margin="{TemplateBinding Padding}"/></Border>
            <ControlTemplate.Triggers><Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Chip" Property="Background" Value="#F05068"/></Trigger></ControlTemplate.Triggers>
          </ControlTemplate>
        </Button.Template>
      </Button>
    </Grid>
  </Border>
</Window>
"@
$dock = [Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader $dockXaml))
$dock.add_SourceInitialized({
  $source = [Windows.PresentationSource]::FromVisual($dock)
  $extended = [ZaalisOverlayNative]::GetWindowLong($source.Handle, -20)
  # WS_EX_NOACTIVATE seulement : la barre doit rester cliquable.
  [void][ZaalisOverlayNative]::SetWindowLong($source.Handle, -20, ($extended -bor 0x8000000))
  # Hors des captures du modele : il ne doit ni la lire ni viser son bouton.
  [void][ZaalisOverlayNative]::SetWindowDisplayAffinity($source.Handle, 0x11)
  # Sonde M11 : facteur d'echelle reel de CE moniteur, pour convertir les 320x58
  # unites logiques en pixels physiques attendus par SetWindowPos.
  $scale = $source.CompositionTarget.TransformToDevice.M11
  if (-not $scale -or $scale -le 0) { $scale = 1 }
  $dockW = [int](320 * $scale)
  $dockH = [int](58 * $scale)
  $work = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $dockX = [int]($work.Left + ($work.Width - $dockW) / 2)
  $dockY = [int]($work.Bottom - $dockH - (34 * $scale))
  [void][ZaalisOverlayNative]::SetWindowPos($source.Handle, [IntPtr]::Zero, $dockX, $dockY, $dockW, $dockH, 0x14)
})
$dock.FindName('Stop').add_Click({
  try {
    $uri = "http://127.0.0.1:$($env:ZAALIS_OVERLAY_PORT)/api/automation/stop-bridge"
    Invoke-RestMethod -Method Post -Uri $uri -Headers @{ 'x-zaalis-computer' = $env:ZAALIS_OVERLAY_SECRET } -TimeoutSec 5 | Out-Null
  } catch {}
  $app.Shutdown()
})
# Reprise en main : les crochets tournent sur ce thread (sa boucle de messages
# WPF les sert) ; la barre montre Reprendre tant que l'utilisateur a la main.
$label = $dock.FindName('Label')
$resume = $dock.FindName('Resume')
$resume.add_Click({ [ZaalisTakeover]::Resume() })
$takeoverTimer = New-Object Windows.Threading.DispatcherTimer
$takeoverTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$takeoverTimer.add_Tick({
  if ([ZaalisTakeover]::Paused -eq 1) { $label.Visibility = 'Collapsed'; $resume.Visibility = 'Visible' }
  else { $resume.Visibility = 'Collapsed'; $label.Visibility = 'Visible' }
})
if ($env:ZAALIS_OVERLAY_TAKEOVER -ne '0') { [ZaalisTakeover]::Start($env:ZAALIS_OVERLAY_PORT, $env:ZAALIS_OVERLAY_SECRET, $env:ZAALIS_OVERLAY_TAKEOVER_LOG) }
$takeoverTimer.Start()

foreach ($overlay in $overlays) { $overlay.Show() }
$dock.Show()
$app.Run() | Out-Null
[ZaalisTakeover]::Stop()
`;
  overlayProcess = spawn('powershell.exe', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ZAALIS_OVERLAY_PORT: String(port), ZAALIS_OVERLAY_SECRET: String(secret) },
  });
  overlayProcess.once('exit', () => { overlayProcess = null; });
  overlayProcess.once('error', () => { overlayProcess = null; });
  return { ok: true, pid: overlayProcess.pid };
}

function stopOverlay() {
  if (overlayProcess && overlayProcess.exitCode == null) {
    try { overlayProcess.kill(); } catch {}
  }
  overlayProcess = null;
}

// Annotations (lot 4): circles, boxes, arrows and labels drawn over the
// user's screen by a resident WPF process (started on the first annotate,
// then reused: the next drawings show in a few milliseconds). Each drawing is
// a transparent, click-through, never-activated topmost window excluded from
// screen captures (SetWindowDisplayAffinity WDA_EXCLUDEFROMCAPTURE), so the
// model never sees its own marks and the user's clicks go through them.
// Requests are JSON lines on stdin, answers JSON lines on stdout.
// ZAALIS_ANNOTATE_CAPTURABLE=1 leaves them in captures (tests check where
// they land).
const ANNOTATE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase
Add-Type @'
using System; using System.Collections.Concurrent; using System.Runtime.InteropServices; using System.Threading;
public static class ZaalisAnnotate {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint affinity);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  public static readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();
  public static volatile bool Closed = false;
  // stdin is read on its own thread: the WPF thread only drains the queue.
  public static void Listen() {
    var reader = new Thread(() => {
      try { string line; while ((line = Console.In.ReadLine()) != null) Lines.Enqueue(line); } catch {}
      Closed = true;
    });
    reader.IsBackground = true; reader.Start();
  }
}
'@
# Coordonnees en pixels physiques sur chaque ecran, comme le moteur.
try { [void][ZaalisAnnotate]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}
[ZaalisAnnotate]::Listen()
$capturable = $env:ZAALIS_ANNOTATE_CAPTURABLE -eq '1'
$app = New-Object Windows.Application
$app.ShutdownMode = 'OnExplicitShutdown'
$script:windows = New-Object System.Collections.ArrayList
$violet = [Windows.Media.Color]::FromArgb(255, 179, 108, 255)
$shade = [Windows.Media.Color]::FromArgb(150, 20, 8, 40)

function Reply($value) { [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }

function Stroke($shape, $color, $width) {
  $shape.Stroke = New-Object Windows.Media.SolidColorBrush $color
  $shape.StrokeThickness = $width
  $shape.StrokeLineJoin = 'Round'; $shape.StrokeStartLineCap = 'Round'; $shape.StrokeEndLineCap = 'Round'
  $shape
}
# Every mark twice: a dark wide stroke under the violet one, readable on light
# and dark backgrounds alike.
function Twice($canvas, $make) {
  foreach ($pass in @(@($shade, 9), @($violet, 4))) { [void]$canvas.Children.Add((Stroke (& $make) $pass[0] $pass[1])) }
}
function Label($canvas, $text, $x, $y) {
  $border = New-Object Windows.Controls.Border
  $border.Background = New-Object Windows.Media.SolidColorBrush ([Windows.Media.Color]::FromArgb(235, 24, 14, 42))
  $border.BorderBrush = New-Object Windows.Media.SolidColorBrush $violet
  $border.BorderThickness = 2; $border.CornerRadius = 8; $border.Padding = '10,5,10,6'
  $block = New-Object Windows.Controls.TextBlock
  $block.Text = $text; $block.Foreground = [Windows.Media.Brushes]::White; $block.FontSize = 17; $block.FontWeight = 'SemiBold'
  $border.Child = $block
  [Windows.Controls.Canvas]::SetLeft($border, $x); [Windows.Controls.Canvas]::SetTop($border, $y)
  [void]$canvas.Children.Add($border)
}

function Clear-All { foreach ($w in @($script:windows)) { try { $w.Close() } catch {} }; $script:windows.Clear() }

# One window per drawing, sized to its shapes (+ room for strokes and labels):
# canvas units are screen pixels whatever the display scaling, since the
# canvas is stretched over the window's own pixel size.
function Show-Drawing($request) {
  $shapes = @($request.shapes)
  $pad = 60
  # A list, not pipeline output: with one shape PowerShell would flatten it.
  $boxes = New-Object System.Collections.ArrayList
  foreach ($s in $shapes) {
    $w = if ($s.width) { [double]$s.width } else { 56 }; $h = if ($s.height) { [double]$s.height } else { 56 }
    $cx = if ($s.width) { [double]$s.x + $w / 2 } else { [double]$s.x }; $cy = if ($s.height) { [double]$s.y + $h / 2 } else { [double]$s.y }
    $left = $cx - $w / 2 - 14; $top = $cy - $h / 2 - 14; $right = $cx + $w / 2 + 14; $bottom = $cy + $h / 2 + 14
    if ($s.shape -eq 'arrow') {
      $fx = if ($null -ne $s.from_x) { [double]$s.from_x } else { [double]$s.x - 110 }; $fy = if ($null -ne $s.from_y) { [double]$s.from_y } else { [double]$s.y - 110 }
      $left = [Math]::Min([double]$s.x, $fx); $top = [Math]::Min([double]$s.y, $fy); $right = [Math]::Max([double]$s.x, $fx); $bottom = [Math]::Max([double]$s.y, $fy)
    }
    if ($s.shape -eq 'text') { $left = [double]$s.x; $top = [double]$s.y; $right = $left + 20; $bottom = $top + 20 }
    if ($s.text) { $right = [Math]::Max($right, $left + 14 * $s.text.Length + 40); $bottom = $bottom + 44 }
    [void]$boxes.Add(@($left, $top, $right, $bottom))
  }
  $vx = [ZaalisAnnotate]::GetSystemMetrics(76); $vy = [ZaalisAnnotate]::GetSystemMetrics(77)
  $vw = [ZaalisAnnotate]::GetSystemMetrics(78); $vh = [ZaalisAnnotate]::GetSystemMetrics(79)
  $x0 = [int][Math]::Max($vx, ($boxes | ForEach-Object { $_[0] } | Measure-Object -Minimum).Minimum - $pad)
  $y0 = [int][Math]::Max($vy, ($boxes | ForEach-Object { $_[1] } | Measure-Object -Minimum).Minimum - $pad)
  $x1 = [int][Math]::Min($vx + $vw, ($boxes | ForEach-Object { $_[2] } | Measure-Object -Maximum).Maximum + $pad)
  $y1 = [int][Math]::Min($vy + $vh, ($boxes | ForEach-Object { $_[3] } | Measure-Object -Maximum).Maximum + $pad)
  $areaW = [Math]::Max(1, $x1 - $x0); $areaH = [Math]::Max(1, $y1 - $y0)

  $canvas = New-Object Windows.Controls.Canvas
  $canvas.Width = $areaW; $canvas.Height = $areaH
  foreach ($s in $shapes) {
    $x = [double]$s.x - $x0; $y = [double]$s.y - $y0
    $w = if ($s.width) { [double]$s.width } else { 56 }; $h = if ($s.height) { [double]$s.height } else { 56 }
    $cx = if ($s.width) { $x + $w / 2 } else { $x }; $cy = if ($s.height) { $y + $h / 2 } else { $y }
    $labelX = $cx - $w / 2; $labelY = $cy + $h / 2 + 16
    switch ($s.shape) {
      'circle' {
        $rw = $w / 2 + 12; $rh = $h / 2 + 12
        Twice $canvas { $e = New-Object Windows.Shapes.Ellipse; $e.Width = 2 * $rw; $e.Height = 2 * $rh; [Windows.Controls.Canvas]::SetLeft($e, $cx - $rw); [Windows.Controls.Canvas]::SetTop($e, $cy - $rh); $e }
      }
      'box' {
        Twice $canvas { $r = New-Object Windows.Shapes.Rectangle; $r.Width = $w + 16; $r.Height = $h + 16; $r.RadiusX = 6; $r.RadiusY = 6; [Windows.Controls.Canvas]::SetLeft($r, $cx - $w / 2 - 8); [Windows.Controls.Canvas]::SetTop($r, $cy - $h / 2 - 8); $r }
      }
      'arrow' {
        $fx = $(if ($null -ne $s.from_x) { [double]$s.from_x } else { [double]$s.x - 110 }) - $x0
        $fy = $(if ($null -ne $s.from_y) { [double]$s.from_y } else { [double]$s.y - 110 }) - $y0
        $angle = [Math]::Atan2($y - $fy, $x - $fx); $len = 22
        $ax = $x - $len * [Math]::Cos($angle - 0.45); $ay = $y - $len * [Math]::Sin($angle - 0.45)
        $bx = $x - $len * [Math]::Cos($angle + 0.45); $by = $y - $len * [Math]::Sin($angle + 0.45)
        Twice $canvas { $p = New-Object Windows.Shapes.Polyline; $p.Points = [Windows.Media.PointCollection]::Parse("$fx,$fy $x,$y"); $p }
        Twice $canvas { $p = New-Object Windows.Shapes.Polyline; $p.Points = [Windows.Media.PointCollection]::Parse("$ax,$ay $x,$y $bx,$by"); $p }
        $labelX = $fx - 20; $labelY = $fy - 44
        if ($labelY -lt 0) { $labelY = $fy + 12 }
      }
      'text' { $labelX = $x; $labelY = $y }
    }
    if ($s.text) { Label $canvas $s.text ([Math]::Max(0, $labelX)) ([Math]::Max(0, $labelY)) }
  }
  $view = New-Object Windows.Controls.Viewbox
  $view.Stretch = 'Fill'; $view.Child = $canvas
  $window = New-Object Windows.Window
  $window.WindowStyle = 'None'; $window.AllowsTransparency = $true; $window.Background = [Windows.Media.Brushes]::Transparent
  $window.ShowInTaskbar = $false; $window.Topmost = $true; $window.ShowActivated = $false; $window.ResizeMode = 'NoResize'
  $window.IsHitTestVisible = $false; $window.Title = 'zaalis annotation'
  $window.Left = -32000; $window.Top = -32000; $window.Width = 10; $window.Height = 10
  $window.Content = $view
  $window.Opacity = 0
  $window.add_SourceInitialized({
    $handle = (New-Object Windows.Interop.WindowInteropHelper $this).Handle
    # WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED :
    # les clics traversent, rien dans la barre des taches ni Alt+Tab.
    [void][ZaalisAnnotate]::SetWindowLong($handle, -20, ([ZaalisAnnotate]::GetWindowLong($handle, -20) -bor 0x20 -bor 0x80000 -bor 0x8000000 -bor 0x80000))
    if (-not $capturable) { [void][ZaalisAnnotate]::SetWindowDisplayAffinity($handle, 0x11) }
    # SWP_NOACTIVATE (0x10) ; HWND_TOPMOST (-1).
    [void][ZaalisAnnotate]::SetWindowPos($handle, [IntPtr](-1), $x0, $y0, $areaW, $areaH, 0x10)
  }.GetNewClosure())
  $window.Show()
  $handle = (New-Object Windows.Interop.WindowInteropHelper $window).Handle
  $fade = New-Object Windows.Media.Animation.DoubleAnimation(0.0, 1.0, (New-Object Windows.Duration ([TimeSpan]::FromMilliseconds(140))))
  $window.BeginAnimation([Windows.Window]::OpacityProperty, $fade)
  [void]$script:windows.Add($window)
  $timer = New-Object Windows.Threading.DispatcherTimer
  $timer.Interval = [TimeSpan]::FromSeconds([Math]::Max(0.5, [Math]::Min(30, [double]$request.seconds)))
  $timer.add_Tick({ $this.Stop(); try { $window.Close() } catch {}; [void]$script:windows.Remove($window) }.GetNewClosure())
  $timer.Start()
  @{ x = $x0; y = $y0; width = $areaW; height = $areaH; hwnd = [string]$handle.ToInt64() }
}

$pump = New-Object Windows.Threading.DispatcherTimer
$pump.Interval = [TimeSpan]::FromMilliseconds(15)
$pump.add_Tick({
  $line = $null
  while ([ZaalisAnnotate]::Lines.TryDequeue([ref]$line)) {
    $request = $null
    try {
      $request = $line | ConvertFrom-Json
      if ($request.clear) { Clear-All; Reply @{ id = $request.id; ok = $true; cleared = $true } }
      else { $frame = Show-Drawing $request; Reply @{ id = $request.id; ok = $true; window = $frame; capturable = $capturable } }
    } catch {
      $id = if ($request) { $request.id } else { $null }
      Reply @{ id = $id; ok = $false; error = "annotate: $($_.Exception.Message)" }
    }
  }
  if ([ZaalisAnnotate]::Closed) { Clear-All; $app.Shutdown() }
})
$pump.Start()
Reply @{ ready = $true }
[void]$app.Run()
`;

let annotator = null;
// The resident drawing process, started once; null when it cannot start.
function annotatorProcess() {
  if (annotator && annotator.child.exitCode == null && !annotator.child.killed) return annotator;
  const child = spawn('powershell.exe', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-Command', ANNOTATE_SCRIPT], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const state = { child, pending: new Map(), nextId: 1, ready: null };
  state.ready = new Promise((resolve) => { state.markReady = resolve; });
  child.stdin.on('error', () => {});
  child.unref(); child.stdin.unref?.(); child.stdout.unref?.();
  require('readline').createInterface({ input: child.stdout }).on('line', (line) => {
    let message; try { message = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { return; }
    if (message.ready) { state.markReady(true); return; }
    const entry = state.pending.get(message.id);
    if (entry) { state.pending.delete(message.id); entry(message); }
  });
  const gone = () => {
    if (annotator === state) annotator = null;
    state.markReady(false);
    for (const [id, entry] of state.pending) { state.pending.delete(id); entry({ ok: false, error: 'annotate: the drawing process stopped' }); }
  };
  child.once('exit', gone); child.once('error', gone);
  annotator = state;
  return state;
}

async function annotate(action) {
  const state = annotatorProcess();
  // First drawing: WPF takes a moment to start (about a second).
  let startTimer;
  const ready = await Promise.race([state.ready, new Promise((resolve) => { startTimer = setTimeout(() => resolve(false), 15000); })]);
  clearTimeout(startTimer);
  if (!ready) return { ok: false, error: 'annotate: the drawing process did not start' };
  const id = state.nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { state.pending.delete(id); resolve({ ok: false, error: 'annotate: no answer' }); }, 10000);
    state.pending.set(id, (message) => { clearTimeout(timer); delete message.id; resolve(message); });
    try { state.child.stdin.write(JSON.stringify(action.clear ? { id, clear: true } : { id, shapes: action.shapes, seconds: action.seconds }) + '\n'); }
    catch { clearTimeout(timer); state.pending.delete(id); resolve({ ok: false, error: 'annotate: the drawing process stopped' }); }
  });
}

function stopAnnotator() {
  if (annotator) { try { annotator.child.kill(); } catch {} }
  annotator = null;
}

// The action bridge, run by Windows PowerShell 5.1 for each action.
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
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int X, int Y);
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
  // SendInput says how many events it inserted: fewer than sent means Windows
  // refused them (secure desktop, locked session...), and the gesture must
  // not be reported as done.
  static void Flush(List<ZaalisInputRecord> batch) {
    if (batch.Count == 0) return;
    int count = batch.Count;
    uint sent = SendInput((uint)count, batch.ToArray(), Marshal.SizeOf(typeof(ZaalisInputRecord)));
    int error = Marshal.GetLastWin32Error();
    batch.Clear();
    if (sent != (uint)count) throw new InvalidOperationException("input-blocked: SendInput a insere " + sent + "/" + count + " evenements (erreur Windows " + error + ")");
  }
  static ZaalisInputRecord MouseRecord(uint flags, int data) {
    ZaalisInputRecord record = new ZaalisInputRecord();
    record.Type = 0;
    record.Data.Mouse.Flags = flags; record.Data.Mouse.Data = unchecked((uint)data);
    return record;
  }
  // A mouse button event (MOUSEEVENTF_* flag) through SendInput, so that a
  // refusal is seen, unlike with mouse_event.
  public static void Mouse(uint flags) {
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    batch.Add(MouseRecord(flags, 0));
    Flush(batch);
  }
  public static void MoveTo(int x, int y) {
    if (!SetCursorPos(x, y)) throw new InvalidOperationException("input-blocked: SetCursorPos refuse (erreur Windows " + Marshal.GetLastWin32Error() + ")");
  }
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  // Releases a key or mouse button only if it is down: what a cut gesture
  // (a stop during hold_key, a mouse_down never followed by its mouse_up)
  // could leave pressed.
  public static bool ReleaseKey(ushort vk) {
    if ((GetAsyncKeyState(vk) & 0x8000) == 0) return false;
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    batch.Add(KeyRecord(vk, 0, Extended(vk) | 2));
    Flush(batch);
    return true;
  }
  public static bool ReleaseButton(int vk, uint upFlag) {
    if ((GetAsyncKeyState(vk) & 0x8000) == 0) return false;
    Mouse(upFlag);
    return true;
  }

  // Windows (UIPI) drops the input a normal program sends to a window run as
  // administrator. Detected beforehand, from the integrity levels, so that
  // the model is told instead of believing it clicked.
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  static int IntegrityOf(IntPtr process) {
    IntPtr token;
    if (!OpenProcessToken(process, 0x8, out token)) return -1;
    try {
      int length;
      GetTokenInformation(token, 25, IntPtr.Zero, 0, out length);
      if (length <= 0) return -1;
      IntPtr info = Marshal.AllocHGlobal(length);
      try {
        if (!GetTokenInformation(token, 25, info, length, out length)) return -1;
        IntPtr sid = Marshal.ReadIntPtr(info);
        int count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
        return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
      } finally { Marshal.FreeHGlobal(info); }
    } finally { CloseHandle(token); }
  }
  public static bool ForegroundAboveUs() {
    uint pid;
    GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    if (pid == 0) return false;
    int mine = IntegrityOf(GetCurrentProcess());
    IntPtr process = OpenProcess(0x1000, false, pid);
    // A process this one cannot even query (protected, system): unknown, not blocked.
    if (process == IntPtr.Zero) return false;
    try {
      int theirs = IntegrityOf(process);
      // An unreadable token from a medium-integrity process: an elevated one.
      if (theirs < 0) return mine >= 0 && mine < 0x3000;
      return mine >= 0 && theirs > mine;
    } finally { CloseHandle(process); }
  }

  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint command);
  public static uint PidOf(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
  public static string TitleOf(IntPtr h) { StringBuilder s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  // Whether the active window (current) is still the one the gestures were
  // meant for: the same window, another window of the same application
  // (a dialog, a menu), or a popup owned by it.
  public static bool Related(IntPtr expected, uint expectedPid, IntPtr current) {
    if (current == expected || current == IntPtr.Zero) return true;
    if (expectedPid != 0 && PidOf(current) == expectedPid) return true;
    IntPtr owner = GetWindow(current, 4);
    for (int i = 0; i < 8 && owner != IntPtr.Zero; i++) {
      if (owner == expected || (expectedPid != 0 && PidOf(owner) == expectedPid)) return true;
      owner = GetWindow(owner, 4);
    }
    return false;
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
    List<ZaalisInputRecord> batch = new List<ZaalisInputRecord>();
    batch.Add(MouseRecord(horizontal ? 0x1000u : 0x0800u, notches * 120));
    Flush(batch);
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
  // Pixels of two Signature thumbnails that differ by more than 10 grey
  // levels: 0 or 1 is a still screen (a blinking caret stays under that).
  public static int SignatureDistance(string a, string b) {
    if (a == null || b == null || a.Length != b.Length) return int.MaxValue;
    int n = 0;
    for (int i = 0; i + 1 < a.Length; i += 2) {
      int va = Convert.ToInt32(a.Substring(i, 2), 16), vb = Convert.ToInt32(b.Substring(i, 2), 16);
      if (Math.Abs(va - vb) > 10) n++;
    }
    return n;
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
$a = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:ZAALIS_COMPUTER_ACTION)) | ConvertFrom-Json
# Inside a batch, a step's result ends that step only: it is handed back to
# the batch loop instead of ending the process.
$script:Batching = $false
$script:StepResult = $null
# after (on a gesture or a batch): once the gestures succeeded, wait until the
# active window stops changing (bounded), then inspect it in this same
# process, so the model sees the effect without another call.
$script:AfterSpec = $null
if ($a.after) { $script:AfterSpec = $a.after }
function Result($obj) {
  if ($script:Batching) { $script:StepResult = $obj; throw 'zaalis-step-done' }
  if ($script:AfterSpec -and $obj.ok -eq $true) {
    $spec = $script:AfterSpec
    $script:AfterSpec = $null
    try {
      $settled = Settle ([int]$spec.max_ms)
      $look = Look $spec
      $look.settled_ms = $settled.ms
      $look.stable = $settled.stable
      $obj.after = $look
    } catch { $obj.afterError = '' + $_.Exception.Message }
  }
  [Console]::Out.Write(($obj | ConvertTo-Json -Compress -Depth 8)); exit
}
# Samples the active window every ~90 ms until three samples in a row match
# (about 200 ms of calm), or maxMs passes: an animation, a page loading or a
# dialog opening is then over, or reported as still moving.
function Settle($maxMs) {
  if ($maxMs -le 0) { $maxMs = 1500 }
  $maxMs = [Math]::Min(5000, $maxMs)
  $watch = [Diagnostics.Stopwatch]::StartNew()
  Start-Sleep -Milliseconds 60
  $previous = $null
  $calm = 0
  while ($true) {
    $shot = Capture (WindowBounds) 0
    $signature = [ZaalisInput]::Signature($shot.bitmap)
    $shot.bitmap.Dispose()
    if ($null -ne $previous -and [ZaalisInput]::SignatureDistance($previous, $signature) -le 1) { $calm++ } else { $calm = 0 }
    $previous = $signature
    if ($calm -ge 2) { return @{ms=[int]$watch.ElapsedMilliseconds;stable=$true} }
    if ($watch.ElapsedMilliseconds -ge $maxMs) { return @{ms=[int]$watch.ElapsedMilliseconds;stable=$false} }
    Start-Sleep -Milliseconds 90
  }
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
  $g.CopyFromScreen([int]$b.x, [int]$b.y, 0, 0, $bmp.Size)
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
function Ocr($png, $limit) {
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
  $recognized = & $await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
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
# observe or inspect, as an action or as the state after a gesture.
function Look($q) {
  $target = 'active_window'
  if ($q.action -eq 'observe') { $target = 'display' }
  elseif ($q.target) { $target = [string]$q.target }
  $displays = Displays
  $handle = [ZaalisInput]::GetForegroundWindow()
  if ($target -eq 'region') { $bounds = @{x=[int]$q.x;y=[int]$q.y;width=[int]$q.width;height=[int]$q.height} }
  elseif ($target -eq 'display') {
    $bounds = VirtualBounds
    if ($null -ne $q.display_index -and [int]$q.display_index -lt $displays.Count) { $bounds = $displays[[int]$q.display_index] }
  }
  else { $bounds = WindowBounds }
  $maxDim = 1600
  if ($q.max_dimension) { $maxDim = [int]$q.max_dimension }
  $shot = Capture $bounds $maxDim
  $stream = New-Object IO.MemoryStream
  $shot.bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
  $png = $stream.ToArray()
  $signature = [ZaalisInput]::Signature($shot.bitmap)
  $shot.bitmap.Dispose()
  $title = ActiveTitle
  $out = @{ok=$true;mime='image/png';target=$target;capture=$shot.capture;image_width=$shot.image_width;image_height=$shot.image_height;application=$title;displays=$displays;signature=$signature;foreground=@{hwnd=([string][int64]$handle);pid=[ZaalisInput]::PidOf($handle);title=$title}}
  if ($q.include_image -ne $false) { $out.image = [Convert]::ToBase64String($png) }
  if ($q.action -eq 'inspect') {
    $out.ocr = @()
    $out.ui = @{application=$title;focusedWindow=$title;elements=@();truncated=$false}
    if ($q.include_ocr -ne $false) { try { $out.ocr = Ocr $png 100 } catch { $out.ocrError = $_.Exception.Message } }
    if ($q.include_ui -ne $false -and $handle -ne [IntPtr]::Zero) {
      $limit = 220
      if ($q.max_elements) { $limit = [int]$q.max_elements }
      try { $out.ui = UiTree $handle $shot $limit } catch { $out.uiError = $_.Exception.Message }
    }
    try { $out.open_windows = OpenWindows } catch {}
  }
  return $out
}
function Dispatch {
if ($a.action -eq 'status' -or $a.action -eq 'request_permissions') { Result @{ok=$true; accessibility=$true; screenRecording=$true} }
if ($a.action -eq 'overlay_start' -or $a.action -eq 'overlay_stop') { Result @{ok=$true} }
if ($a.action -eq 'release_inputs') {
  # After a stop: lift what the cut gesture may have left down, and only that.
  $released = @()
  foreach ($k in @($a.keys)) {
    if (-not $k) { continue }
    $mods = New-Object 'System.Collections.Generic.List[uint16]'
    $vk = KeyCode ([string]$k).ToLower() $mods
    if ($vk -le 0) { $mods = ModifierKeys @([string]$k); if ($mods.Count -gt 0) { $vk = [int]$mods[0] } }
    if ($vk -gt 0 -and [ZaalisInput]::ReleaseKey([uint16]$vk)) { $released += [string]$k }
  }
  foreach ($b in @($a.buttons)) {
    $pair = @(0x01, 0x04)
    if ($b -eq 'right') { $pair = @(0x02, 0x10) }
    if ($b -eq 'middle') { $pair = @(0x04, 0x40) }
    if ($b -and [ZaalisInput]::ReleaseButton($pair[0], $pair[1])) { $released += ('mouse_' + $b) }
  }
  Result @{ok=$true;released=$released}
}
# Clicks and keys sent to a window run as administrator are dropped by
# Windows: say so instead of acting blind.
if (@('click','double_click','triple_click','drag','scroll','type','key','hold_key','mouse_down','mouse_up') -contains [string]$a.action) {
  if ([ZaalisInput]::ForegroundAboveUs()) { Result @{ok=$false;error='input-blocked-elevated';window=(ActiveTitle)} }
}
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
    catch { Start-Process -FilePath (Join-Path $env:WINDIR 'System32\cmd.exe') -ArgumentList @('/c','start','',$p) -WindowStyle Hidden }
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
  [ZaalisInput]::MoveTo([int]$a.x,[int]$a.y)
  Result @{ok=$true}
}
if ($a.action -eq 'click' -or $a.action -eq 'double_click' -or $a.action -eq 'triple_click') {
  GuardPoint $a.x $a.y
  $flags = MouseFlags ([string]$a.button)
  $mods = (ModifierKeys $a.modifiers).ToArray()
  [ZaalisInput]::MoveTo([int]$a.x,[int]$a.y)
  Start-Sleep -Milliseconds 40
  [ZaalisInput]::Press($mods, $false)
  $count = 1
  if ($a.action -eq 'double_click') { $count = 2 }
  if ($a.action -eq 'triple_click') { $count = 3 }
  for ($i = 0; $i -lt $count; $i++) {
    if ($i -gt 0) { Start-Sleep -Milliseconds 70 }
    [ZaalisInput]::Mouse($flags[0])
    [ZaalisInput]::Mouse($flags[1])
  }
  [ZaalisInput]::Press($mods, $true)
  Result @{ok=$true}
}
if ($a.action -eq 'drag') {
  $steps = 16
  $pause = 25
  if ($a.duration) { $pause = [Math]::Max(5, [int]([double]$a.duration * 1000 / $steps)) }
  [ZaalisInput]::MoveTo([int]$a.x,[int]$a.y)
  Start-Sleep -Milliseconds 60
  [ZaalisInput]::Mouse(0x02)
  for ($i = 1; $i -le $steps; $i++) {
    Start-Sleep -Milliseconds $pause
    [ZaalisInput]::MoveTo([int]([double]$a.x + ([double]$a.to_x - [double]$a.x) * $i / $steps), [int]([double]$a.y + ([double]$a.to_y - [double]$a.y) * $i / $steps))
  }
  Start-Sleep -Milliseconds 60
  [ZaalisInput]::Mouse(0x04)
  Result @{ok=$true}
}
if ($a.action -eq 'scroll') {
  if ($null -ne $a.x -and $null -ne $a.y) { [ZaalisInput]::MoveTo([int]$a.x,[int]$a.y); Start-Sleep -Milliseconds 40 }
  # dy > 0 goes down the page, dx > 0 to the right: the wheel's own sign is
  # the opposite for vertical scrolling.
  if ([int]$a.dy -ne 0) { [ZaalisInput]::Wheel((0 - [int]$a.dy), $false) }
  if ([int]$a.dx -ne 0) { [ZaalisInput]::Wheel([int]$a.dx, $true) }
  Result @{ok=$true}
}
if ($a.action -eq 'type') {
  # Never type into a password field, whatever the text.
  if (FocusIsPassword) { Result @{ok=$false;error='password-field'} }
  $typed = [ZaalisInput]::TypeText([string]$a.text)
  Result @{ok=$true;typed=$typed}
}
if ($a.action -eq 'key' -or $a.action -eq 'hold_key') {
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
    [ZaalisInput]::MoveTo([int]$a.x,[int]$a.y)
    Start-Sleep -Milliseconds 40
  }
  $flags = MouseFlags ([string]$a.button)
  if ($a.action -eq 'mouse_down') { [ZaalisInput]::Mouse($flags[0]) }
  else { [ZaalisInput]::Mouse($flags[1]) }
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
if ($a.action -eq 'observe' -or $a.action -eq 'inspect') { Result (Look $a) }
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
#
# The active window is checked before each gesture: if it changed to an
# unrelated application while nothing in the batch explains it (a click, Enter,
# a Win/Alt/Ctrl chord or activate_app may open another window; typing, a
# wait or scrolling may not), the batch stops instead of typing into the
# wrong window. Dialogs, menus and other windows of the same application
# always pass. expect_window is the window of the model's last capture.
function ErrorText($e) {
  $m = '' + $e.Exception.Message
  if ($e.Exception.InnerException) { $m = '' + $e.Exception.InnerException.Message }
  $i = $m.IndexOf('input-blocked')
  if ($i -ge 0) { $m = $m.Substring($i) }
  return $m
}
if ($a.action -eq 'batch') {
  $steps = @($a.actions)
  $outcomes = @()
  $okAll = $true
  $notes = @()
  $expected = [ZaalisInput]::GetForegroundWindow()
  $expectedPid = [ZaalisInput]::PidOf($expected)
  $mayChange = $false
  if ($a.expect_window -and $steps.Count -gt 0 -and [string]$steps[0].action -ne 'activate_app') {
    $want = [IntPtr][int64]([string]$a.expect_window)
    if (-not [ZaalisInput]::Related($want, [ZaalisInput]::PidOf($want), $expected)) {
      Result @{ok=$false;steps=@(@{ok=$false;error='foreground-changed';from=[ZaalisInput]::TitleOf($want);to=(ActiveTitle)})}
    }
  }
  $script:Batching = $true
  foreach ($step in $steps) {
    $a = $step
    $name = [string]$step.action
    $script:StepResult = $null
    if (@('wait','cursor_position','clipboard_read','clipboard_write','activate_app') -notcontains $name) {
      $now = [ZaalisInput]::GetForegroundWindow()
      if (-not [ZaalisInput]::Related($expected, $expectedPid, $now)) {
        if ($mayChange) {
          $notes += ('fenetre active : ' + [ZaalisInput]::TitleOf($expected) + ' -> ' + [ZaalisInput]::TitleOf($now))
          $expected = $now; $expectedPid = [ZaalisInput]::PidOf($now)
        } else {
          $outcomes += @{ok=$false;error='foreground-changed';from=[ZaalisInput]::TitleOf($expected);to=[ZaalisInput]::TitleOf($now)}
          $okAll = $false
          break
        }
      } elseif ($now -ne [IntPtr]::Zero) { $expected = $now }
      $mayChange = $false
    }
    if ($name -eq 'wait') {
      $ms = 1000
      if ($step.seconds) { $ms = [int]([double]$step.seconds * 1000) }
      Start-Sleep -Milliseconds ([Math]::Max(50, [Math]::Min(10000, $ms)))
      $script:StepResult = @{ok=$true}
    } else {
      try { Dispatch } catch { if ($null -eq $script:StepResult) { $script:StepResult = @{ok=$false;error=(ErrorText $_)} } }
    }
    $r = $script:StepResult
    if ($null -eq $r) { $r = @{ok=$false;error='no-result'} }
    $outcomes += $r
    if (-not $r.ok) { $okAll = $false; break }
    $mods = @($step.modifiers)
    $key = ([string]$step.key).ToLower()
    if (@('click','double_click','triple_click','mouse_up') -contains $name -or ($name -eq 'key' -and (@('enter','return','escape','esc','win','windows') -contains $key -or $mods -contains 'win' -or $mods -contains 'alt' -or $mods -contains 'ctrl'))) { $mayChange = $true }
    if ($name -eq 'activate_app') { $expected = [ZaalisInput]::GetForegroundWindow(); $expectedPid = [ZaalisInput]::PidOf($expected) }
    # Lets the application react before the next gesture.
    Start-Sleep -Milliseconds 60
  }
  $script:Batching = $false
  Result @{ok=$okAll;steps=$outcomes;notes=$notes}
}
try { Dispatch } catch { Result @{ok=$false;error=(ErrorText $_)} }
`;

let bridgeFile = null;

// The bridge is longer than a Windows command line allows (32 767
// characters), so it runs from a file in the user's temp folder, named after
// its content: every run of the same version shares it and nothing piles up.
// UTF-8 with a BOM: without it PowerShell 5.1 reads the file in the ANSI code
// page and mangles every accent. The content is checked before each run and
// rewritten (atomically, for a second server running at the same time) if
// anything changed it.
function bridgeScriptFile() {
  const content = '\uFEFF' + BRIDGE_SCRIPT;
  if (!bridgeFile) {
    const hash = crypto.createHash('sha256').update(BRIDGE_SCRIPT).digest('hex').slice(0, 16);
    bridgeFile = path.join(os.tmpdir(), `zaalis-computer-${hash}.ps1`);
  }
  let current = null;
  try { current = fs.readFileSync(bridgeFile, 'utf8'); } catch {}
  if (current !== content) {
    const partial = `${bridgeFile}.${process.pid}.tmp`;
    fs.writeFileSync(partial, content, 'utf8');
    fs.renameSync(partial, bridgeFile);
  }
  return bridgeFile;
}

// A batch or a held key legitimately takes longer than one gesture.
function timeoutFor(action) {
  const seconds = (step) => (step && ['wait', 'hold_key'].includes(step.action) ? Number(step.seconds) || 1 : 0);
  if (action && action.action === 'batch' && Array.isArray(action.actions)) {
    const total = action.actions.reduce((sum, step) => sum + seconds(step) * 1000 + 2500, 25000);
    return Math.min(85000, total);
  }
  return Math.min(85000, 25000 + seconds(action) * 1000);
}

// The engine for one call: the native one (zaalis-computerd, lot 3) for the
// actions it carries, unless asked otherwise (options.engine, then
// ZAALIS_COMPUTER_ENGINE), missing, or crashing too often; else PowerShell.
function nativeFor(action, options) {
  const wanted = (options && options.engine) || process.env.ZAALIS_COMPUTER_ENGINE || 'native';
  return wanted !== 'powershell' && computerd.supports(action) && computerd.available() && computerd.healthy();
}

// `options.signal`: a stop cuts the action at once (the PowerShell process is
// killed, or the native engine is told to cancel), which cuts a batch or a
// held key short (AutomationManager then releases what it held).
async function call(action, overlayConfig, options = {}) {
  if (process.platform !== 'win32') return { ok: false, error: 'unsupported-platform' };
  if (action && action.action === 'overlay_start') return startOverlay(overlayConfig || {});
  if (action && action.action === 'overlay_stop') { stopOverlay(); stopAnnotator(); return { ok: true }; }
  if (action && action.action === 'annotate') return annotate(action);
  if (nativeFor(action, options)) {
    const result = await computerd.request(action, { signal: options && options.signal, timeout: timeoutFor(action) });
    // A crash: a read is asked again of PowerShell, a gesture is not (it may
    // already have happened): the model is told to look again.
    if (!(result && result.crashed)) return result;
    if (!computerd.READ_ONLY.has(action.action)) return { ok: false, error: 'computerd-exited: the native desktop engine stopped during this action; inspect before retrying' };
  }
  return callPowerShell(action, options);
}

function callPowerShell(action, options = {}) {
  const signal = options && options.signal;
  if (signal && signal.aborted) return Promise.resolve({ ok: false, error: 'stopped' });
  const payload = Buffer.from(JSON.stringify(action || {}), 'utf8').toString('base64');
  let file;
  try { file = bridgeScriptFile(); } catch (error) { return Promise.resolve({ ok: false, error: `windows-computer-script: ${error.message}` }); }
  const timeout = timeoutFor(action);
  return new Promise((resolve) => {
    let aborted = false;
    const child = execFile('powershell.exe', ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', file], {
      env: { ...process.env, ZAALIS_COMPUTER_ACTION: payload },
      timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (signal) signal.removeEventListener('abort', abort);
      if (aborted) return resolve({ ok: false, error: 'stopped' });
      // A timeout kills PowerShell: say so, instead of the whole command line Node puts in its message.
      if (error && error.killed) return resolve({ ok: false, error: `timeout: the desktop did not answer within ${Math.round(timeout / 1000)} s; inspect again before retrying` });
      if (error) return resolve({ ok: false, error: (stderr || error.message || 'windows-computer-failed').slice(0, 1000) });
      try { resolve(JSON.parse(String(stdout || '').trim())); }
      catch { resolve({ ok: false, error: 'windows-computer-invalid-response' }); }
    });
    function abort() { aborted = true; try { child.kill(); } catch {} }
    if (signal) signal.addEventListener('abort', abort, { once: true });
  });
}

// Même forme que `createLinuxComputerAction` : le serveur fournit son port et le
// secret d'arrêt une seule fois, et obtient un gestionnaire d'action utilisable
// tel quel par AutomationManager.
function createWindowsComputerAction({ port, secret }) {
  return function windowsComputerAction(action, options) { return call(action, { port, secret }, options); };
}

module.exports = { call, createWindowsComputerAction, timeoutFor, BRIDGE_SCRIPT, ANNOTATE_SCRIPT, stopAnnotator };
