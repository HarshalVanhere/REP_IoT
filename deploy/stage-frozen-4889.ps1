# Central host only. Run from the extracted staging kit.
$ErrorActionPreference = 'Stop'
$live = 'C:\REP_IoT\backend'
$dst = Join-Path $env:USERPROFILE 'REP_IoT_V2_Data\stage-4889e66ca378b306'
$archive = Join-Path $PSScriptRoot 'REP-IoT-V2-4889e66ca378b306.zip'
$cert = Join-Path $PSScriptRoot 'gateway-4889e66ca378b306.crt'
if ((Get-FileHash $archive).Hash -ne '0400D1C0048C3907A0175EAE3DB4E86C69D144FC8F93D57C381C6B0CAB8E0567' -or
    (Get-FileHash $cert).Hash -ne '086EA89A50BC1703497EDB97DBB7D7CB6247CDB73CC36E684EAB88A33103D33D') { throw 'Staging input hash mismatch' }
$task = Get-ScheduledTask -TaskPath '\' -TaskName 'CNC Dashboard Backend'
if (@($task.Actions).Count -ne 1 -or $task.Actions[0].WorkingDirectory -ine $live) { throw 'Unexpected task identity' }
$node = $task.Actions[0].Execute.Trim('"')
$dump = 'C:\Program Files\MySQL\MySQL Server 26.10\bin\mysqldump.exe'
if (!(Test-Path $dump) -or (Test-Path $dst)) { throw 'Missing dump tool or occupied stage directory' }
New-Item -ItemType Directory -Path $dst | Out-Null
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
icacls $dst /inheritance:r /grant:r ("${me}:(OI)(CI)F") | Out-Null
if ($LASTEXITCODE) { throw 'Stage ACL failed' }
Expand-Archive -LiteralPath $archive -DestinationPath "$dst\release"
foreach ($line in Get-Content "$dst\release\SHA256SUMS.txt") {
  if ($line -notmatch '^([a-f0-9]{64})  (.+)$') { throw 'Invalid manifest' }
  if ((Get-FileHash -LiteralPath (Join-Path "$dst\release" $Matches[2])).Hash -ne $Matches[1]) { throw 'Member hash mismatch' }
}
Copy-Item -LiteralPath $cert -Destination "$dst\gateway.crt"
$previousNodePath = $env:NODE_PATH
try {
  $env:NODE_PATH = "$live\node_modules"
  & $node "$dst\release\deploy\backup-database-cli.mjs" --env "$live\.env" --dump $dump --flavor mysql --destination "$dst\backup" --database cnc_migrated
  if ($LASTEXITCODE) { throw 'Central snapshot failed' }
} finally { $env:NODE_PATH = $previousNodePath }
& tar.exe -czf "$dst\backup\central-app.tgz" -C 'C:\REP_IoT' backend/src backend/.env backend/package.json backend/package-lock.json frontend/dist
if ($LASTEXITCODE) { throw 'Application snapshot failed' }
& tar.exe -tzf "$dst\backup\central-app.tgz" | Out-Null
if ($LASTEXITCODE) { throw 'Application snapshot unreadable' }
Write-Host "Staged and backed up at $dst"
Get-ChildItem "$dst\backup" -File | Get-FileHash | Select-Object Hash,Path
