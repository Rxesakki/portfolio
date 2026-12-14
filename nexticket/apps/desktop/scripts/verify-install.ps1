<#
  Installs NexTicket from NexTicket-Setup.exe (silently, for the current user) and checks the result:
  program files, desktop and Start Menu shortcuts, the entry in Windows' installed-apps list, and,
  with -Server, that the installed app starts and reaches that server (smoke test, throwaway profile).

    .\scripts\verify-install.ps1
    .\scripts\verify-install.ps1 -Server https://desk.example.com
    .\scripts\verify-install.ps1 -Setup C:\path\NexTicket-Setup.exe -Server http://localhost:5173
#>
param(
  [string]$Setup = (Join-Path $PSScriptRoot '..\release\NexTicket-Setup.exe'),
  [string]$Server = ''
)
$ErrorActionPreference = 'Stop'
$results = @()
function Check([string]$name, [bool]$ok, [string]$detail = '') {
  $script:results += [pscustomobject]@{ Result = $(if ($ok) { 'PASS' } else { 'FAIL' }); Check = $name; Detail = $detail }
}

$Setup = (Resolve-Path $Setup).Path
Write-Host "Installing $Setup ..."
$p = Start-Process -FilePath $Setup -ArgumentList '/S' -Wait -PassThru
Check 'Installer finished' ($p.ExitCode -eq 0) "exit code $($p.ExitCode)"

$dir = Join-Path $env:LOCALAPPDATA 'Programs\NexTicket'
$exe = Join-Path $dir 'NexTicket.exe'
Check 'Program installed' (Test-Path $exe) $exe

$desktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'NexTicket.lnk'
Check 'Desktop shortcut' (Test-Path $desktopLink) $desktopLink
$startLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'NexTicket.lnk'
Check 'Start Menu shortcut' (Test-Path $startLink) $startLink
if (Test-Path $startLink) {
  $target = (New-Object -ComObject WScript.Shell).CreateShortcut($startLink).TargetPath
  Check 'Shortcut opens the installed program' ($target -ieq $exe) $target
}

$entry = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' |
  ForEach-Object { Get-ItemProperty $_.PSPath } |
  Where-Object { $_.DisplayName -like 'NexTicket*' } | Select-Object -First 1
Check 'Listed in installed apps (can be uninstalled)' ($null -ne $entry) $(if ($entry) { "$($entry.DisplayName) $($entry.DisplayVersion)" } else { '' })

if ($Server) {
  $out = Join-Path $env:TEMP 'nexticket-installed-smoke.txt'
  $s = Start-Process -FilePath $exe -ArgumentList "--smoke-test=$Server" -Wait -PassThru -RedirectStandardOutput $out
  $json = (Get-Content $out -Raw).Trim()
  Remove-Item $out -Force
  Check 'Installed app starts and reaches the server' ($s.ExitCode -eq 0) $json
}

$results | Format-Table -AutoSize -Wrap
if ($results.Result -contains 'FAIL') { exit 1 }
