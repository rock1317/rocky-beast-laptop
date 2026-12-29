# Rocky fallback installer (used when the NSIS Rocky-Setup exe is not used).
# Per-user install, no admin: copies/extracts Rocky to
# %LOCALAPPDATA%\Programs\Rocky, creates Desktop + Start Menu shortcuts,
# adds a Windows Settings > Apps uninstall entry, optional open-at-login.
# Usage: install.bat [-OpenAtLogin] [-ZipPath path] [-InstallDir path]
param(
  [switch]$OpenAtLogin,
  [switch]$NoLoginPrompt,
  [string]$ZipPath = "",
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\Rocky"),
  [string]$Version = "2.0.0"
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $InstallDir "Rocky.exe"

# Safety: never install into a drive root or a system folder.
$full = [IO.Path]::GetFullPath($InstallDir)
if ($full.Length -lt 10 -or $full -match '^[A-Za-z]:\\?$' -or
    $full.StartsWith($env:SystemRoot, "OrdinalIgnoreCase")) {
  throw "Refusing unsafe InstallDir: $full"
}
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

if (-not $ZipPath -and -not (Test-Path (Join-Path $here "Rocky.exe"))) {
  $zip = Get-ChildItem -Path $here -Filter "Rocky-*-win-x64.zip" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($zip) { $ZipPath = $zip.FullName }
}
if ($ZipPath) {
  if (-not (Test-Path $ZipPath)) { throw "Zip not found: $ZipPath" }
  Write-Host "Extracting $ZipPath -> $InstallDir"
  Expand-Archive -Path $ZipPath -DestinationPath $InstallDir -Force
} elseif ((Join-Path $here "Rocky.exe") -ne $exe -and (Test-Path (Join-Path $here "Rocky.exe"))) {
  Write-Host "Copying Rocky -> $InstallDir"
  Copy-Item -Path (Join-Path $here "*") -Destination $InstallDir -Recurse -Force
}
if (-not (Test-Path $exe)) {
  throw "Rocky.exe not found. Put install.bat beside Rocky-*-win-x64.zip or the extracted Rocky.exe, or pass -ZipPath."
}
# Keep the uninstaller beside the app even if the zip was the source.
foreach ($f in @("uninstall.ps1","uninstall.bat","install.ps1","install.bat")) {
  $src = Join-Path $here $f
  if ((Test-Path $src) -and $here -ne $InstallDir) {
    Copy-Item $src (Join-Path $InstallDir $f) -Force
  }
}

function New-RockyShortcut($linkPath) {
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($linkPath)
  $link.TargetPath = $exe
  $link.WorkingDirectory = $InstallDir
  $link.IconLocation = "$exe,0"
  $link.Description = "Rocky - Jarvis eyes and hands"
  $link.Save()
}
$desktop = [Environment]::GetFolderPath("Desktop")
$startMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
New-Item -ItemType Directory -Force -Path $startMenu | Out-Null
New-RockyShortcut (Join-Path $desktop "Rocky.lnk")
New-RockyShortcut (Join-Path $startMenu "Rocky.lnk")
Write-Host "Shortcuts created: Desktop + Start Menu"

# Uninstall entry: Windows Settings > Apps > Rocky (per-user, HKCU).
$arp = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Rocky"
New-Item -Path $arp -Force | Out-Null
$uninstallCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\uninstall.ps1`" -InstallDir `"$InstallDir`""
Set-ItemProperty $arp DisplayName "Rocky"
Set-ItemProperty $arp DisplayVersion $Version
Set-ItemProperty $arp Publisher "Harshith"
Set-ItemProperty $arp InstallLocation $InstallDir
Set-ItemProperty $arp DisplayIcon $exe
Set-ItemProperty $arp UninstallString $uninstallCmd
Set-ItemProperty $arp QuietUninstallString "$uninstallCmd -Quiet"
Set-ItemProperty $arp NoModify 1 -Type DWord
Set-ItemProperty $arp NoRepair 1 -Type DWord
Write-Host "Uninstall entry added (Settings > Apps > Rocky)"

if (-not $OpenAtLogin -and -not $NoLoginPrompt) {
  $answer = Read-Host "Open Rocky automatically at login? (y/N)"
  $OpenAtLogin = $answer -match '^[yY]'
}
if ($OpenAtLogin) {
  Set-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" `
    -Name "Rocky" -Value "`"$exe`" --hidden"
  Write-Host "Open at login: ON (tray menu can turn it off)"
}

Write-Host ""
Write-Host "Rocky installed: $exe"
Write-Host "Note: Rocky is unsigned, so SmartScreen may warn on first run:"
Write-Host "  More info -> Run anyway. Only do this for a copy you trust."
$start = Read-Host "Start Rocky now? (Y/n)"
if ($start -notmatch '^[nN]') { Start-Process $exe }
