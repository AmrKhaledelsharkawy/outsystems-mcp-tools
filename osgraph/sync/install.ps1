# Creates the desktop shortcut and the two scheduled tasks for graph sync.
#   .\install.ps1 -Config C:\path\sync.config.json [-Minutes 30]
#   .\install.ps1 -Uninstall
param(
    [string]$Config = (Join-Path $PSScriptRoot "sync.config.json"),
    [int]$Minutes = 30,
    [switch]$Uninstall
)
$ErrorActionPreference = "Stop"
$shortcutName = "Service Studio (graph sync)"
$shortcut = Join-Path ([Environment]::GetFolderPath("Desktop")) "$shortcutName.lnk"
$tasks = "osgraph-sync", "osgraph-studio-watch"

foreach ($name in $tasks) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $name
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
}
if ($Uninstall) {
    if (Test-Path $shortcut) { Remove-Item $shortcut }
    return
}

$Config = (Resolve-Path $Config).Path
$home_ = Split-Path $Config
$settings = Get-Content $Config -Raw | ConvertFrom-Json
$reader = $settings.reader
if (-not [IO.Path]::IsPathRooted($reader)) { $reader = Join-Path $home_ $reader }
$reader = (Resolve-Path $reader).Path
$node = (Get-Command node).Source
$port = if ($settings.studioPort) { $settings.studioPort } else { 48720 }

$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
$link.TargetPath = "$env:SystemRoot\System32\cmd.exe"
$link.Arguments = "/c `"`"$reader`" studio start || pause`""
$studio = "C:\Program Files\OutSystems\Service Studio 11\Service Studio\ServiceStudio.exe"
if (Test-Path $studio) { $link.IconLocation = "$studio,0" }
$link.WindowStyle = 7
$link.Save()

$user = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
$common = @{ MultipleInstances = "IgnoreNew"; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true }

$action = New-ScheduledTaskAction -Execute "conhost.exe" -WorkingDirectory $home_ `
    -Argument "--headless `"$node`" `"$PSScriptRoot\sync.mjs`" --config `"$Config`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$set = New-ScheduledTaskSettingsSet @common -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes ([Math]::Max($Minutes - 1, 29)))
Register-ScheduledTask -TaskName "osgraph-sync" -Action $action -Trigger $trigger -Settings $set -Principal $principal | Out-Null

$action = New-ScheduledTaskAction -Execute "conhost.exe" `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\watch-studio.ps1`" -Port $port"
$set = New-ScheduledTaskSettingsSet @common -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName "osgraph-studio-watch" -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) `
    -Settings $set -Principal $principal | Out-Null
Start-ScheduledTask -TaskName "osgraph-studio-watch"
Get-ScheduledTask -TaskName $tasks | Select-Object TaskName, State
