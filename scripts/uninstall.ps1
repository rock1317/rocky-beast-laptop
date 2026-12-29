# Rocky fallback uninstaller: removes shortcuts, login entry, the
# Settings > Apps entry, and the install folder. App data in
# %APPDATA%\Rocky (pairing, workflows) is kept unless -RemoveData.
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\Rocky"),
  [switch]$RemoveData,
  [switch]$Quiet,
  [switch]$Stage2
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$full = [IO.Path]::GetFullPath($InstallDir)
if ($full.Length -lt 10 -or $full -match '^[A-Za-z]:\\?$' -or
    $full.StartsWith($env:SystemRoot, "OrdinalIgnoreCase")) {
  throw "Refusing unsafe InstallDir: $full"
}
# A script cannot delete its own folder: relaunch a copy from %TEMP%.
if (-not $Stage2 -and $here.StartsWith($full, "OrdinalIgnoreCase")) {
  $tmp = Join-Path $env:TEMP "rocky-uninstall.ps1"
  Copy-Item $MyInvocation.MyCommand.Path $tmp -Force
  $args = @("-NoProfile","-ExecutionPolicy","Bypass","-File",$tmp,
            "-InstallDir",$full,"-Stage2")
  if ($RemoveData) { $args += "-RemoveData" }
  if ($Quiet) { $args += "-Quiet" }
  Start-Process powershell.exe -ArgumentList $args -Wait
  exit $LASTEXITCODE
}
if (-not $Quiet) {
  $answer = Read-Host "Uninstall Rocky from $full ? (y/N)"
  if ($answer -notmatch '^[yY]') { Write-Host "Cancelled."; exit 0 }
}
# Stop only the Rocky running from this install folder.
Get-Process Rocky -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq (Join-Path $full "Rocky.exe") } |
  Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

foreach ($link in @(
  (Join-Path ([Environment]::GetFolderPath("Desktop")) "Rocky.lnk"),
  (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Rocky.lnk"))) {
  Remove-Item $link -Force -ErrorAction SilentlyContinue
}
Remove-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" `
  -Name "Rocky" -ErrorAction SilentlyContinue
Remove-Item "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Rocky" `
  -Recurse -Force -ErrorAction SilentlyContinue
if (Test-Path $full) { Remove-Item $full -Recurse -Force }
if ($RemoveData) {
  Remove-Item (Join-Path $env:APPDATA "Rocky") -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "App data removed."
} else {
  Write-Host "App data kept in %APPDATA%\Rocky (pairing + workflows)."
}
Write-Host "Rocky uninstalled."
