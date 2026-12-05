# GammaDesk watchdog. The Windows scheduled task "GammaDesk watchdog" (see install-watchdog.ps1) runs this at sign-in and
# every 15 minutes on weekdays from 7:30 to 16:45. If the server isn't answering it starts keep-alive (hidden, so no
# window can be closed by accident) and shows a Windows notification. Log: data\watchdog.log
# Optional phone alert: put GAMMADESK_NTFY_TOPIC=<a private, hard-to-guess topic> in .env (ntfy.sh topics are public).
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$envFile = Join-Path $root '.env'
function Get-EnvValue($key) {
  if (-not (Test-Path $envFile)) { return $null }
  $m = Select-String -Path $envFile -Pattern "^\s*$key\s*=\s*[`"']?([^`"'#\r\n]+)" | Select-Object -First 1
  if ($m) { return $m.Matches[0].Groups[1].Value.Trim() } else { return $null }
}
$port = [int]$(if ($env:PORT) { $env:PORT } elseif (Get-EnvValue 'PORT') { Get-EnvValue 'PORT' } else { 5173 })
$data = $(if ($env:DATA_DIR) { $env:DATA_DIR } elseif (Get-EnvValue 'DATA_DIR') { Get-EnvValue 'DATA_DIR' } else { Join-Path $root 'data' })
New-Item -ItemType Directory -Force $data | Out-Null
$log = Join-Path $data 'watchdog.log'
$et = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId((Get-Date), 'Eastern Standard Time')

function Write-Log($msg) {
  try {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item -Force $log "$log.old" }
    Add-Content -Path $log -Value "[$($et.ToString('yyyy-MM-dd HH:mm')) ET] $msg" -Encoding utf8
  } catch { }
}
function Test-Server {
  try { return (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/healthz" -TimeoutSec 10).StatusCode -eq 200 } catch { return $false }
}
function Test-KeepAlive { return [bool](Get-NetTCPConnection -LocalPort ($port + 1000) -State Listen -ErrorAction SilentlyContinue) }
function Send-Alert($title, $text) {
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
    $esc = { param($s) [Security.SecurityElement]::Escape($s) }
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$(& $esc $title)</text><text>$(& $esc $text)</text></binding></visual></toast>")
    $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
  } catch { Write-Log "Could not show a notification: $($_.Exception.Message)" }
  $topic = Get-EnvValue 'GAMMADESK_NTFY_TOPIC'
  if ($topic) {
    try { Invoke-RestMethod -Method Post -Uri "https://ntfy.sh/$topic" -Body "$title. $text" -TimeoutSec 15 | Out-Null } catch { Write-Log "Phone alert failed: $($_.Exception.Message)" }
  }
}

if (Test-Server) { exit 0 }

$minute = $et.Hour * 60 + $et.Minute
$tradingHours = $et.DayOfWeek -notin 'Saturday', 'Sunday' -and $minute -ge 450 -and $minute -le 1005 # 7:30 to 16:45
$hadKeepAlive = Test-KeepAlive
if (-not $hadKeepAlive) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
  Start-Process -FilePath $node -ArgumentList 'keep-alive.mjs' -WorkingDirectory $root -WindowStyle Hidden
}
$up = $false
for ($i = 0; $i -lt 12 -and -not $up; $i++) { Start-Sleep -Seconds 5; $up = Test-Server }

$when = $et.ToString('h:mm tt')
if ($up -and -not $hadKeepAlive) { $msg = "GammaDesk was not running at $when ET. Started it."; $title = 'GammaDesk restarted' }
elseif ($up) { $msg = "GammaDesk was not answering at $when ET; keep-alive brought it back."; $title = 'GammaDesk recovered' }
elseif ($hadKeepAlive) { $msg = "keep-alive is running but the server has not answered for a minute at $when ET. Check data\server.log."; $title = 'GammaDesk is down' }
else { $msg = "Could not start GammaDesk at $when ET. Check data\server.log and data\watchdog.log."; $title = 'GammaDesk is down' }
Write-Log $msg
if ($tradingHours -or -not $up) { Send-Alert $title $msg }
