# Creates the "Security Cams" desktop shortcut and its camera icon.
# Run once: powershell -ExecutionPolicy Bypass -File windows\make-shortcut.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$here = $PSScriptRoot
$ico = Join-Path $here 'security-cams.ico'

# Draw the icon: a white camera on the dashboard's teal, as PNG images packed into one .ico file.
function New-IconPng([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'
  $r = [math]::Max(2, [int]($size * 0.22)); $d = $r * 2; $s = $size - 1
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(0, 0, $d, $d, 180, 90); $path.AddArc($s - $d, 0, $d, $d, 270, 90)
  $path.AddArc($s - $d, $s - $d, $d, $d, 0, 90); $path.AddArc(0, $s - $d, $d, $d, 90, 90); $path.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(26, 127, 114))), $path)
  $font = New-Object System.Drawing.Font 'Segoe MDL2 Assets', ($size * 0.56), ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
  $fmt = New-Object System.Drawing.StringFormat; $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
  $g.DrawString([string][char]0xE722, $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, ($size * 0.03), $size, $size), $fmt)
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  , $ms.ToArray()
}
$sizes = 256, 48, 32, 16
$pngs = foreach ($sz in $sizes) { , (New-IconPng $sz) }
$out = New-Object System.IO.MemoryStream; $w = New-Object System.IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $dim = if ($sizes[$i] -ge 256) { 0 } else { $sizes[$i] }
  $w.Write([byte]$dim); $w.Write([byte]$dim); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$pngs[$i].Length); $w.Write([uint32]$offset)
  $offset += $pngs[$i].Length
}
foreach ($p in $pngs) { $w.Write($p) }
[System.IO.File]::WriteAllBytes($ico, $out.ToArray())

# The shortcuts run the launcher without showing a PowerShell window.
function New-Shortcut($lnk, $extraArgs, $description) {
  $sc = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $sc.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$(Join-Path $here 'start-dashboard.ps1')`" $extraArgs".Trim()
  $sc.WorkingDirectory = Split-Path -Parent $here
  $sc.IconLocation = "$ico,0"
  $sc.Description = $description
  $sc.WindowStyle = 7
  $sc.Save()
  "Created $lnk"
}
New-Shortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Security Cams.lnk') '' 'Open the camera dashboard (starts it if needed)'
# Start the dashboard (without opening a browser) whenever you sign in to Windows.
New-Shortcut (Join-Path ([Environment]::GetFolderPath('Startup')) 'Security Cams (start dashboard).lnk') '-NoBrowser' 'Starts the camera dashboard when you sign in'
