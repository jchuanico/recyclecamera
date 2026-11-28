# Opens the Camera Dashboard: starts it first if it isn't already running.
# Used by the "Security Cams" desktop shortcut, and with -NoBrowser by the Startup-folder shortcut
# that starts it when you sign in to Windows (see windows\make-shortcut.ps1).
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = if ($env:PORT) { [int]$env:PORT } else { 8080 }
$url = "http://localhost:$port"

function Test-Dashboard {
  try { (Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch { $false }
}

if (-not (Test-Dashboard)) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show('Node.js is not installed, so the camera dashboard cannot start. Install it from https://nodejs.org and try again.', 'Security Cams') | Out-Null
    exit 1
  }
  # A minimised window: closing it stops the dashboard.
  Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $root -WindowStyle Minimized
  for ($i = 0; $i -lt 30 -and -not (Test-Dashboard); $i++) { Start-Sleep -Milliseconds 500 }
}

if (-not $NoBrowser) { Start-Process $url }
