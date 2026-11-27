# uninstall.ps1 – cleanly remove WinSysMon Windows agent service and files
$ErrorActionPreference = 'SilentlyContinue'

$IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $IsAdmin) {
  Write-Host '[X] Run PowerShell as Administrator.' -ForegroundColor Red
  exit 1
}

$SvcName    = 'WinSysMonSvc'
$TaskName   = 'WinSysMonWatchdog'
$InstallDir = 'C:\ProgramData\WinSysMon'
$BinPath    = Join-Path $InstallDir 'winsysmon.exe'

Write-Host "[*] Removing watchdog task, service $SvcName, and files..." -ForegroundColor Cyan
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Stop-Service -Name $SvcName -Force
Start-Sleep -Seconds 1
sc.exe delete $SvcName | Out-Null

Remove-Item -Path $InstallDir -Recurse -Force
try {
  Remove-MpPreference -ExclusionPath $InstallDir
  Remove-MpPreference -ExclusionProcess $BinPath
} catch {}

Write-Host '[+] WinSysMon Windows agent uninstalled.' -ForegroundColor Green
