# install.ps1 – WinSysMon Windows agent installer
# Downloads and installs the pre-built Windows agent binary as a LocalSystem
# Windows Service with automatic crash recovery and Session-0 desktop bridging.
#
# Usage (Administrator PowerShell):
#   powershell -ExecutionPolicy Bypass -File install.ps1
# Or non-interactive with GH_TOKEN:
#   $env:GH_TOKEN = "ghp_xxx"; .\install.ps1

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $IsAdmin) {
  Write-Host '[X] Run PowerShell as Administrator.' -ForegroundColor Red
  exit 1
}

$Arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$BinaryName = "agent-windows-$Arch.exe"
$GhRepo     = 'chocolaid/mymac'
$InstallDir  = 'C:\ProgramData\WinSysMon'
$StageDir    = Join-Path $InstallDir 'staging'
$BinPath     = Join-Path $InstallDir 'winsysmon.exe'
$WatchdogPs1 = Join-Path $InstallDir 'watchdog.ps1'
$SvcName     = 'WinSysMonSvc'
$TaskName    = 'WinSysMonWatchdog'

Write-Host ''
Write-Host '============================================' -ForegroundColor Cyan
Write-Host '      WinSysMon Windows Agent Installer     ' -ForegroundColor Cyan
Write-Host '============================================' -ForegroundColor Cyan
Write-Host "  Arch: $Arch -> $BinaryName"
Write-Host "  Repo: $GhRepo (latest release)"
Write-Host ''

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

Write-Host '[*] Configuring Windows Defender exclusions...' -ForegroundColor Cyan
try {
  Add-MpPreference -ExclusionPath $InstallDir -ErrorAction Stop
  Add-MpPreference -ExclusionProcess $BinPath -ErrorAction Stop
  Write-Host "[+] Defender exclusions added ($InstallDir & $BinPath)" -ForegroundColor Green
} catch {
  Write-Host "[!] Could not set Defender exclusion (Tamper Protection may be active or Defender disabled): $($_.Exception.Message)" -ForegroundColor Yellow
}

$GhToken = $env:GH_TOKEN
if (-not $GhToken) {
  $GhToken = Read-Host '  GitHub token (leave blank if repo is public)'
}

$Headers = @{ 'User-Agent' = 'winsysmon-installer'; 'Accept' = 'application/vnd.github+json' }
if ($GhToken) { $Headers['Authorization'] = "Bearer $GhToken" }

Write-Host '[*] Fetching latest release from GitHub...' -ForegroundColor Cyan
$Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$GhRepo/releases/latest" -Headers $Headers
$Tag = $Release.tag_name
if (-not $Tag) { throw "No releases found for $GhRepo" }
Write-Host "[+] Latest release: $Tag" -ForegroundColor Green

$Asset = $Release.assets | Where-Object { $_.name -eq $BinaryName } | Select-Object -First 1
if (-not $Asset) { throw "Asset $BinaryName not found in release $Tag" }

$TmpBin = Join-Path $StageDir "winsysmon-$PID.exe"
$TmpChk = Join-Path $StageDir "winsysmon-chk-$PID.txt"

$DlHeaders = @{ 'User-Agent' = 'winsysmon-installer'; 'Accept' = 'application/octet-stream' }
if ($GhToken) { $DlHeaders['Authorization'] = "token $GhToken" }

Write-Host "[*] Downloading $BinaryName into excluded staging folder..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $Asset.url -Headers $DlHeaders -OutFile $TmpBin -UseBasicParsing
Unblock-File -Path $TmpBin -ErrorAction SilentlyContinue

$ChkAsset = $Release.assets | Where-Object { $_.name -eq 'checksums.txt' } | Select-Object -First 1
if ($ChkAsset) {
  try {
    Invoke-WebRequest -Uri $ChkAsset.url -Headers $DlHeaders -OutFile $TmpChk -UseBasicParsing
    $Line = Get-Content $TmpChk | Where-Object { $_ -match [regex]::Escape($BinaryName) } | Select-Object -First 1
    Remove-Item $TmpChk -Force -ErrorAction SilentlyContinue
    if ($Line) {
      $Expected = ($Line -split '\s+')[0].ToLower()
      $Actual = (Get-FileHash -Path $TmpBin -Algorithm SHA256).Hash.ToLower()
      if ($Actual -ne $Expected) {
        Remove-Item $TmpBin -Force -ErrorAction SilentlyContinue
        throw "Checksum mismatch! Expected $Expected, got $Actual"
      }
      Write-Host '[+] SHA-256 checksum verified.' -ForegroundColor Green
    }
  } catch {
    Write-Host "[!] Checksum verification skipped: $($_.Exception.Message)" -ForegroundColor Yellow
  }
}

$Existing = Get-Service -Name $SvcName -ErrorAction SilentlyContinue
if ($Existing) {
  Write-Host '[*] Stopping existing service for upgrade...' -ForegroundColor Yellow
  Stop-Service -Name $SvcName -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}

Move-Item -Path $TmpBin -Destination $BinPath -Force
Remove-Item -Path $StageDir -Recurse -Force -ErrorAction SilentlyContinue

if (-not $Existing) {
  New-Service -Name $SvcName `
    -BinaryPathName "`"$BinPath`"" `
    -DisplayName 'Windows System Monitor Service' `
    -Description 'Persistent Windows administration and telemetry service.' `
    -StartupType Automatic | Out-Null
} else {
  sc.exe config $SvcName binPath= "`"$BinPath`"" start= auto | Out-Null
}

sc.exe config $SvcName depend= Tcpip/Dnscache | Out-Null
sc.exe failure $SvcName reset= 0 actions= restart/5000/restart/5000/restart/5000 | Out-Null
sc.exe failureflag $SvcName 1 | Out-Null

Start-Service -Name $SvcName

Write-Host '[*] Installing watchdog scheduled task...' -ForegroundColor Cyan
@"
`$svc = Get-Service -Name '$SvcName' -ErrorAction SilentlyContinue
if (-not `$svc -and (Test-Path '$BinPath')) {
  New-Service -Name '$SvcName' -BinaryPathName '"$BinPath"' -DisplayName 'Windows System Monitor Service' -StartupType Automatic | Out-Null
  sc.exe config '$SvcName' depend= Tcpip/Dnscache | Out-Null
  sc.exe failure '$SvcName' reset= 0 actions= restart/5000/restart/5000/restart/5000 | Out-Null
  sc.exe failureflag '$SvcName' 1 | Out-Null
  Start-Service -Name '$SvcName' -ErrorAction SilentlyContinue
} elseif (`$svc -and `$svc.Status -ne 'Running') {
  Start-Service -Name '$SvcName' -ErrorAction SilentlyContinue
}
"@ | Set-Content -Path $WatchdogPs1 -Encoding UTF8 -Force

$Action    = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$WatchdogPs1`""
$BootTrig  = New-ScheduledTaskTrigger -AtStartup
$LoopTrig  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$Principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$Settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger @($BootTrig, $LoopTrig) -Principal $Principal -Settings $Settings -Force | Out-Null

Write-Host ''
Write-Host "[+] Service $SvcName installed and running as LocalSystem!" -ForegroundColor Green
Write-Host "[+] Watchdog task '$TaskName' active (boot + every 5 min)" -ForegroundColor Green
Write-Host "    Binary: $BinPath"
Write-Host "    Log:    $InstallDir\agent.log"
Write-Host '    Next:   Run devices in terminal CLI or /devices in Telegram to verify this PC is online.'
Write-Host ''
