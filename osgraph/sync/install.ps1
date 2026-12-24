# Creates the desktop shortcuts and the two scheduled tasks for graph sync.
#   .\install.ps1 -Config C:\path\sync.config.json [-Minutes 30] [-DashboardAtLogon]
#   .\install.ps1 -Config C:\path\sync.config.json -DashboardOnly   (only the dashboard; the tasks are not touched)
#   .\install.ps1 -Uninstall
param(
    [string]$Config = (Join-Path $PSScriptRoot "sync.config.json"),
    [int]$Minutes = 30,
    [switch]$DashboardOnly,
    [switch]$DashboardAtLogon,
    [switch]$Uninstall
)
$ErrorActionPreference = "Stop"
$shortcutName = "Service Studio (graph sync)"
$shortcut = Join-Path ([Environment]::GetFolderPath("Desktop")) "$shortcutName.lnk"
$tasks = "osgraph-sync", "osgraph-studio-watch"
$dashboardLinks = "Desktop", "Startup" | ForEach-Object { Join-Path ([Environment]::GetFolderPath($_)) "Graph sync dashboard.lnk" }

# pythonw.exe of a Python that has Tk, or nothing. The WindowsApps entry is only a link to the Store.
function Find-Pythonw {
    foreach ($command in @(Get-Command py, python -All -CommandType Application -ErrorAction SilentlyContinue)) {
        if ($command.Source -like "*\WindowsApps\*") { continue }
        $version = if ($command.Name -eq "py.exe") { @("-3") } else { @() }
        try { $exe = & $command.Source @version -c "import sys, tkinter; assert sys.version_info >= (3, 10); print(sys.executable)" 2>$null } catch { continue }
        if ($LASTEXITCODE -ne 0 -or -not $exe) { continue }
        $pythonw = Join-Path (Split-Path $exe) "pythonw.exe"
        if (Test-Path $pythonw) { return $pythonw }
    }
}

function Install-Dashboard($config) {
    $pythonw = Find-Pythonw
    if (-not $pythonw) { Write-Warning "No Python 3.10+ with Tk found: the dashboard shortcut was not created."; return }
    foreach ($path in $dashboardLinks | Select-Object -First $(if ($DashboardAtLogon) { 2 } else { 1 })) {
        $iconOnly = if ($path -eq $dashboardLinks[1]) { " --tray" } else { "" } # at logon: no window
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
        $link.TargetPath = $pythonw
        $link.Arguments = "`"$PSScriptRoot\dashboard.pyw`" --config `"$config`"$iconOnly"
        $link.WorkingDirectory = Split-Path $config
        $link.Save()
        "Created $path"
    }
}

if ($DashboardOnly -and -not $Uninstall) {
    Install-Dashboard (Resolve-Path $Config).Path
    return # before anything below removes the scheduled tasks
}

foreach ($name in $tasks) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $name
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
}
if ($Uninstall) {
    foreach ($path in @($shortcut) + $dashboardLinks) { if (Test-Path $path) { Remove-Item $path } }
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
Install-Dashboard $Config

$user = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
$common = @{ MultipleInstances = "IgnoreNew"; AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true }

$action = New-ScheduledTaskAction -Execute "conhost.exe" -WorkingDirectory $home_ `
    -Argument "--headless `"$node`" `"$PSScriptRoot\sync.mjs`" --config `"$Config`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$set = New-ScheduledTaskSettingsSet @common -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes ([Math]::Max($Minutes - 1, 75)) # above the import's own 60-minute limit)
Register-ScheduledTask -TaskName "osgraph-sync" -Action $action -Trigger $trigger -Settings $set -Principal $principal | Out-Null

$action = New-ScheduledTaskAction -Execute "conhost.exe" `
    -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\watch-studio.ps1`" -Port $port"
$set = New-ScheduledTaskSettingsSet @common -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName "osgraph-studio-watch" -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) `
    -Settings $set -Principal $principal | Out-Null
Start-ScheduledTask -TaskName "osgraph-studio-watch"
Get-ScheduledTask -TaskName $tasks | Select-Object TaskName, State
