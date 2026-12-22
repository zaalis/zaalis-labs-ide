'use strict';

// PowerShell: the halo and the cursor shown while the assistant drives the PC.
// Windows PowerShell 5.1 syntax only: one `??` or `?.` breaks every action.
const OVERLAY_SCRIPT = String.raw`
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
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
      <TextBlock Grid.Column="1" Margin="12,0,12,0" VerticalAlignment="Center" Foreground="#F4ECFF" FontSize="12" FontWeight="SemiBold" TextTrimming="CharacterEllipsis" x:Name="Label" Text="L'IA travaille sur ce PC"/>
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
  try { [ZaalisOverlayNative]::HideFromCapture($source.Handle, $build) } catch {}
})
$dock.FindName('Stop').add_Click({
  try {
    $uri = "http://127.0.0.1:$($env:ZAALIS_OVERLAY_PORT)/api/automation/stop-bridge"
    Invoke-RestMethod -Method Post -Uri $uri -Headers @{ 'x-zaalis-computer' = $env:ZAALIS_OVERLAY_SECRET } -TimeoutSec 8 | Out-Null
    $app.Shutdown()
  } catch {
    # The AI may still be working: the button stays until the stop is done.
    $dock.FindName('Label').Text = 'Arr' + [char]0xEA + 't sans r' + [char]0xE9 + 'ponse, recliquez'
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
$app.Run() | Out-Null
`;

module.exports = { OVERLAY_SCRIPT };
