# Installs (or updates) the Windows scheduled task "GammaDesk watchdog", which keeps GammaDesk running without any window
# or the Claude app being open: at sign-in, and every 15 minutes on weekdays from 7:30 to 16:45, it runs watchdog.ps1.
#   powershell -ExecutionPolicy Bypass -File install-watchdog.ps1            install and run it once now
#   powershell -ExecutionPolicy Bypass -File install-watchdog.ps1 -Remove    remove it
param([switch]$Remove)
$name = 'GammaDesk watchdog'
if ($Remove) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; "Removed '$name'."; return }

$root = $PSScriptRoot
# wscript runs PowerShell with no window at all (powershell -WindowStyle Hidden still flashes one)
$vbs = Join-Path $root 'watchdog.vbs'
Set-Content -Path $vbs -Encoding ASCII -Value @(
  'Set sh = CreateObject("WScript.Shell")'
  'sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & Replace(WScript.ScriptFullName, "watchdog.vbs", "watchdog.ps1") & """", 0, True'
)
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbs`"" -WorkingDirectory $root
$logon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$day = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At 7:30am
$day.Repetition = (New-ScheduledTaskTrigger -Once -At 7:30am -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Hours 9 -Minutes 15)).Repetition
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $name -Action $action -Trigger $logon, $day -Settings $settings -Principal $principal -Force `
  -Description 'Keeps GammaDesk running: starts keep-alive.mjs hidden if the server is not answering, and alerts. See watchdog.ps1.' | Out-Null
Start-ScheduledTask -TaskName $name
"Installed '$name' and ran it once."
