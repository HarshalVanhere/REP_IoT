param([switch]$PreflightOnly)
$ErrorActionPreference = 'Stop'
$taskName = 'CNC Dashboard Backend'
$taskPath = '\'
$root = 'C:\REP_IoT'
$liveBackend = Join-Path $root 'backend'
$envFile = Join-Path $liveBackend '.env'
$stage = Join-Path $env:USERPROFILE 'REP_IoT_V2_Data\v2-provisional-staged'
$backup = Join-Path $env:USERPROFILE ('REP_IoT_Backups\central-provisional-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$dumpExe = 'C:\Program Files\MySQL\MySQL Server 26.10\bin\mysqldump.exe'
$mysql = 'C:\Program Files\MySQL\MySQL Server 26.10\bin\mysql.exe'
try {
  if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }
  foreach ($file in @($envFile,$mysql,$dumpExe,"$stage\sha256-manifest.txt","$stage\backend\src\server.js","$stage\frontend\dist\index.html")) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing: $file" } }
  $stageAbs = [IO.Path]::GetFullPath($stage).TrimEnd('\') + '\'
  $lines = @(Get-Content -LiteralPath "$stage\sha256-manifest.txt" | Where-Object { $_.Trim() })
  if ($lines.Count -lt 45) { throw 'Package manifest is unexpectedly short.' }
  foreach ($line in $lines) {
    if ($line -notmatch '^([a-f0-9]{64})  (.+)$') { throw 'Invalid package manifest.' }
    $expected = $Matches[1]; $name = $Matches[2]; $file = [IO.Path]::GetFullPath((Join-Path $stage $name))
    if (-not $file.StartsWith($stageAbs, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Invalid package path: $name" }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) { throw "Hash mismatch: $name" }
  }
  $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
  if ($task.State -ne 'Running' -or $task.Actions.Count -ne 1 -or $task.Actions[0].WorkingDirectory -ne $liveBackend -or $task.Actions[0].Execute.Trim('"') -ne 'C:\Program Files\nodejs\node.exe') { throw 'Scheduled task differs from the reviewed central task.' }
  $contents = [IO.File]::ReadAllText($envFile)
  foreach ($expected in @('(?m)^\s*NODE_ENV\s*=\s*production\s*$','(?m)^\s*IS_EDGE_GATEWAY\s*=\s*false\s*$','(?m)^\s*DB_HOST\s*=\s*localhost\s*$','(?m)^\s*DB_NAME\s*=\s*cnc_migrated\s*$','(?m)^\s*PULSE_V2_PRODUCTION_ENABLE\s*=\s*false\s*$','(?m)^\s*SYNC_API_KEY\s*=\s*\S+\s*$')) { if ($contents -notmatch $expected) { throw 'Live configuration differs from the reviewed central configuration.' } }
  if ($PreflightOnly) { Write-Host 'Preflight passed. No live changes made.'; return }
  $secret = Read-Host 'Enter CENTRAL MySQL root password' -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
  try { $env:MYSQL_PWD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  & $mysql --no-defaults --protocol=tcp --host=127.0.0.1 --port=3306 --user=root --batch --skip-column-names --execute='SELECT 1' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'MySQL authentication failed; no changes made.' }
  New-Item -ItemType Directory -Path $backup -ErrorAction Stop | Out-Null
  Copy-Item -LiteralPath $envFile -Destination (Join-Path $backup '.env.before')
  Stop-ScheduledTask -TaskName $taskName -TaskPath $taskPath
  Start-Sleep -Seconds 3
  if (@(Get-NetTCPConnection -State Listen -LocalPort 5000 -ErrorAction SilentlyContinue).Count -ne 0) { throw 'Port 5000 remains occupied; no deployment made.' }
  $sql = Join-Path $backup 'cnc_migrated-before.sql'; $err = Join-Path $backup 'dump.stderr'; $out = Join-Path $backup 'dump.stdout'
  $dumpArgs = @('--no-defaults','--protocol=tcp','--host=127.0.0.1','--port=3306','--user=root','--single-transaction','--quick','--set-gtid-purged=OFF','--no-tablespaces','--routines','--events','--triggers','--databases','cnc_migrated',('"--result-file={0}"' -f $sql))
  $d = Start-Process -FilePath $dumpExe -ArgumentList $dumpArgs -RedirectStandardOutput $out -RedirectStandardError $err -NoNewWindow -Wait -PassThru
  if ($d.ExitCode -ne 0 -or -not (Test-Path $sql) -or (Get-Item $sql).Length -eq 0 -or (Select-String -Path $err -Pattern '(?i)\b(error|failed|denied)\b' -Quiet)) { throw 'Database backup failed; no source files changed.' }
  (Get-FileHash -LiteralPath $sql -Algorithm SHA256).Hash | Set-Content -LiteralPath (Join-Path $backup 'database-sha256.txt')
  Move-Item -LiteralPath "$liveBackend\src" -Destination (Join-Path $backup 'src.before')
  Copy-Item -LiteralPath "$stage\backend\src" -Destination "$liveBackend\src" -Recurse
  if (Test-Path -LiteralPath "$root\frontend\dist") { Move-Item -LiteralPath "$root\frontend\dist" -Destination (Join-Path $backup 'dist.before') }
  Copy-Item -LiteralPath "$stage\frontend\dist" -Destination "$root\frontend\dist" -Recurse
  $updated = [regex]::Replace($contents,'(?m)^\s*PULSE_V2_EVENT_INGEST_ENABLE\s*=.*(?:\r?\n|$)','') + "`r`nPULSE_V2_EVENT_INGEST_ENABLE=true`r`n"
  [IO.File]::WriteAllText($envFile,$updated,[Text.UTF8Encoding]::new($false))
  Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
  Start-Sleep -Seconds 8
  $h = Invoke-RestMethod -Uri 'http://127.0.0.1:5000/api/health' -TimeoutSec 10
  if ($h.status -ne 'ok' -or $h.database -ne 'connected') { throw 'Backend health check failed; preserve evidence.' }
  Write-Host "Central provisional backend and dashboard installed; production V2 remains disabled. Backup: $backup"
  $h | ConvertTo-Json -Compress
} catch {
  Write-Error ('STOP: ' + $_.Exception.Message) -ErrorAction Continue
  Write-Host "Backup directory: $backup"
  Write-Host 'Do not rerun blindly. Preserve the database and backup; inspect whether the task stopped or files moved before recovery.'
  exit 1
} finally { Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue }
