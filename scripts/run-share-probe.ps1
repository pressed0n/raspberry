# Runs the page-sharing probe against a disposable copy of the app, end to end.
#
# WHY A COPY
# The probe seeds a second user, uploads an image, creates a page with an embedded
# database, shares with the existing user, opens the unauthenticated public link,
# and revokes it. Running against a disposable copy on port 3113 keeps data/raspberry.sqlite
# untouched.
param([switch]$Before)
$ErrorActionPreference = "Stop"
$root = $PWD.Path
$qa = Join-Path $root "artifacts\qa-run-share"
$node = Join-Path $root ".tools\node-v24.22.1-win-x64\node.exe"
$env:Path = (Join-Path $root ".tools\node-v24.22.1-win-x64") + ";" + $env:Path

if (Test-Path $qa) { Remove-Item -Recurse -Force $qa -ErrorAction SilentlyContinue }

New-Item -ItemType Directory -Force -Path $qa | Out-Null
Copy-Item package.json, tsconfig.json, next.config.ts, next-env.d.ts -Destination $qa -Force
robocopy src "$qa\src" /E /NFL /NDL /NJH /NJS /NP | Out-Null
robocopy scripts "$qa\scripts" /E /XF "*.log" /NFL /NDL /NJH /NJS /NP | Out-Null
New-Item -ItemType Directory -Force -Path "$qa\data" | Out-Null
if (-not (Test-Path "$qa\node_modules")) { cmd /c mklink /J "$qa\node_modules" "$root\node_modules" | Out-Null }

if ($Before) {
  Remove-Item -Recurse -Force "$qa\src\app\api\public" -ErrorAction SilentlyContinue
  Write-Output "--- tree rebuilt WITHOUT /api/public: the probe must fail here ---"
}

$env:PORT = "3113"
$env:DATABASE_URL = "file:./data/qa.sqlite"
$env:RASPBERRY_UPLOADS_DIR = "$qa\data\uploads"
$env:RASPBERRY_AUTH_MODE = "local"
$env:RASPBERRY_LOCAL_DEV = "1"
$env:APP_ORIGIN = "http://127.0.0.1:3113"
$startServer = {
  Start-Process -FilePath $node -ArgumentList "node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", "3113" -WorkingDirectory $qa -PassThru -NoNewWindow -RedirectStandardOutput "$qa\qa.out.log" -RedirectStandardError "$qa\qa.err.log"
}
$server = & $startServer

try {
  $ready = $false
  $retried = $false
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 2
    if ($server.HasExited -and -not $retried) {
      $retried = $true
      $server = & $startServer
      continue
    }
    try {
      $health = (Invoke-WebRequest -Uri "http://127.0.0.1:3113/api/health" -UseBasicParsing -TimeoutSec 8).Content
      if ($health -match "ok") {
        Start-Sleep -Seconds 1
        if ($server.HasExited -and -not $retried) {
          $retried = $true
          $server = & $startServer
          continue
        }
        $ready = $true
        break
      }
    } catch { }
  }
  if (-not $ready) { Get-Content "$qa\qa.err.log" -Tail 20; throw "the disposable instance never became healthy" }

  $env:BASE = "http://127.0.0.1:3113"
  $env:QA_DB = "$qa\data\qa.sqlite"

  $code = 0
  foreach ($size in @(@(1400, 900), @(390, 844))) {
    Write-Output "--- $($size[0])x$($size[1]) ---"
    node scripts\verify-share.mjs $($size[0]) $($size[1])
    if ($LASTEXITCODE -ne 0) { $code = $LASTEXITCODE }
  }
  if ($code -ne 0) {
    Write-Output "--- qa.out.log ---"; if (Test-Path "$qa\qa.out.log") { Get-Content "$qa\qa.out.log" -Tail 30 }
    Write-Output "--- qa.err.log ---"; if (Test-Path "$qa\qa.err.log") { Get-Content "$qa\qa.err.log" -Tail 30 }
  }
} finally {
  try { Stop-Process -Id $server.Id -Force } catch { }
  Remove-Item -Recurse -Force $qa -ErrorAction SilentlyContinue
}

if ($Before) {
  if ($code -eq 0) {
    Write-Output "FAIL: the probe passed on the pre-fix tree -- it does not test what it claims"
    exit 1
  }
  Write-Output "OK: the probe fails on the pre-fix tree, as it must (exit $code)"
  exit 0
}
exit $code
