Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

# Win32 helper to trigger Windows native Voice Typing (Win + H) cleanly into the focused input box
$nativeCode = @"
using System;
using System.Runtime.InteropServices;

public static class JiqicatNativeInput {
    [DllImport("user32.dll")]
    private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    private const byte VK_LWIN  = 0x5B;
    private const byte VK_H     = 0x48;
    private const byte VK_SHIFT = 0x10;
    private const byte VK_CTRL  = 0x11;
    private const byte VK_MENU  = 0x12;
    private const uint KEYEVENTF_KEYUP = 0x0002;

    public static void TriggerWinH() {
        keybd_event(VK_SHIFT, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_CTRL,  0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_MENU,  0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_LWIN,  0, 0,               UIntPtr.Zero);
        keybd_event(VK_H,     0, 0,               UIntPtr.Zero);
        keybd_event(VK_H,     0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_LWIN,  0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }
}
"@
try {
  Add-Type -TypeDefinition $nativeCode -ErrorAction SilentlyContinue
} catch {}

$BaseUrl   = $env:JIQICAT_WORD_BASE_URL
$Token     = $env:JIQICAT_WORD_TOKEN
$AssetsDir = $env:JIQICAT_WORD_ASSETS_DIR

if (-not $BaseUrl) { exit 1 }
$BaseUrl = $BaseUrl.TrimEnd('/')

$StateUrl    = "$BaseUrl/api/state"
$ChatUrl     = "$BaseUrl/api/chat"
$ConfigUrl   = "$BaseUrl/api/config"
$ResetUrl    = "$BaseUrl/api/conversations/new"
$BindUrl     = "$BaseUrl/api/conversations/bind"
$RefreshUrl  = "$BaseUrl/api/word/refresh"

# --- HTTP helpers (fast loopback, UTF-8) ---
function Invoke-DaemonGet([string]$Url) {
  $wc = New-Object System.Net.WebClient
  $wc.Encoding = [System.Text.Encoding]::UTF8
  if ($Token) { $wc.Headers.Add('x-sidecar-token', $Token) }
  try {
    $raw = $wc.DownloadString($Url)
    return ($raw | ConvertFrom-Json)
  } finally {
    $wc.Dispose()
  }
}

function Invoke-DaemonPost([string]$Url, [hashtable]$Payload) {
  $wc = New-Object System.Net.WebClient
  $wc.Encoding = [System.Text.Encoding]::UTF8
  $wc.Headers.Add('Content-Type', 'application/json; charset=utf-8')
  if ($Token) { $wc.Headers.Add('x-sidecar-token', $Token) }
  try {
    $json = ($Payload | ConvertTo-Json -Compress -Depth 6)
    $resp = $wc.UploadString($Url, 'POST', $json)
    try { return ($resp | ConvertFrom-Json) } catch { return $null }
  } catch {
    return $null
  } finally {
    $wc.Dispose()
  }
}

# --- Cat Avatar Cache ---
$script:CatOrder = @('neon', 'hydrogen', 'carbon', 'argon')
$script:CatMeta = @{
  neon     = @{ name = '氖氖猫'; role = '跟随原对话模型'; ring = '#818CF8'; model = 'inherit' }
  hydrogen = @{ name = '氢氢猫'; role = '极速轻骑'; ring = '#38BDF8'; model = 'flash_lite' }
  carbon   = @{ name = '碳碳猫'; role = '深度架构'; ring = '#A855F7'; model = 'pro' }
  argon    = @{ name = '氩氩猫'; role = '严谨审校'; ring = '#6366F1'; model = 'flash' }
}

$script:BitmapCache = @{}
function Get-CatBitmap([string]$CatId) {
  $id = if ($script:CatOrder -contains $CatId) { $CatId } else { 'neon' }
  if ($script:BitmapCache.ContainsKey($id)) { return $script:BitmapCache[$id] }
  $filePath = Join-Path $AssetsDir ("mini_" + $id + ".png")
  if (-not (Test-Path $filePath)) { return $null }
  try {
    $bmp = New-Object System.Windows.Media.Imaging.BitmapImage
    $bmp.BeginInit()
    $bmp.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
    $bmp.UriSource = New-Object System.Uri($filePath)
    $bmp.EndInit()
    $bmp.Freeze()
    $script:BitmapCache[$id] = $bmp
    return $bmp
  } catch {
    return $null
  }
}

function New-Brush([string]$Hex) {
  return (New-Object System.Windows.Media.BrushConverter).ConvertFromString($Hex)
}

function New-Color([string]$Hex) {
  return [System.Windows.Media.ColorConverter]::ConvertFromString($Hex)
}

# --- Window 1: Main Floating Word Writing Input Bar ---
[xml]$barXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="极其猫 Word 写作助手"
        Width="526"
        SizeToContent="Height"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize">
  <Window.Resources>
    <Style x:Key="PillBtn" TargetType="Button">
      <Setter Property="Background" Value="#1B2340"/>
      <Setter Property="Foreground" Value="#CBD5E1"/>
      <Setter Property="BorderBrush" Value="#3A818CF8"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Padding" Value="9,4"/>
      <Setter Property="FontFamily" Value="Segoe UI, Microsoft YaHei UI"/>
      <Setter Property="FontSize" Value="11"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}"
                    BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}"
                    CornerRadius="10" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#323F6B"/>
                <Setter TargetName="bd" Property="BorderBrush" Value="#99818CF8"/>
                <Setter Property="Foreground" Value="#FFFFFF"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#4338CA"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="bd" Property="Opacity" Value="0.45"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <Style x:Key="IconBtn" TargetType="Button">
      <Setter Property="Background" Value="#18203A"/>
      <Setter Property="Foreground" Value="#CBD5E1"/>
      <Setter Property="BorderBrush" Value="#2AFFFFFF"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Width" Value="26"/>
      <Setter Property="Height" Value="26"/>
      <Setter Property="FontFamily" Value="Segoe UI, Microsoft YaHei UI"/>
      <Setter Property="FontSize" Value="11.5"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}"
                    BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}"
                    CornerRadius="13">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#2E3A63"/>
                <Setter TargetName="bd" Property="BorderBrush" Value="#88818CF8"/>
                <Setter Property="Foreground" Value="#FFFFFF"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>

    <Style x:Key="SendBtn" TargetType="Button">
      <Setter Property="Foreground" Value="#FFFFFF"/>
      <Setter Property="FontFamily" Value="Segoe UI, Microsoft YaHei UI"/>
      <Setter Property="FontSize" Value="12"/>
      <Setter Property="FontWeight" Value="Bold"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Padding" Value="14,7"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="12" Padding="{TemplateBinding Padding}">
              <Border.Background>
                <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">
                  <GradientStop Color="#818CF8" Offset="0"/>
                  <GradientStop Color="#EC4899" Offset="1"/>
                </LinearGradientBrush>
              </Border.Background>
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.92"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="bd" Property="Opacity" Value="0.4"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Border Name="OuterCard" Margin="10" CornerRadius="20" BorderThickness="1.4" BorderBrush="#77818CF8">
    <Border.Background>
      <LinearGradientBrush StartPoint="0,0" EndPoint="1,1">
        <GradientStop Color="#F40B1022" Offset="0"/>
        <GradientStop Color="#F4121630" Offset="0.6"/>
        <GradientStop Color="#F417132D" Offset="1"/>
      </LinearGradientBrush>
    </Border.Background>
    <Border.Effect>
      <DropShadowEffect Color="#6366F1" BlurRadius="22" ShadowDepth="2" Opacity="0.45"/>
    </Border.Effect>

    <StackPanel Margin="13,11,13,11">
      <!-- Row 1: Header + Live AI Activity Ticker (Draggable) -->
      <Grid Name="DragHeader" Background="Transparent" Cursor="SizeAll">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>

        <!-- Cat Avatar with Glow Ring -->
        <Grid Grid.Column="0" Width="50" Height="50" Margin="0,0,10,0" Cursor="Hand" Name="BarAvatarWrap"
              ToolTip="点击收起为迷你猫头 / 右键切换极其猫">
          <Border Name="BarCatRing" Width="48" Height="48" CornerRadius="24"
                  BorderThickness="2.4" BorderBrush="#818CF8" Background="#FF0D1326">
            <Border.Effect>
              <DropShadowEffect Color="#818CF8" BlurRadius="12" ShadowDepth="0" Opacity="0.85"/>
            </Border.Effect>
            <Image Name="BarCatImg" Width="42" Height="42" Stretch="UniformToFill"
                   RenderOptions.BitmapScalingMode="HighQuality">
              <Image.Clip>
                <EllipseGeometry Center="21,21" RadiusX="21" RadiusY="21"/>
              </Image.Clip>
            </Image>
          </Border>
          <Ellipse Name="BarStatusDot" Width="12" Height="12" HorizontalAlignment="Right" VerticalAlignment="Bottom"
                   Margin="0,0,1,1" Fill="#818CF8" Stroke="#0B1022" StrokeThickness="2"/>
        </Grid>

        <!-- Live Word & Antigravity Conversation Binding + AI Status -->
        <StackPanel Grid.Column="1" VerticalAlignment="Center" Margin="0,0,8,0">
          <DockPanel LastChildFill="False">
            <TextBlock Name="CatTitleText" Text="氖氖猫 · 拓展窗" Foreground="#F8FAFC"
                       FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="12" FontWeight="Bold"
                       VerticalAlignment="Center" Margin="0,0,6,0"/>
            <Border Name="WordBadge" CornerRadius="8" Padding="6,2" Background="#221E293B"
                    BorderBrush="#4494A3B8" BorderThickness="1" VerticalAlignment="Center">
              <TextBlock Name="WordBadgeText" Text="⚪ 检测 Word 中..." Foreground="#CBD5E1"
                         FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="10.5" FontWeight="SemiBold"
                         TextTrimming="CharacterEllipsis" MaxWidth="195"/>
            </Border>
          </DockPanel>

          <!-- Clickable Antigravity Conversation Binding Pill -->
          <Button Name="BtnConvBind" Margin="0,4,0,0" HorizontalAlignment="Stretch" HorizontalContentAlignment="Left"
                  Style="{StaticResource PillBtn}" Padding="8,2.5" FontSize="10.5"
                  Background="#1A2444" BorderBrush="#55A855F7" Foreground="#E9D5FF"
                  ToolTip="点击切换绑定的 Antigravity 项目会话（可直接调用项目内全部文件与数据库）">
            <TextBlock Name="ConvBindText" Text="🔗 自动跟随项目会话 · 检测中... ▾"
                       TextTrimming="CharacterEllipsis" MaxWidth="295"/>
          </Button>

          <!-- Prominent Live AI Action Line -->
          <Border Name="ActivityStrip" Margin="0,4,0,0" CornerRadius="9" Padding="8,4"
                  Background="#22818CF8" BorderBrush="#44818CF8" BorderThickness="1">
            <Grid>
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="Auto"/>
              </Grid.ColumnDefinitions>
              <TextBlock Name="LiveActionText" Grid.Column="0"
                         Text="🐾 待命中 · 选中 Word 文字或直接语音输入"
                         Foreground="#E2E8F0" FontFamily="Segoe UI, Microsoft YaHei UI"
                         FontSize="11.5" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
              <TextBlock Name="LiveTimerText" Grid.Column="1" Text="" Margin="6,0,0,0"
                         Foreground="#F472B6" FontFamily="Cascadia Code, Consolas"
                         FontSize="10.5" FontWeight="Bold" VerticalAlignment="Center"/>
            </Grid>
          </Border>
        </StackPanel>

        <!-- Top-Right Micro Controls -->
        <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Top">
          <Button Name="BtnSwitchCat" Style="{StaticResource IconBtn}" Content="🐱" Margin="0,0,4,0"
                  ToolTip="切换执勤极其猫 (氖/氢/碳/氩)"/>
          <Button Name="BtnToggleDrawer" Style="{StaticResource IconBtn}" Content="▾" Margin="0,0,4,0"
                  ToolTip="展开/收起 AI 实时动态与回复详情"/>
          <Button Name="BtnCollapse" Style="{StaticResource IconBtn}" Content="−" Margin="0,0,4,0"
                  ToolTip="收起为悬浮猫头球"/>
          <Button Name="BtnClose" Style="{StaticResource IconBtn}" Content="✕"
                  ToolTip="关闭悬浮写作条"/>
        </StackPanel>
      </Grid>

      <!-- Row 2: Input Capsule (Text + Voice + Send) -->
      <Border Name="InputBorder" Margin="0,9,0,0" CornerRadius="14"
              Background="#E811182E" BorderBrush="#55818CF8" BorderThickness="1.2" Padding="8,6">
        <Grid>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>

          <Grid Grid.Column="0" VerticalAlignment="Center" Margin="2,0,6,0">
            <TextBlock Name="PlaceholderText"
                       Text="告诉极其猫怎么改 Word...（Enter 发送 · Shift+Enter 换行 · 点右侧🎙️语音输入）"
                       Foreground="#64748B" FontFamily="Segoe UI, Microsoft YaHei UI"
                       FontSize="12" VerticalAlignment="Center" IsHitTestVisible="False"
                       TextTrimming="CharacterEllipsis"/>
            <TextBox Name="InputBox"
                     Background="Transparent" BorderThickness="0"
                     Foreground="#F8FAFC" CaretBrush="#EC4899" SelectionBrush="#66818CF8"
                     FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="12.5"
                     AcceptsReturn="True" TextWrapping="Wrap"
                     MinHeight="24" MaxHeight="82"
                     VerticalScrollBarVisibility="Auto" VerticalContentAlignment="Center"/>
          </Grid>

          <!-- Voice Dictation Button -->
          <Button Name="BtnVoice" Grid.Column="1" Margin="0,0,6,0" Width="34" Height="34"
                  Style="{StaticResource IconBtn}" Content="🎙️" FontSize="14"
                  ToolTip="开启/关闭 Windows 语音听写 (Win+H)，说完按 Enter 发送"/>

          <!-- Send Button -->
          <Button Name="BtnSend" Grid.Column="2" Style="{StaticResource SendBtn}" Content="发送"/>
        </Grid>
      </Border>

      <!-- Row 3: Quick Action Chips + Track Changes Toggle -->
      <Grid Margin="0,8,0,0">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <StackPanel Grid.Column="0" Orientation="Horizontal">
          <Button Name="QuickPolish" Style="{StaticResource PillBtn}" Content="✨ 润色" Margin="0,0,5,0"/>
          <Button Name="QuickContinue" Style="{StaticResource PillBtn}" Content="📝 续写" Margin="0,0,5,0"/>
          <Button Name="QuickComment" Style="{StaticResource PillBtn}" Content="💬 批注审阅" Margin="0,0,5,0"/>
          <Button Name="QuickTrim" Style="{StaticResource PillBtn}" Content="✂️ 精简"/>
        </StackPanel>
        <Button Name="BtnTrackToggle" Grid.Column="1" Style="{StaticResource PillBtn}"
                Content="🛡️ 修订: 开" Background="#2234D399" Foreground="#6EE7B7" BorderBrush="#6634D399"
                ToolTip="开启时 AI 对 Word 的改动会以修订模式显示，方便一键接受或拒绝"/>
      </Grid>

      <!-- Row 4: Expandable Live AI Activity & Reply Drawer -->
      <Border Name="DrawerPanel" Visibility="Collapsed" Margin="0,9,0,0" CornerRadius="13"
              Background="#CC0B1020" BorderBrush="#33818CF8" BorderThickness="1" Padding="10">
        <StackPanel>
          <DockPanel Margin="0,0,0,6">
            <TextBlock Text="📡 AI 实时执行轨迹" Foreground="#A5B4FC"
                       FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="11" FontWeight="Bold"/>
            <StackPanel Orientation="Horizontal" HorizontalAlignment="Right">
              <Button Name="BtnRefreshWord" Style="{StaticResource PillBtn}" Content="🔄 刷新Word" Padding="7,2" FontSize="10.5" Margin="0,0,5,0"/>
              <Button Name="BtnNewChat" Style="{StaticResource PillBtn}" Content="✨ 新对话" Padding="7,2" FontSize="10.5"/>
            </StackPanel>
          </DockPanel>

          <ScrollViewer MaxHeight="110" VerticalScrollBarVisibility="Auto">
            <StackPanel Name="TimelineStack"/>
          </ScrollViewer>

          <Border Name="ReplyBoxWrap" Visibility="Collapsed" Margin="0,7,0,0" CornerRadius="9"
                  Background="#191F38" BorderBrush="#3334D399" BorderThickness="1" Padding="8,6">
            <StackPanel>
              <TextBlock Text="🐾 极其猫最新说明" Foreground="#6EE7B7"
                         FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="10.5" FontWeight="Bold" Margin="0,0,0,3"/>
              <TextBox Name="ReplyTextBox" IsReadOnly="True" Background="Transparent" BorderThickness="0"
                       Foreground="#E2E8F0" FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="11.5"
                       TextWrapping="Wrap" MaxHeight="90" VerticalScrollBarVisibility="Auto"/>
            </StackPanel>
          </Border>
        </StackPanel>
      </Border>
    </StackPanel>
  </Border>
</Window>
"@

$barReader = New-Object System.Xml.XmlNodeReader $barXaml
$barWin = [Windows.Markup.XamlReader]::Load($barReader)

$OuterCard       = $barWin.FindName('OuterCard')
$CardGlow        = $OuterCard.Effect
$DragHeader      = $barWin.FindName('DragHeader')
$BarAvatarWrap   = $barWin.FindName('BarAvatarWrap')
$BarCatRing      = $barWin.FindName('BarCatRing')
$BarCatGlow      = $BarCatRing.Effect
$BarCatImg       = $barWin.FindName('BarCatImg')
$BarStatusDot    = $barWin.FindName('BarStatusDot')
$CatTitleText    = $barWin.FindName('CatTitleText')
$WordBadge       = $barWin.FindName('WordBadge')
$WordBadgeText   = $barWin.FindName('WordBadgeText')
$BtnConvBind     = $barWin.FindName('BtnConvBind')
$ConvBindText    = $barWin.FindName('ConvBindText')
$ActivityStrip   = $barWin.FindName('ActivityStrip')
$LiveActionText  = $barWin.FindName('LiveActionText')
$LiveTimerText   = $barWin.FindName('LiveTimerText')
$BtnSwitchCat    = $barWin.FindName('BtnSwitchCat')
$BtnToggleDrawer = $barWin.FindName('BtnToggleDrawer')
$BtnCollapse     = $barWin.FindName('BtnCollapse')
$BtnClose        = $barWin.FindName('BtnClose')
$InputBorder     = $barWin.FindName('InputBorder')
$PlaceholderText = $barWin.FindName('PlaceholderText')
$InputBox        = $barWin.FindName('InputBox')
$BtnVoice        = $barWin.FindName('BtnVoice')
$BtnSend         = $barWin.FindName('BtnSend')
$QuickPolish     = $barWin.FindName('QuickPolish')
$QuickContinue   = $barWin.FindName('QuickContinue')
$QuickComment    = $barWin.FindName('QuickComment')
$QuickTrim       = $barWin.FindName('QuickTrim')
$BtnTrackToggle  = $barWin.FindName('BtnTrackToggle')
$DrawerPanel     = $barWin.FindName('DrawerPanel')
$TimelineStack   = $barWin.FindName('TimelineStack')
$ReplyBoxWrap    = $barWin.FindName('ReplyBoxWrap')
$ReplyTextBox    = $barWin.FindName('ReplyTextBox')
$BtnRefreshWord  = $barWin.FindName('BtnRefreshWord')
$BtnNewChat      = $barWin.FindName('BtnNewChat')

# --- Window 2: Collapsed Cute Cat-Head Mini Ball ---
[xml]$ballXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="极其猫 Word 悬浮球"
        Width="126" Height="116"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize">
  <Grid Margin="6">
    <Grid.RowDefinitions>
      <RowDefinition Height="Auto"/>
      <RowDefinition Height="Auto"/>
    </Grid.RowDefinitions>

    <Grid Grid.Row="0" Width="76" Height="76" HorizontalAlignment="Center" Cursor="Hand" Name="BallAvatarWrap"
          ToolTip="点击展开极其猫 Word 悬浮输入框">
      <Border Name="BallRing" Width="74" Height="74" CornerRadius="37"
              BorderThickness="3" BorderBrush="#818CF8" Background="#EE0D1326">
        <Border.Effect>
          <DropShadowEffect Color="#818CF8" BlurRadius="15" ShadowDepth="0" Opacity="0.85"/>
        </Border.Effect>
        <Image Name="BallCatImg" Width="66" Height="66" Stretch="UniformToFill"
               RenderOptions.BitmapScalingMode="HighQuality">
          <Image.Clip>
            <EllipseGeometry Center="33,33" RadiusX="33" RadiusY="33"/>
          </Image.Clip>
        </Image>
      </Border>
      <Ellipse Name="BallStatusDot" Width="14" Height="14" HorizontalAlignment="Right" VerticalAlignment="Top"
               Margin="0,3,3,0" Fill="#818CF8" Stroke="#0B1022" StrokeThickness="2.4"/>
    </Grid>

    <Border Grid.Row="1" Name="BallBadge" Margin="0,-6,0,0" Padding="8,3"
            CornerRadius="10" Background="#EE0C1224" BorderBrush="#66818CF8" BorderThickness="1.2"
            HorizontalAlignment="Center" Cursor="Hand">
      <Border.Effect>
        <DropShadowEffect Color="#000000" BlurRadius="8" ShadowDepth="2" Opacity="0.55"/>
      </Border.Effect>
      <TextBlock Name="BallBadgeText" Text="🐾 Word助手" Foreground="#F1F5F9"
                 FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="10.5" FontWeight="SemiBold"/>
    </Border>
  </Grid>
</Window>
"@

$ballReader = New-Object System.Xml.XmlNodeReader $ballXaml
$ballWin = [Windows.Markup.XamlReader]::Load($ballReader)

$BallAvatarWrap = $ballWin.FindName('BallAvatarWrap')
$BallRing       = $ballWin.FindName('BallRing')
$BallGlow       = $BallRing.Effect
$BallCatImg     = $ballWin.FindName('BallCatImg')
$BallStatusDot  = $ballWin.FindName('BallStatusDot')
$BallBadge      = $ballWin.FindName('BallBadge')
$BallBadgeText  = $ballWin.FindName('BallBadgeText')

# Initial positions: bottom-center of work area
$wa = [System.Windows.SystemParameters]::WorkArea
$barWin.Left = [Math]::Max($wa.Left + 16, $wa.Left + ($wa.Width - $barWin.Width) / 2)
$barWin.Top  = [Math]::Max($wa.Top + 16, $wa.Bottom - 210)
$ballWin.Left = [Math]::Max($wa.Left + 16, $wa.Right - 142)
$ballWin.Top  = [Math]::Max($wa.Top + 16, $wa.Bottom - 142)

$script:ActiveCat = 'neon'
$script:TrackChanges = $true
$script:DrawerOpen = $false
$script:IsVoiceActive = $false
$script:InFlight = $false
$script:LastTimelineDigest = ''
$script:PulsePhase = 0
$script:FailCount = 0
$script:LatestConversations = @()
$script:CurrentBindMode = 'auto'
$script:CurrentBoundId = ''

function Apply-CatVisual([string]$CatId) {
  $id = if ($script:CatOrder -contains $CatId) { $CatId } else { 'neon' }
  $script:ActiveCat = $id
  $meta = $script:CatMeta[$id]
  $bmp = Get-CatBitmap $id
  if ($bmp) {
    $BarCatImg.Source = $bmp
    $BallCatImg.Source = $bmp
  }
  $CatTitleText.Text = "$($meta.name) · 拓展窗"
}

Apply-CatVisual 'neon'

function Update-TrackButtonUI {
  if ($script:TrackChanges) {
    $BtnTrackToggle.Content = '🛡️ 修订: 开'
    $BtnTrackToggle.Background = New-Brush '#2234D399'
    $BtnTrackToggle.Foreground = New-Brush '#6EE7B7'
    $BtnTrackToggle.BorderBrush = New-Brush '#6634D399'
  } else {
    $BtnTrackToggle.Content = '📝 修订: 关'
    $BtnTrackToggle.Background = New-Brush '#1B2340'
    $BtnTrackToggle.Foreground = New-Brush '#94A3B8'
    $BtnTrackToggle.BorderBrush = New-Brush '#33FFFFFF'
  }
}

function Set-VoiceVisual([bool]$Active) {
  $script:IsVoiceActive = $Active
  if ($Active) {
    $BtnVoice.Content = '🔴'
    $BtnVoice.Background = New-Brush '#44F59E0B'
    $BtnVoice.BorderBrush = New-Brush '#FFFBBF24'
    $InputBorder.BorderBrush = New-Brush '#FFFBBF24'
    if (-not $script:InFlight) {
      $LiveActionText.Text = '🎙️ 语音输入已激活！直接说话，说完按 Enter 发送'
    }
  } else {
    $BtnVoice.Content = '🎙️'
    $BtnVoice.Background = New-Brush '#18203A'
    $BtnVoice.BorderBrush = New-Brush '#2AFFFFFF'
    $InputBorder.BorderBrush = New-Brush '#55818CF8'
  }
}

function Send-PromptToDaemon([string]$Text) {
  $trimmed = if ($Text) { $Text.Trim() } else { '' }
  if (-not $trimmed) { return }
  if ($script:InFlight) { return }

  Set-VoiceVisual $false
  $InputBox.Text = ''
  $script:InFlight = $true
  $BtnSend.IsEnabled = $false
  $LiveActionText.Text = '🚀 正在发送给极其猫处理...'
  $LiveTimerText.Text = '0s'

  $res = Invoke-DaemonPost $ChatUrl @{
    prompt       = $trimmed
    trackChanges = $script:TrackChanges
  }
  if ($res -and $res.ok -eq $false) {
    $script:InFlight = $false
    $BtnSend.IsEnabled = $true
    $LiveActionText.Text = "⚠️ $($res.error)"
  }
}

function Switch-ToBallMode {
  $waNow = [System.Windows.SystemParameters]::WorkArea
  $ballWin.Left = [Math]::Min($waNow.Right - $ballWin.Width - 10, [Math]::Max($waNow.Left + 10, $barWin.Left))
  $ballWin.Top  = [Math]::Min($waNow.Bottom - $ballWin.Height - 10, [Math]::Max($waNow.Top + 10, $barWin.Top))
  $barWin.Hide()
  $ballWin.Show()
}

function Switch-ToBarMode {
  $waNow = [System.Windows.SystemParameters]::WorkArea
  $targetLeft = $ballWin.Left - ($barWin.Width / 2) + 50
  if ($targetLeft -lt $waNow.Left + 10) { $targetLeft = $waNow.Left + 10 }
  if ($targetLeft + $barWin.Width -gt $waNow.Right - 10) { $targetLeft = $waNow.Right - $barWin.Width - 10 }
  $targetTop = $ballWin.Top - 40
  if ($targetTop -lt $waNow.Top + 10) { $targetTop = $waNow.Top + 10 }
  if ($targetTop + 200 -gt $waNow.Bottom - 10) { $targetTop = $waNow.Bottom - 210 }
  $barWin.Left = $targetLeft
  $barWin.Top  = $targetTop
  $ballWin.Hide()
  $barWin.Show()
  $barWin.Activate() | Out-Null
  $InputBox.Focus() | Out-Null
}

function Build-ContextMenu {
  $menu = New-Object System.Windows.Controls.ContextMenu

  foreach ($cid in $script:CatOrder) {
    $meta = $script:CatMeta[$cid]
    $mi = New-Object System.Windows.Controls.MenuItem
    $mi.Header = "🐱 切换为 $($meta.name) ($($meta.role))"
    $captured = $cid
    $mi.Add_Click({
      $m = $script:CatMeta[$captured]
      Apply-CatVisual $captured
      Invoke-DaemonPost $ConfigUrl @{ activeCat = $captured; aiModel = $m.model } | Out-Null
    }.GetNewClosure())
    $menu.Items.Add($mi) | Out-Null
  }

  $menu.Items.Add((New-Object System.Windows.Controls.Separator)) | Out-Null

  $miReset = New-Object System.Windows.Controls.MenuItem
  $miReset.Header = '✨ 开启全新写作对话'
  $miReset.Add_Click({ Invoke-DaemonPost $ResetUrl @{} | Out-Null })
  $menu.Items.Add($miReset) | Out-Null

  $miQuit = New-Object System.Windows.Controls.MenuItem
  $miQuit.Header = '✕ 关闭极其猫悬浮条'
  $miQuit.Add_Click({
    Invoke-DaemonPost $ConfigUrl @{ widgetEnabled = $false } | Out-Null
    $ballWin.Close()
    $barWin.Close()
    [System.Windows.Application]::Current.Shutdown()
  })
  $menu.Items.Add($miQuit) | Out-Null

  return $menu
}

$barWin.ContextMenu = Build-ContextMenu
$ballWin.ContextMenu = Build-ContextMenu

# --- Dragging for Bar Header ---
$DragHeader.Add_MouseLeftButtonDown({
  param($s, $e)
  if ($e.OriginalSource -is [System.Windows.Controls.Button]) { return }
  try { $barWin.DragMove() } catch {}
})

# --- Avatar click in Bar collapses to Mini Ball ---
$BarAvatarWrap.Add_MouseLeftButtonUp({
  param($s, $e)
  $e.Handled = $true
  Switch-ToBallMode
})

# --- Ball Drag vs Click ---
$script:BallDragStart = $null
$script:BallDragged = $false
$ballWin.Add_MouseLeftButtonDown({
  param($s, $e)
  $script:BallDragStart = [System.Windows.Input.Mouse]::GetPosition($ballWin)
  $script:BallDragged = $false
  try { $ballWin.DragMove() } catch {}
})
$ballWin.Add_MouseLeftButtonUp({
  param($s, $e)
  if ($null -ne $script:BallDragStart) {
    $cur = [System.Windows.Input.Mouse]::GetPosition($ballWin)
    $dx = [Math]::Abs($cur.X - $script:BallDragStart.X)
    $dy = [Math]::Abs($cur.Y - $script:BallDragStart.Y)
    if ($dx -lt 5 -and $dy -lt 5) {
      Switch-ToBarMode
    }
  }
})

# --- Input Box UX ---
$InputBox.Add_TextChanged({
  if ([string]::IsNullOrEmpty($InputBox.Text)) {
    $PlaceholderText.Visibility = 'Visible'
  } else {
    $PlaceholderText.Visibility = 'Collapsed'
  }
})

$InputBox.Add_GotFocus({
  if (-not $script:IsVoiceActive) {
    $InputBorder.BorderBrush = New-Brush '#AA818CF8'
  }
})
$InputBox.Add_LostFocus({
  if (-not $script:IsVoiceActive) {
    $InputBorder.BorderBrush = New-Brush '#55818CF8'
  }
})

$InputBox.Add_PreviewKeyDown({
  param($s, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::Enter) {
    $shiftDown = ([System.Windows.Input.Keyboard]::Modifiers -band [System.Windows.Input.ModifierKeys]::Shift) -ne 0
    if (-not $shiftDown) {
      $e.Handled = $true
      Send-PromptToDaemon $InputBox.Text
    }
  } elseif ($e.Key -eq [System.Windows.Input.Key]::Escape) {
    $e.Handled = $true
    Set-VoiceVisual $false
    if ($script:DrawerOpen) {
      $script:DrawerOpen = $false
      $DrawerPanel.Visibility = 'Collapsed'
      $BtnToggleDrawer.Content = '▾'
    }
  }
})

# --- Voice Button: Focus InputBox & invoke Windows Native Voice Typing (Win + H) ---
$voiceTimer = New-Object System.Windows.Threading.DispatcherTimer
$voiceTimer.Interval = [TimeSpan]::FromMilliseconds(110)
$voiceTimer.Add_Tick({
  $voiceTimer.Stop()
  try {
    $barWin.Activate() | Out-Null
    $InputBox.Focus() | Out-Null
    $InputBox.CaretIndex = $InputBox.Text.Length
    [JiqicatNativeInput]::TriggerWinH()
  } catch {}
})

$BtnVoice.Add_Click({
  $nextVoice = -not $script:IsVoiceActive
  Set-VoiceVisual $nextVoice
  $barWin.Activate() | Out-Null
  $InputBox.Focus() | Out-Null
  $InputBox.CaretIndex = $InputBox.Text.Length
  $voiceTimer.Stop()
  $voiceTimer.Start()
})

# --- Send & Quick Actions ---
$BtnSend.Add_Click({ Send-PromptToDaemon $InputBox.Text })

$QuickPolish.Add_Click({
  Send-PromptToDaemon '请结合当前写作项目的文风与上下文，润色我在 Word 中选中的文字（若未选中则润色光标所在段落），保持原意并直接改写到 Word。'
})
$QuickContinue.Add_Click({
  Send-PromptToDaemon '请结合当前写作项目的剧情、设定与前文脉络（如需核对项目目录里的设定集、大纲或前文可自行查阅），在当前 Word 光标处自然续写一段内容。'
})
$QuickComment.Add_Click({
  Send-PromptToDaemon '请结合当前项目的设定资料与上下文，审阅我选中的内容（若无选区则审阅光标附近段落），用 Word 批注指出逻辑、人物一致性、设定冲突或表述问题，不要直接改原文。'
})
$QuickTrim.Add_Click({
  Send-PromptToDaemon '请精简压缩当前在 Word 中选中的文字（若未选中则精简光标所在段落），去除冗余、保留核心情绪与信息，并直接改写到 Word。'
})

# --- Clickable Antigravity Conversation Switcher Menu ---
$BtnConvBind.Add_Click({
  $cm = New-Object System.Windows.Controls.ContextMenu

  $miAuto = New-Object System.Windows.Controls.MenuItem
  $autoPrefix = if ($script:CurrentBindMode -eq 'auto') { '✓ ' } else { '   ' }
  $miAuto.Header = "${autoPrefix}🔄 自动跟随（按当前 Word 自动匹配项目对话）"
  $miAuto.Add_Click({
    Invoke-DaemonPost $BindUrl @{ mode = 'auto' } | Out-Null
  })
  $cm.Items.Add($miAuto) | Out-Null
  $cm.Items.Add((New-Object System.Windows.Controls.Separator)) | Out-Null

  $convs = @($script:LatestConversations | Select-Object -First 10)
  if ($convs.Count -eq 0) {
    $miEmpty = New-Object System.Windows.Controls.MenuItem
    $miEmpty.Header = '（暂未发现其他 Antigravity 会话）'
    $miEmpty.IsEnabled = $false
    $cm.Items.Add($miEmpty) | Out-Null
  } else {
    foreach ($c in $convs) {
      $cid = [string]$c.id
      $ctitle = if ($c.title) { [string]$c.title } else { $cid.Substring(0, 8) }
      if ($ctitle.Length -gt 30) { $ctitle = $ctitle.Substring(0, 30) + '…' }
      $wsTag = if ($c.workspaceName) { " [$($c.workspaceName)]" } else { '' }
      $runDot = if ($c.runState -eq 'RUN_STATE_RUNNING') { '🟢 ' } else { '💬 ' }
      $isSel = ($script:CurrentBindMode -eq 'pinned' -and $script:CurrentBoundId -eq $cid)
      $chk = if ($isSel) { '✓ ' } else { '   ' }

      $mi = New-Object System.Windows.Controls.MenuItem
      $mi.Header = "${chk}${runDot}${ctitle}${wsTag}"
      $capturedId = $cid
      $mi.Add_Click({
        Invoke-DaemonPost $BindUrl @{ mode = 'pinned'; conversationId = $capturedId } | Out-Null
      }.GetNewClosure())
      $cm.Items.Add($mi) | Out-Null
    }
  }

  $cm.Items.Add((New-Object System.Windows.Controls.Separator)) | Out-Null
  $miNew = New-Object System.Windows.Controls.MenuItem
  $miNew.Header = '✨ 在当前写作项目新建对话'
  $miNew.Add_Click({
    Invoke-DaemonPost $ResetUrl @{} | Out-Null
  })
  $cm.Items.Add($miNew) | Out-Null

  $cm.PlacementTarget = $BtnConvBind
  $cm.Placement = [System.Windows.Controls.Primitives.PlacementMode]::Bottom
  $cm.IsOpen = $true
})

$BtnTrackToggle.Add_Click({
  $script:TrackChanges = -not $script:TrackChanges
  Update-TrackButtonUI
  Invoke-DaemonPost $ConfigUrl @{ trackChangesDefault = $script:TrackChanges } | Out-Null
})

$BtnSwitchCat.Add_Click({
  $idx = [Array]::IndexOf($script:CatOrder, $script:ActiveCat)
  $nextCat = $script:CatOrder[($idx + 1) % $script:CatOrder.Length]
  $meta = $script:CatMeta[$nextCat]
  Apply-CatVisual $nextCat
  Invoke-DaemonPost $ConfigUrl @{ activeCat = $nextCat; aiModel = $meta.model } | Out-Null
})

$BtnToggleDrawer.Add_Click({
  $script:DrawerOpen = -not $script:DrawerOpen
  if ($script:DrawerOpen) {
    $DrawerPanel.Visibility = 'Visible'
    $BtnToggleDrawer.Content = '▴'
  } else {
    $DrawerPanel.Visibility = 'Collapsed'
    $BtnToggleDrawer.Content = '▾'
  }
})

$BtnCollapse.Add_Click({ Switch-ToBallMode })

$BtnClose.Add_Click({
  Invoke-DaemonPost $ConfigUrl @{ widgetEnabled = $false } | Out-Null
  $ballWin.Close()
  $barWin.Close()
  [System.Windows.Application]::Current.Shutdown()
})

$BtnRefreshWord.Add_Click({ Invoke-DaemonPost $RefreshUrl @{} | Out-Null })
$BtnNewChat.Add_Click({ Invoke-DaemonPost $ResetUrl @{} | Out-Null })

# --- Render Live State ---
function Render-State($State) {
  if ($null -eq $State) { return }

  # Sync Config & Bound Antigravity Conversation
  if ($State.config) {
    if ($State.config.activeCat -and $State.config.activeCat -ne $script:ActiveCat) {
      Apply-CatVisual ([string]$State.config.activeCat)
    }
    if ($null -ne $State.config.trackChangesDefault -and [bool]$State.config.trackChangesDefault -ne $script:TrackChanges) {
      $script:TrackChanges = [bool]$State.config.trackChangesDefault
      Update-TrackButtonUI
    }
    if ($State.config.bindMode) { $script:CurrentBindMode = [string]$State.config.bindMode }
    $script:CurrentBoundId = if ($State.config.boundConversationId) { [string]$State.config.boundConversationId } else { '' }
  }

  if ($State.conversations) {
    $script:LatestConversations = @($State.conversations)
  }

  $bt = $State.boundTarget
  if ($bt -and $bt.id) {
    $bTitle = if ($bt.title) { [string]$bt.title } else { [string]$bt.id }
    $wsPart = if ($bt.workspaceName) { " · 📁 $($bt.workspaceName)" } else { '' }
    $modePrefix = if ($script:CurrentBindMode -eq 'pinned') { '📌 ' } else { '🔗 ' }
    $ConvBindText.Text = "${modePrefix}${bTitle}${wsPart} ▾"
  } else {
    $ConvBindText.Text = '🔗 自动跟随 Antigravity 项目会话 ▾'
  }

  # Sync Word Status Pill
  $word = $State.word
  if ($word -and $word.running -and $word.activeDoc) {
    $docName = [string]$word.activeDoc.name
    $sel = $word.selection
    if ($sel -and $sel.hasSelection) {
      $WordBadgeText.Text = "📄 $docName · 🎯 已选 $($sel.charCount) 字"
      $WordBadge.Background = New-Brush '#2234D399'
      $WordBadge.BorderBrush = New-Brush '#6634D399'
      $WordBadgeText.Foreground = New-Brush '#6EE7B7'
    } else {
      $pIdx = if ($sel -and $sel.startParaIndex) { $sel.startParaIndex } else { 1 }
      $WordBadgeText.Text = "📄 $docName · 第${pIdx}段"
      $WordBadge.Background = New-Brush '#2238BDF8'
      $WordBadge.BorderBrush = New-Brush '#5538BDF8'
      $WordBadgeText.Foreground = New-Brush '#7DD3FC'
    }
  } elseif ($word -and $word.running) {
    $WordBadgeText.Text = '📄 Word 已开（未打开文档）'
    $WordBadge.Background = New-Brush '#22FBBF24'
    $WordBadge.BorderBrush = New-Brush '#55FBBF24'
    $WordBadgeText.Foreground = New-Brush '#FDE68A'
  } else {
    $WordBadgeText.Text = '⚪ 等待打开 Word 文档'
    $WordBadge.Background = New-Brush '#221E293B'
    $WordBadge.BorderBrush = New-Brush '#4494A3B8'
    $WordBadgeText.Foreground = New-Brush '#94A3B8'
  }

  # Sync AI Live Activity
  $ai = $State.assistant
  if ($ai) {
    $script:InFlight = [bool]$ai.inFlight
    $BtnSend.IsEnabled = -not $script:InFlight
    $QuickPolish.IsEnabled = -not $script:InFlight
    $QuickContinue.IsEnabled = -not $script:InFlight
    $QuickComment.IsEnabled = -not $script:InFlight
    $QuickTrim.IsEnabled = -not $script:InFlight

    $st = [string]$ai.status
    $actionText = if ($ai.currentAction) { [string]$ai.currentAction } else { '🐾 待命中' }
    if (-not $script:IsVoiceActive -or $script:InFlight) {
      $LiveActionText.Text = $actionText
    }

    $elapsedMs = if ($ai.elapsedMs) { [double]$ai.elapsedMs } else { 0 }
    if ($script:InFlight -and $elapsedMs -gt 0) {
      $sec = [Math]::Round($elapsedMs / 1000.0, 1)
      $LiveTimerText.Text = "${sec}s"
    } elseif ($st -eq 'done' -and $elapsedMs -gt 0) {
      $sec = [Math]::Round($elapsedMs / 1000.0, 1)
      $LiveTimerText.Text = "耗时 ${sec}s"
    } else {
      $LiveTimerText.Text = ''
    }

    # Dynamic Glow Ring + Activity Strip Color
    $script:PulsePhase = ($script:PulsePhase + 1) % 6
    $ringHex = $script:CatMeta[$script:ActiveCat].ring
    if ($st -eq 'editing') {
      $ringHex = if ($script:PulsePhase % 2 -eq 0) { '#34D399' } else { '#10B981' }
      $ActivityStrip.Background = New-Brush '#2834D399'
      $ActivityStrip.BorderBrush = New-Brush '#7734D399'
      $LiveActionText.Foreground = New-Brush '#A7F3D0'
      $BallBadgeText.Text = "✍️ 改稿中 $([Math]::Floor($elapsedMs / 1000))s"
    } elseif ($st -eq 'thinking' -or $script:InFlight) {
      $ringHex = if ($script:PulsePhase % 2 -eq 0) { '#EC4899' } else { '#A855F7' }
      $ActivityStrip.Background = New-Brush '#28EC4899'
      $ActivityStrip.BorderBrush = New-Brush '#77EC4899'
      $LiveActionText.Foreground = New-Brush '#FBCFE8'
      $BallBadgeText.Text = "🧠 思考中 $([Math]::Floor($elapsedMs / 1000))s"
    } elseif ($script:IsVoiceActive) {
      $ringHex = '#FBBF24'
      $ActivityStrip.Background = New-Brush '#28FBBF24'
      $ActivityStrip.BorderBrush = New-Brush '#77FBBF24'
      $LiveActionText.Foreground = New-Brush '#FEF08A'
      $BallBadgeText.Text = '🎙️ 语音输入中'
    } elseif ($st -eq 'done') {
      $ringHex = '#34D399'
      $ActivityStrip.Background = New-Brush '#2034D399'
      $ActivityStrip.BorderBrush = New-Brush '#5534D399'
      $LiveActionText.Foreground = New-Brush '#D1FAE5'
      $BallBadgeText.Text = '✅ 改好啦'
    } elseif ($st -eq 'error') {
      $ringHex = '#F87171'
      $ActivityStrip.Background = New-Brush '#26F87171'
      $ActivityStrip.BorderBrush = New-Brush '#66F87171'
      $LiveActionText.Foreground = New-Brush '#FECACA'
      $BallBadgeText.Text = '⚠️ 需查看'
    } else {
      $ActivityStrip.Background = New-Brush '#20818CF8'
      $ActivityStrip.BorderBrush = New-Brush '#44818CF8'
      $LiveActionText.Foreground = New-Brush '#E2E8F0'
      $BallBadgeText.Text = '🐾 Word助手'
    }

    $ringBrush = New-Brush $ringHex
    $ringColor = New-Color $ringHex
    $BarCatRing.BorderBrush = $ringBrush
    $BarStatusDot.Fill = $ringBrush
    $BarCatGlow.Color = $ringColor
    $BallRing.BorderBrush = $ringBrush
    $BallStatusDot.Fill = $ringBrush
    $BallGlow.Color = $ringColor

    # Update Timeline Drawer if changed
    $tl = @($ai.timeline)
    $reply = if ($ai.lastReply) { [string]$ai.lastReply } else { '' }
    $digest = ($tl | ForEach-Object { "$($_.ts):$($_.text)" }) -join '|'
    $digest = "$digest||$reply"
    if ($digest -ne $script:LastTimelineDigest) {
      $script:LastTimelineDigest = $digest
      $TimelineStack.Children.Clear()
      if ($tl.Count -eq 0) {
        $emptyTb = New-Object System.Windows.Controls.TextBlock
        $emptyTb.Text = '暂无动态。选中 Word 中的文字并点击「✨ 润色」或按🎙️语音输入试试吧~'
        $emptyTb.Foreground = New-Brush '#64748B'
        $emptyTb.FontFamily = New-Object System.Windows.Media.FontFamily('Segoe UI, Microsoft YaHei UI')
        $emptyTb.FontSize = 11
        $emptyTb.TextWrapping = 'Wrap'
        $TimelineStack.Children.Add($emptyTb) | Out-Null
      } else {
        $recent = $tl | Select-Object -Last 8
        foreach ($item in $recent) {
          $row = New-Object System.Windows.Controls.DockPanel
          $row.Margin = New-Object System.Windows.Thickness(0, 0, 0, 3)

          $tTime = New-Object System.Windows.Controls.TextBlock
          $tTime.Text = [string]$item.time
          $tTime.Foreground = New-Brush '#64748B'
          $tTime.FontFamily = New-Object System.Windows.Media.FontFamily('Cascadia Code, Consolas')
          $tTime.FontSize = 10
          $tTime.Margin = New-Object System.Windows.Thickness(0, 1, 7, 0)
          [System.Windows.Controls.DockPanel]::SetDock($tTime, 'Left')
          $row.Children.Add($tTime) | Out-Null

          $tMsg = New-Object System.Windows.Controls.TextBlock
          $tMsg.Text = [string]$item.text
          $tMsg.FontFamily = New-Object System.Windows.Media.FontFamily('Segoe UI, Microsoft YaHei UI')
          $tMsg.FontSize = 11
          $tMsg.TextWrapping = 'Wrap'
          $tMsg.Foreground = switch ([string]$item.kind) {
            'word'  { New-Brush '#6EE7B7' }
            'ok'    { New-Brush '#A7F3D0' }
            'error' { New-Brush '#FCA5A5' }
            'user'  { New-Brush '#C4B5FD' }
            default { New-Brush '#CBD5E1' }
          }
          $row.Children.Add($tMsg) | Out-Null
          $TimelineStack.Children.Add($row) | Out-Null
        }
      }

      if ($reply) {
        $ReplyBoxWrap.Visibility = 'Visible'
        $ReplyTextBox.Text = $reply
      } else {
        $ReplyBoxWrap.Visibility = 'Collapsed'
      }
    }
  }
}

# --- Poll Timer (450ms fast loopback) ---
$pollTimer = New-Object System.Windows.Threading.DispatcherTimer
$pollTimer.Interval = [TimeSpan]::FromMilliseconds(450)
$pollTimer.Add_Tick({
  try {
    $st = Invoke-DaemonGet $StateUrl
    $script:FailCount = 0
    Render-State $st
  } catch {
    $script:FailCount++
    if ($script:FailCount -ge 25) {
      # Daemon stopped: exit cleanly
      $pollTimer.Stop()
      try { $ballWin.Close() } catch {}
      try { $barWin.Close() } catch {}
      [System.Windows.Application]::Current.Shutdown()
    }
  }
})

Update-TrackButtonUI

$app = New-Object System.Windows.Application
$app.ShutdownMode = 'OnExplicitShutdown'
$pollTimer.Start()
$barWin.Show()
$app.Run() | Out-Null
