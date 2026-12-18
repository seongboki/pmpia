# PMPia 외부 접속 (Cloudflare HTTPS 주소)
#  - 서버가 꺼져 있으면 켜고, 외부 접속 주소를 크게 보여 줌
#  - 고정 주소: 이 PC 에 Cloudflare 고정 터널(Windows 서비스 'cloudflared')이 있으면 $PublicUrl 사용
#    (응답이 없으면 터널 서비스를 다시 시작) · 없으면 임시 주소(trycloudflare)를 받아 씀
#  - 터널이 끊기거나 응답이 없으면 자동으로 다시 연결 (임시 주소면 새 주소를 화면 · 외부접속주소.txt 에 표시)
#  - 서버가 죽으면 자동으로 다시 켬
#  - 이 창을 닫거나 Ctrl+C 를 누르면 이 창이 켠 서버 · 임시 터널이 꺼짐
param([int]$Port = 8080, [string]$DataDir = '', [int]$CheckSec = 60, [string]$PublicUrl = 'https://pmpia.gyumin.date')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$Host.UI.RawUI.WindowTitle = 'PMPia 외부 접속 (이 창을 닫으면 외부 접속 종료)'
$root = Split-Path $PSScriptRoot -Parent
$runDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force $runDir | Out-Null
$pidFile = Join-Path $runDir "external-$Port.pids"
$cfLog = Join-Path $runDir "cloudflared-$Port.log"
$srvLog = Join-Path $runDir "server-$Port.log"
$histLog = Join-Path $runDir "external-$Port-history.log"   # 끊김 · 재연결 기록
$urlFile = Join-Path $root '외부접속주소.txt'

function Say($t, $c = 'Gray') { Write-Host $t -ForegroundColor $c }
function Listening($p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }
function Hist($t) { Add-Content -Path $histLog -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $t) -Encoding UTF8 }

# 창의 "빠른 편집 모드" 끄기 — 창 안을 마우스로 누르면 스크립트가 멈춰서 감시 · 재연결이 안 되는 문제 방지
try {
  Add-Type -Namespace PMPia -Name Con -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern System.IntPtr GetStdHandle(int h);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(System.IntPtr h, out uint m);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(System.IntPtr h, uint m);
'@
  $hIn = [PMPia.Con]::GetStdHandle(-10); $mode = 0
  if ([PMPia.Con]::GetConsoleMode($hIn, [ref]$mode)) { [void][PMPia.Con]::SetConsoleMode($hIn, ($mode -band (-bnot 0x40)) -bor 0x80) }
} catch { }

# 지난번 창을 그냥 닫아 남은 프로세스 정리
if (Test-Path $pidFile) {
  Get-Content $pidFile | ForEach-Object { if ($_ -match '^\d+$') { Stop-Process -Id ([int]$_) -Force -ErrorAction SilentlyContinue } }
  Remove-Item $pidFile -Force
  Start-Sleep -Milliseconds 800
}

$fixed = [bool]($PublicUrl -and (Get-Service cloudflared -ErrorAction SilentlyContinue))   # 고정 터널 서비스가 설치된 PC
$cf = @("$PSScriptRoot\cloudflared.exe", "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe", "$env:ProgramFiles\cloudflared\cloudflared.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $cf) { $c = Get-Command cloudflared -ErrorAction SilentlyContinue; if ($c) { $cf = $c.Source } }
if (-not $cf -and -not $fixed) {
  # 설치 없이 실행 파일만 내려받아 tools 폴더에 둠 (winget 이 없는 PC · 서버용)
  $cf = Join-Path $PSScriptRoot 'cloudflared.exe'
  Say "● cloudflared 를 내려받는 중... (약 50MB, 처음 한 번만)" Cyan
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile "$cf.part" -UseBasicParsing
    Move-Item "$cf.part" $cf -Force
    Say "  내려받기 완료: $cf" Green
  } catch {
    Remove-Item "$cf.part" -ErrorAction SilentlyContinue
    Say "cloudflared 를 내려받지 못했습니다: $($_.Exception.Message)" Red
    Say "아래 주소의 파일을 받아 이름을 cloudflared.exe 로 바꿔 $PSScriptRoot 폴더에 넣은 뒤 다시 실행하세요." Yellow
    Say "  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" Yellow
    Read-Host '엔터를 누르면 닫힙니다'; exit 1
  }
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Say 'Node.js 가 없습니다. https://nodejs.org 에서 설치하세요.' Red; Read-Host '엔터를 누르면 닫힙니다'; exit 1 }

$script:srv = $null
$script:tun = $null
$script:url = $null
function SavePids { @($script:srv, $script:tun) | Where-Object { $_ } | ForEach-Object { $_.Id } | Set-Content $pidFile }

function Start-PmServer {
  # 다시 켤 때 직전 로그(크래시 원인)를 덮어쓰지 않도록 .prev 로 보관
  foreach ($f in @($srvLog, "$srvLog.err")) { if (Test-Path $f) { Copy-Item $f "$f.prev" -Force -ErrorAction SilentlyContinue } }
  $env:PMPIA_PORT = "$Port"; $env:PMPIA_HOST = '0.0.0.0'; $env:PMPIA_TRUST_PROXY = '1'
  if ($DataDir) { $env:PMPIA_DATA_DIR = $DataDir }
  $script:srv = Start-Process node -ArgumentList "`"$root\server.js`"" -WorkingDirectory $root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $srvLog -RedirectStandardError "$srvLog.err"
  SavePids
  for ($i = 0; $i -lt 40 -and -not (Listening $Port); $i++) { Start-Sleep -Milliseconds 250 }
  if (-not (Listening $Port)) { throw "서버가 켜지지 않았습니다. 로그: $srvLog.err" }
}

function Test-Health($u, $tries) {
  for ($i = 0; $i -lt $tries; $i++) {
    try { $r = Invoke-WebRequest "$u/api/health" -UseBasicParsing -TimeoutSec 5; if ($r.StatusCode -eq 200) { return $true } } catch { }
    Start-Sleep 2
  }
  return $false
}

# 고정 터널: 서비스가 꺼져 있으면 켜고, 다시 연결할 때(restart)는 서비스를 다시 시작
function Start-FixedTunnel($restart) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $ProgressPreference = 'SilentlyContinue'
  $script:url = $PublicUrl
  try {
    $svc = Get-Service cloudflared
    if ($restart -and $svc.Status -eq 'Running') { Restart-Service cloudflared -Force }
    elseif ($svc.Status -ne 'Running') { Start-Service cloudflared }
  } catch {
    Hist "터널 서비스 시작 실패: $($_.Exception.Message)"
    Say "  Cloudflare 터널 서비스를 켜지 못했습니다. 관리자 권한으로 실행하거나 services.msc 에서 'cloudflared' 를 시작하세요." Red
    return $false
  }
  $ok = Test-Health $PublicUrl 15
  Hist "고정 주소 연결: $PublicUrl $(if ($ok) { '(응답 확인)' } else { '(응답 없음)' })"
  return $ok
}

function Start-Tunnel {
  if ($fixed) { return Start-FixedTunnel $false }
  if ($script:tun -and -not $script:tun.HasExited) { Stop-Process -Id $script:tun.Id -Force -ErrorAction SilentlyContinue }
  if (Test-Path $cfLog) { Copy-Item $cfLog "$cfLog.prev" -Force -ErrorAction SilentlyContinue }   # 끊긴 원인 확인용으로 직전 로그 보관
  Remove-Item $cfLog -ErrorAction SilentlyContinue
  $script:tun = Start-Process $cf -ArgumentList 'tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', "http://localhost:$Port" -WindowStyle Hidden -PassThru `
    -RedirectStandardError $cfLog -RedirectStandardOutput "$cfLog.out"
  SavePids
  $u = $null
  for ($i = 0; $i -lt 120 -and -not $u; $i++) {
    Start-Sleep -Milliseconds 500
    if ($script:tun.HasExited) { break }
    $m = Select-String -Path $cfLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($m) { $u = $m.Matches[0].Value }
  }
  if (-not $u) { return $false }
  $script:url = $u
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
    try { $r = Invoke-WebRequest "$u/api/health" -UseBasicParsing -TimeoutSec 5; $ok = $r.StatusCode -eq 200 } catch { Start-Sleep 2 }
  }
  Hist "터널 연결: $u $(if ($ok) { '(응답 확인)' } else { '(응답 확인 전)' })"
  return $true
}

function Show-Banner($note) {
  $lan = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|Hyper-V|VirtualBox|VMware' } |
    ForEach-Object { [pscustomobject]@{ ip = $_.IPAddress; name = $(if ($_.InterfaceAlias -match 'ZeroTier') { 'ZeroTier' } else { '내부망' }) } }
  $now = Get-Date -Format 'yyyy-MM-dd HH:mm'
  @("PMPia 접속 주소 ($now 기준 · $(if ($fixed) { '외부 주소는 고정' } else { '터널이 다시 연결되면 외부 주소가 바뀜' }))", '', "외부(인터넷): $script:url", "이 PC: http://localhost:$Port") +
    ($lan | ForEach-Object { "$($_.name): http://$($_.ip):$Port" }) | Set-Content $urlFile -Encoding UTF8
  try { Set-Clipboard -Value $script:url } catch { }
  Clear-Host
  $line = '=' * 72
  Say $line Green
  Say "   PMPia 외부 접속 중  ($now 연결)" White
  Say $line Green
  if ($note) { Say ''; Say "   ⚠ $note" Yellow }
  Say ''
  Say '   ▶ 외부(인터넷)에서 접속할 주소  —  이 주소를 전달하세요' Yellow
  Say ''
  Say "       $script:url" Cyan
  Say ''
  Say '     클립보드에 복사됨 · 외부접속주소.txt 에도 저장' DarkGray
  Say ''
  Say '   ▶ 그 밖의 주소' Yellow
  Say ("       {0,-16} http://localhost:{1}" -f '이 PC', $Port)
  $lan | ForEach-Object { Say ("       {0,-16} http://{1}:{2}" -f $_.name, $_.ip, $Port) }
  Say ''
  Say $line Green
  if ($fixed) {
    Say '   · 외부 주소는 고정입니다. 터널은 Windows 서비스로 따로 돌아가 이 창과 상관없이 유지됩니다.' White
    Say '   · 이 창이 켠 서버는 창을 닫거나 Ctrl+C 를 누르면 꺼집니다. (최소화는 괜찮음)' White
  } else {
    Say '   · 이 창을 닫거나 Ctrl+C 를 누르면 외부 접속이 끊깁니다. (최소화는 괜찮음)' White
    Say '   · 터널이 끊기면 자동으로 다시 연결합니다. 이때 외부 주소가 바뀌니 새 주소를 다시 전달하세요.' White
  }
  Say "   · 끊김 기록: data\external-$Port-history.log" White
  Say $line Green
}

$ownServer = $false
try {
  # 1) 서버
  if (Listening $Port) {
    Say "● PMPia 서버가 이미 켜져 있습니다 (포트 $Port) → 그대로 사용" Green
  } else {
    Say "● PMPia 서버를 켜는 중..." Cyan
    Start-PmServer
    $ownServer = $true
    Say "  서버 켜짐" Green
  }
  Hist "시작 (서버: $(if ($ownServer) { '이 창에서 켬' } else { '이미 켜져 있던 서버 사용' }))"

  # 2) Cloudflare 터널
  if ($fixed) {
    Say "● Cloudflare 고정 주소 확인 중... ($PublicUrl)" Cyan
    $note = if (Start-Tunnel) { '' } else { '고정 주소가 아직 응답하지 않습니다. 잠시 뒤 자동으로 다시 확인합니다.' }
  } else {
    Say "● Cloudflare 외부 주소를 받는 중... (10~30초)" Cyan
    if (-not (Start-Tunnel)) { throw "외부 주소를 받지 못했습니다. 인터넷 연결을 확인하세요. 로그: $cfLog" }
    $note = ''
  }
  Show-Banner $note
  Start-Process $script:url

  # 3) 감시: 터널 · 서버가 꺼지거나 응답이 없으면 다시 연결
  $fails = 0; $last = Get-Date; $retry = 0
  while ($true) {
    Start-Sleep 5
    if ($ownServer -and $script:srv.HasExited) {
      $errTail = (Get-Content "$srvLog.err" -Tail 5 -ErrorAction SilentlyContinue) -join ' / '
      Hist "서버가 꺼짐 (종료 코드 $($script:srv.ExitCode)) → 다시 켬. 오류 로그: $srvLog.err.prev / $errTail"
      Say "`n서버가 꺼져서 다시 켜는 중..." Yellow
      try { Start-PmServer; Say '  서버 다시 켜짐' Green } catch { Say "  $($_.Exception.Message)" Red }
    }
    $reason = $null
    if (-not $fixed -and $script:tun.HasExited) {
      $tail = (Get-Content $cfLog -Tail 3 -ErrorAction SilentlyContinue) -join ' / '
      $reason = "터널 프로그램이 종료됨 (코드 $($script:tun.ExitCode)) $tail"
    } elseif (((Get-Date) - $last).TotalSeconds -ge $CheckSec) {
      $last = Get-Date
      try { $r = Invoke-WebRequest "$script:url/api/health" -UseBasicParsing -TimeoutSec 15; if ($r.StatusCode -eq 200) { $fails = 0 } else { $fails++ } } catch { $fails++ }
      if ($fails -ge 3) { $reason = "외부 주소가 $fails 번 연속 응답 없음" }
    }
    if ($reason) {
      Hist "끊김: $reason → 다시 연결"
      Say "`n외부 연결이 끊겨 다시 연결하는 중... ($reason)" Yellow
      $fails = 0
      if ($(if ($fixed) { Start-FixedTunnel $true } else { Start-Tunnel })) {
        $retry = 0
        Show-Banner $(if ($fixed) { "$(Get-Date -Format 'HH:mm') 에 응답이 없어 터널 서비스를 다시 시작했습니다. 주소는 그대로입니다." } else { "$(Get-Date -Format 'HH:mm') 에 연결이 끊겨 다시 연결했습니다. 외부 주소가 바뀌었으니 새 주소를 전달하세요." })
      } else {
        $retry++
        $wait = [Math]::Min(300, 15 * $retry)
        Hist "다시 연결 실패 ($retry 번째) → $wait 초 뒤 재시도"
        Say "  다시 연결하지 못했습니다. $wait 초 뒤 다시 시도합니다. (인터넷 연결 확인)" Red
        Start-Sleep $wait
      }
      $last = Get-Date
    }
  }
}
catch { Say "`n오류: $($_.Exception.Message)" Red; Hist "오류로 종료: $($_.Exception.Message)" }
finally {
  if ($script:tun) { Stop-Process -Id $script:tun.Id -Force -ErrorAction SilentlyContinue }
  if ($ownServer -and $script:srv) { Stop-Process -Id $script:srv.Id -Force -ErrorAction SilentlyContinue }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
  Hist '종료'
  Say '외부 접속을 종료했습니다.' Gray
}
Read-Host '엔터를 누르면 닫힙니다'
