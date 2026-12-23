# Warns when Service Studio is running without the reader's add-on (its local port), so graph sync is paused.
# -Test shows the window now; -Render <png> saves a picture of it without showing it.
param([switch]$Test, [string]$Render, [int]$Port = 48720)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Osg -Name Win32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
'@
[void][Osg.Win32]::SetProcessDPIAware()
[System.Windows.Forms.Application]::EnableVisualStyles()

$g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero); $script:scale = $g.DpiX / 96; $g.Dispose()
function S([int]$v) { [int]($v * $script:scale) }
function Color([string]$hex) { [System.Drawing.ColorTranslator]::FromHtml($hex) }
function New-Text($text, $x, $y, $w, $h, $size, $color, $style = "Regular") {
    New-Object System.Windows.Forms.Label -Property @{
        Text = $text; Location = "$(S $x),$(S $y)"; Size = "$(S $w),$(S $h)"; BackColor = [System.Drawing.Color]::Transparent
        ForeColor = (Color $color); Font = (New-Object System.Drawing.Font("Segoe UI", $size, [System.Drawing.FontStyle]$style))
    }
}
function New-Button($text, $x, $w, $back, $fore) {
    $b = New-Object System.Windows.Forms.Button -Property @{
        Text = $text; Location = "$(S $x),$(S 296)"; Size = "$(S $w),$(S 40)"; FlatStyle = "Flat"
        BackColor = (Color $back); ForeColor = (Color $fore); Cursor = "Hand"
        Font = (New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold))
    }
    $b.FlatAppearance.BorderSize = 0
    $b
}

# Returns the minutes to wait before warning again (0 = not until Studio is restarted).
function Show-Warning {
    $form = New-Object System.Windows.Forms.Form -Property @{
        Text = "osgraph sync is paused"; FormBorderStyle = "None"; StartPosition = "CenterScreen"
        ClientSize = "$(S 520),$(S 360)"; BackColor = (Color "#FFFFFF"); TopMost = $true; ShowInTaskbar = $true
    }
    $header = New-Object System.Windows.Forms.Panel -Property @{ Dock = "Top"; Height = (S 96); BackColor = (Color "#B45309") }
    $header.Controls.Add((New-Text "Graph sync is paused" 28 20 470 36 17 "#FFFFFF" "Bold"))
    $header.Controls.Add((New-Text "Service Studio was opened the wrong way" 30 60 470 24 10.5 "#FEF3C7"))
    $form.Controls.Add($header)
    $form.Controls.Add((New-Text "The graph is not updating. It catches up after you reopen Studio:" 28 116 468 44 10.5 "#374151"))
    $steps = "Save your work", "Close Service Studio", "Open 'Service Studio (graph sync)' on the desktop"
    for ($i = 0; $i -lt $steps.Count; $i++) {
        $y = 172 + 36 * $i
        $form.Controls.Add((New-Text "$($i + 1)" 30 $y 26 26 11 "#B45309" "Bold"))
        $form.Controls.Add((New-Text $steps[$i] 62 $y 434 26 11 "#111827"))
    }
    $later = New-Button "Remind me in 10 min" 168 190 "#F3F4F6" "#111827"
    $ok = New-Button "Got it" 372 120 "#B45309" "#FFFFFF"
    $later.Add_Click({ $form.Tag = 10; $form.Close() })
    $ok.Add_Click({ $form.Tag = 0; $form.Close() })
    $form.Controls.AddRange(@($later, $ok))
    $form.AcceptButton = $ok
    $form.Tag = 0
    $form.Add_Paint({ $_.Graphics.DrawRectangle((New-Object System.Drawing.Pen((Color "#B45309"), 2)), 1, 1, $this.ClientSize.Width - 2, $this.ClientSize.Height - 2) })

    if ($Render) {
        $form.StartPosition = "Manual"; $form.Location = "-4000,-4000"; $form.Show()
        $bmp = New-Object System.Drawing.Bitmap($form.Width, $form.Height)
        $form.DrawToBitmap($bmp, (New-Object System.Drawing.Rectangle(0, 0, $form.Width, $form.Height)))
        $bmp.Save($Render); $form.Close()
        return 0
    }

    # Stay above every other window, including other topmost ones opened later.
    $pin = New-Object System.Windows.Forms.Timer -Property @{ Interval = 500 }
    $pin.Add_Tick({ [void][Osg.Win32]::SetWindowPos($form.Handle, [IntPtr](-1), 0, 0, 0, 0, 0x53) })
    $form.Add_Shown({
            [void][Osg.Win32]::SetForegroundWindow($form.Handle)
            $form.Activate()
            $pin.Start()
            [System.Media.SystemSounds]::Exclamation.Play()
        })
    [void]$form.ShowDialog()
    $pin.Dispose()
    $minutes = [int]$form.Tag
    $form.Dispose()
    $minutes
}

if ($Test -or $Render) { [void](Show-Warning); return }

$quietUntil = $null # MaxValue: dismissed for this Studio run
while ($true) {
    $studio = @(Get-Process ServiceStudio -ErrorAction SilentlyContinue)
    if ($studio.Count -eq 0) {
        $quietUntil = $null
    }
    elseif ((-not $quietUntil -or (Get-Date) -ge $quietUntil) -and
        ((Get-Date) - ($studio | Sort-Object StartTime | Select-Object -First 1).StartTime).TotalSeconds -gt 120 -and
        -not (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)) {
        $minutes = Show-Warning
        $quietUntil = if ($minutes) { (Get-Date).AddMinutes($minutes) } else { [datetime]::MaxValue }
    }
    Start-Sleep -Seconds 15
}
