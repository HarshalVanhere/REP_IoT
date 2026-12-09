param([switch]$PreflightOnly)
# Run in elevated Windows PowerShell on the central server. V2 remains disabled.
# A failed migration can leave a partially migrated schema: never blindly rerun.
$ErrorActionPreference = 'Stop'
$taskName = 'CNC Dashboard Backend'
$taskPath = '\'
$live = 'C:\REP_IoT\backend'
$stage = 'C:\REP_IoT_V2\backend'
$mysql = 'C:\Program Files\MySQL\MySQL Server 26.10\bin\mysql.exe'
$dump = 'C:\Program Files\MySQL\MySQL Server 26.10\bin\mysqldump.exe'
$backupRoot = Join-Path $env:USERPROFILE 'REP_IoT_Backups'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $backupRoot "central-cutover-$stamp"
$envFile = Join-Path $live '.env'
$fragment = Join-Path $env:USERPROFILE 'REP_IoT_V2_Data\v2-disabled.env.fragment'
$backupMade = $false
try {
  if (-not ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }
  foreach ($p in @($mysql,$dump,$envFile,$fragment,"$stage\src\server.js","$stage\package.json","$stage\package-lock.json")) { if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "Required file missing: $p" } }
  $stagedSettings = @{}
  foreach ($line in [IO.File]::ReadAllLines($fragment)) {
    if ($line -match '^\s*(PULSE_V2_ACCEPTANCE_DIR|PULSE_V2_ACCEPTANCE_PUBLIC_KEY|PULSE_CLOCK_INCIDENT_SPOOL_DIR)\s*=\s*(.+?)\s*$') { $stagedSettings[$Matches[1]] = $Matches[2].Trim('"').Trim("'") }
  }
  foreach ($key in @('PULSE_V2_ACCEPTANCE_DIR','PULSE_V2_ACCEPTANCE_PUBLIC_KEY','PULSE_CLOCK_INCIDENT_SPOOL_DIR')) { if (-not $stagedSettings[$key] -or -not [IO.Path]::IsPathRooted($stagedSettings[$key]) -or -not (Test-Path -LiteralPath $stagedSettings[$key])) { throw "Missing or invalid staged path: $key" } }
  foreach ($f in @('package.json','package-lock.json')) { if ((Get-FileHash "$live\$f").Hash -ne (Get-FileHash "$stage\$f").Hash) { throw "Dependency manifest mismatch: $f" } }
  $expectedHashes = @{
    'src\services\pulseReconciliation.js' = '2476723DBE71A06C51B4A3858D09A0BC0BA4CD5BC72E0E7D118CFCE4EF7E8828'
    'migrations\001_uncertain_pulse_events.sql' = '16F95FE577D0F5D1925ABC43641170A543D395588A278A10E0142CF48F41DF51'
    'migrations\006_v2_machine_history.sql' = '40BB4D8FF3333C07EEB7D7B1E03AC48197A5D3D7B943A6A5CE5C037AD53F17DD'
    'migrations\011_v2_authorized_corrections.sql' = '20565E3F9788C8D1112966694327E848126AE9606EDB68E0985AA98B9D5A2820'
  }
  foreach ($name in $expectedHashes.Keys) { if ((Get-FileHash -LiteralPath (Join-Path $stage $name) -Algorithm SHA256).Hash -ne $expectedHashes[$name]) { throw "Staged file hash mismatch: $name" } }
  $migrationFiles = @(Get-ChildItem -LiteralPath "$stage\migrations" -File -Filter '*.sql' | Sort-Object Name)
  if ($migrationFiles.Count -ne 11 -or (($migrationFiles.Name | ForEach-Object { $_.Substring(0,3) }) -join ',') -ne '001,002,003,004,005,006,007,008,009,010,011') { throw 'Expected exactly migrations 001 through 011.' }
  $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
  if ($task.State -ne 'Running' -or $task.Actions.Count -ne 1 -or $task.Actions[0].WorkingDirectory -ne $live -or $task.Actions[0].Execute.Trim('"') -ne 'C:\Program Files\nodejs\node.exe') { throw 'Scheduled task does not match reviewed backend.' }
  $envText = [IO.File]::ReadAllText($envFile)
  if ($envText -notmatch '(?m)^\s*DB_NAME\s*=\s*cnc_migrated\s*$' -or $envText -notmatch '(?m)^\s*DB_HOST\s*=\s*localhost\s*$') { throw 'Unexpected live database configuration.' }
  $secret = Read-Host 'Enter CENTRAL MySQL root password' -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
  try { $env:MYSQL_PWD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  $client = @('--no-defaults','--protocol=tcp','--host=127.0.0.1','--port=3306','--user=root','--batch','--skip-column-names')
  $check = @(& $mysql @client '--execute=SELECT DATABASE(),VERSION(); SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=''cnc_migrated'' AND (table_name=''uncertain_pulse_events'' OR table_name LIKE ''v2\_%''); SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=''cnc_migrated'' AND table_name=''pulses'' AND column_name=''event_id'';')
  if ($LASTEXITCODE -ne 0 -or $check.Count -ne 3 -or $check[1] -ne '0' -or $check[2] -ne '0') { throw 'Database is unreachable or already partially migrated. Nothing changed.' }
  if ($PreflightOnly) { Write-Host 'Preflight passed. No task, database, backend or configuration changes were made.'; return }
  New-Item -ItemType Directory -Path $backup -ErrorAction Stop | Out-Null
  $archive = Join-Path $backup 'backend-before.tar.gz'
  & tar.exe -czf $archive -C 'C:\REP_IoT' 'backend'
  if ($LASTEXITCODE -ne 0) { throw 'Backend backup failed.' }
  & tar.exe -tzf $archive | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Backend archive verification failed.' }
  Stop-ScheduledTask -TaskName $taskName -TaskPath $taskPath
  Start-Sleep -Seconds 3
  if (@(Get-NetTCPConnection -State Listen -LocalPort 5000 -ErrorAction SilentlyContinue).Count -ne 0) { throw 'Port 5000 is still in use. No database migration was attempted.' }
  $sql = Join-Path $backup 'cnc_migrated-before.sql'
  $dumpErr = Join-Path $backup 'dump.stderr'
  $dumpOut = Join-Path $backup 'dump.stdout'
  $dumpArgs = @('--no-defaults','--protocol=tcp','--host=127.0.0.1','--port=3306','--user=root','--single-transaction','--quick','--set-gtid-purged=OFF','--no-tablespaces','--routines','--events','--triggers','--databases','cnc_migrated',('"--result-file={0}"' -f $sql))
  $d = Start-Process -FilePath $dump -ArgumentList $dumpArgs -RedirectStandardOutput $dumpOut -RedirectStandardError $dumpErr -NoNewWindow -Wait -PassThru
  if ($d.ExitCode -ne 0 -or -not (Test-Path $sql) -or (Get-Item $sql).Length -eq 0 -or (Select-String -Path $dumpErr -Pattern '(?i)\b(error|failed|denied)\b' -Quiet)) { throw 'Database backup failed or reported errors; no migrations attempted.' }
  Get-FileHash -Algorithm SHA256 $sql,$archive | Format-Table | Out-File (Join-Path $backup 'sha256.txt')
  $backupMade = $true
  foreach ($file in $migrationFiles) {
    Write-Host "Applying $($file.Name)"
    $p = Start-Process -FilePath $mysql -ArgumentList ($client + @('cnc_migrated')) -RedirectStandardInput $file.FullName -RedirectStandardError (Join-Path $backup ($file.Name+'.stderr')) -NoNewWindow -Wait -PassThru
    if ($p.ExitCode -ne 0 -or (Select-String -Path (Join-Path $backup ($file.Name+'.stderr')) -Pattern '(?i)\b(error|failed|denied)\b' -Quiet)) { throw "Migration failed: $($file.Name). Database may be partially migrated; do not rerun." }
  }
  $sourceOld = Join-Path $backup 'src-before'
  Move-Item -LiteralPath "$live\src" -Destination $sourceOld
  Copy-Item -LiteralPath "$stage\src" -Destination "$live\src" -Recurse
  $newEnv = [regex]::Replace($envText,'(?m)^\s*(NODE_ENV|PULSE_V2_PRODUCTION_ENABLE|PULSE_V2_ARCHIVE_TEST|PULSE_V2_SIMULATED_TRUST|PULSE_V2_TEST_DRIFT_PPM|PULSE_V2_ACCEPTANCE_DIR|PULSE_V2_ACCEPTANCE_PUBLIC_KEY|PULSE_CLOCK_INCIDENT_SPOOL_DIR)\s*=.*(?:\r?\n|$)','')
  $newEnv += "`r`nNODE_ENV=production`r`nPULSE_V2_PRODUCTION_ENABLE=false`r`nPULSE_V2_ARCHIVE_TEST=false`r`nPULSE_V2_SIMULATED_TRUST=false`r`nPULSE_V2_TEST_DRIFT_PPM=0`r`n"
  foreach ($key in @('PULSE_V2_ACCEPTANCE_DIR','PULSE_V2_ACCEPTANCE_PUBLIC_KEY','PULSE_CLOCK_INCIDENT_SPOOL_DIR')) { $newEnv += "$key=$($stagedSettings[$key])`r`n" }
  [IO.File]::WriteAllText($envFile,$newEnv,[Text.UTF8Encoding]::new($false))
  Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
  Start-Sleep -Seconds 8
  $health = Invoke-RestMethod -Uri 'http://127.0.0.1:5000/api/health' -TimeoutSec 10
  if ($health.status -ne 'ok' -or $health.database -ne 'connected') { throw 'Backend health check failed; preserve evidence and investigate.' }
  Write-Host "Central cutover completed with V2 disabled. Backups: $backup"
  $health | ConvertTo-Json -Compress
} catch {
  Write-Error ("STOP: " + $_.Exception.Message) -ErrorAction Continue
  Write-Host "Backup directory: $backup"
  Write-Host 'Do not rerun migrations. If any migration was attempted, preserve the partially changed database and consult the rollback runbook; restoring a database can discard changes after the backup.'
  Write-Host 'If the backend is stopped, do not restart older code against a partially migrated schema without review.'
  exit 1
} finally { Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue }
