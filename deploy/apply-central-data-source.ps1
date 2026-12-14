param(
  [Parameter(Mandatory=$true)][string]$Stage,
  [switch]$Apply,
  [switch]$ActivateData
)
# Source-only by default; -ActivateData also installs the signed data-only record.
$ErrorActionPreference='Stop'
$backend='C:\REP_IoT\backend'
$stageRoot=[IO.Path]::GetFullPath((Join-Path $env:ProgramData 'REP_IoT')).TrimEnd('\')+'\'
$Stage=[IO.Path]::GetFullPath($Stage).TrimEnd('\')
if(-not $Stage.StartsWith($stageRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'Stage is outside REP_IoT ProgramData'}
$task=Get-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'
if($task.State -ne 'Running' -or @($task.Actions).Count -ne 1 -or
   $task.Actions[0].WorkingDirectory -ine $backend -or $task.Actions[0].Arguments -ne 'src/server.js'){
  throw 'Unexpected backend task; no changes made'
}
$node=$task.Actions[0].Execute.Trim('"')
if(-not (Test-Path -LiteralPath $node -PathType Leaf)){throw 'Node executable missing'}
$scope=Get-Content -LiteralPath (Join-Path $Stage 'scope.json') -Raw|ConvertFrom-Json
$manifest=Get-Content -LiteralPath (Join-Path $Stage 'manifest.json') -Raw|ConvertFrom-Json
$expected=@{}
foreach($entry in $manifest.PSObject.Properties){
  $relative=$entry.Name.Replace('/','\')
  if($relative -notmatch '^src\\.+\.js$' -or $relative -match '(^|\\)\.\.(\\|$)'){throw 'Invalid manifest path'}
  $file=[IO.Path]::GetFullPath((Join-Path $Stage $relative))
  if(-not $file.StartsWith($Stage+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid source path'}
  if((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.Value){throw "Staged checksum mismatch: $relative"}
  $expected[$relative]=$entry.Value
}
$stagedFiles=@(Get-ChildItem -LiteralPath (Join-Path $Stage 'src') -Recurse -File)
if($expected.Count -eq 0 -or $stagedFiles.Count -ne $expected.Count){throw 'Unexpected staged file inventory'}
if(@(Get-ChildItem -LiteralPath (Join-Path $Stage 'src') -Recurse -Force|Where-Object {$_.Attributes -band [IO.FileAttributes]::ReparsePoint}).Count){throw 'Source links not allowed'}
& $node (Join-Path $PSScriptRoot 'verify-central-data-stage.cjs') $backend $Stage
if($LASTEXITCODE -ne 0){throw 'Staged scope check failed'}
$health=Invoke-RestMethod http://127.0.0.1:5000/api/health -TimeoutSec 5
if($health.status -ne 'ok' -or $health.database -ne 'connected' -or $health.edgeGateway -ne $false){throw 'Central health check failed'}
if(-not $Apply){Write-Host 'PASS preflight. Use -Apply for the backend source cutover; authorization and database are unchanged.';return}
$backup=Join-Path $Stage ('source-cutover-'+[guid]::NewGuid())
New-Item -ItemType Directory -Path $backup|Out-Null
# Inherit the protected staging ACL; no secrets are exported to the transfer kit.
Copy-Item -LiteralPath (Join-Path $backend '.env') -Destination (Join-Path $backup 'backend.env')
Export-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'|Set-Content -LiteralPath (Join-Path $backup 'task.xml') -Encoding UTF8
$envHash=(Get-FileHash -LiteralPath (Join-Path $backend '.env') -Algorithm SHA256).Hash
$expectedEnvHash=$envHash
if($ActivateData){
  $acceptance=Join-Path $env:ProgramData 'REP_IoT\acceptance-data-100ppm'
  if(-not (Test-Path -LiteralPath $acceptance)){
    New-Item -ItemType Directory -Path $acceptance|Out-Null
    Set-Acl -LiteralPath $acceptance -AclObject (Get-Acl -LiteralPath $Stage)
  }
  & $node (Join-Path $PSScriptRoot 'prepare-data-activation.cjs') prepare $backend (Join-Path $Stage 'src') $PSScriptRoot (Join-Path $backup 'activation')
  if($LASTEXITCODE -ne 0){throw 'Signed activation preflight failed; live source/settings untouched'}
  $expectedEnvHash=(Get-FileHash -LiteralPath (Join-Path $backup 'activation\env.next') -Algorithm SHA256).Hash
}
$candidate=Join-Path $backend ('src.candidate-'+[guid]::NewGuid())
Copy-Item -LiteralPath (Join-Path $Stage 'src') -Destination $candidate -Recurse
foreach($relative in $expected.Keys){
  if((Get-FileHash -LiteralPath (Join-Path $candidate $relative.Substring(4)) -Algorithm SHA256).Hash -ne $expected[$relative]){throw 'Candidate source copy failed verification'}
}
$stopped=$false;$moved=$false;$installed=$false;$envChanged=$false
try {
  Stop-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'
  $stopped=$true
  for($i=0;$i -lt 20;$i++){
    if(-not (Get-NetTCPConnection -State Listen -LocalPort 5000 -ErrorAction SilentlyContinue)){break}
    Start-Sleep -Seconds 1
  }
  if(Get-NetTCPConnection -State Listen -LocalPort 5000 -ErrorAction SilentlyContinue){throw 'Backend listener did not stop'}
  if((Get-FileHash -LiteralPath (Join-Path $backend '.env') -Algorithm SHA256).Hash -ne $envHash){throw 'Configuration changed during deployment'}
  # All move targets are explicit children of the checked backend/stage paths.
  Move-Item -LiteralPath (Join-Path $backend 'src') -Destination (Join-Path $backup 'src.before')
  $moved=$true
  Move-Item -LiteralPath $candidate -Destination (Join-Path $backend 'src')
  $installed=$true
  if($ActivateData){
    [IO.File]::Replace((Join-Path $backup 'activation\env.next'),(Join-Path $backend '.env'),(Join-Path $backup 'env.replaced'))
    $envChanged=$true
  }
  Start-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'
  $ready=$false
  for($i=0;$i -lt 30;$i++){
    Start-Sleep -Seconds 1
    try {
      $h=Invoke-RestMethod http://127.0.0.1:5000/api/health -TimeoutSec 2
      if($h.status -eq 'ok' -and $h.database -eq 'connected' -and $h.edgeGateway -eq $false){$ready=$true;break}
    }catch{}
  }
  if(-not $ready){throw 'Updated backend did not become healthy'}
  if((Get-FileHash -LiteralPath (Join-Path $backend '.env') -Algorithm SHA256).Hash -ne $expectedEnvHash){throw 'Configuration changed unexpectedly'}
  if($ActivateData){
    & $node (Join-Path $PSScriptRoot 'prepare-data-activation.cjs') verify $backend (Join-Path $backend 'src') $PSScriptRoot (Join-Path $backup 'activation')
    if($LASTEXITCODE -ne 0){throw 'Installed data authorization failed verification'}
  }
  @{status='PASS';sourceDeployed=$true;database=$h.database;authorizationChanged=[bool]$ActivateData;controlEnabled=$false;rollback=$backup;centralScopeSha256=$scope.centralScopeSha256}|ConvertTo-Json -Compress
}catch{
  $failure=$_.Exception.Message
  if($moved){
    Stop-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'
    for($i=0;$i -lt 20;$i++){
      if(-not (Get-NetTCPConnection -State Listen -LocalPort 5000 -ErrorAction SilentlyContinue)){break}
      Start-Sleep -Seconds 1
    }
    if(Get-NetTCPConnection -State Listen -LocalPort 5000 -ErrorAction SilentlyContinue){throw "Rollback cannot safely replace running source. Recovery: $backup. Original error: $failure"}
    if($installed){Move-Item -LiteralPath (Join-Path $backend 'src') -Destination (Join-Path $backup 'src.failed')}
    Move-Item -LiteralPath (Join-Path $backup 'src.before') -Destination (Join-Path $backend 'src')
  }
  if($envChanged){
    $restore=Join-Path $backend '.env.restore-data-activation'
    Copy-Item -LiteralPath (Join-Path $backup 'backend.env') -Destination $restore
    [IO.File]::Replace($restore,(Join-Path $backend '.env'),(Join-Path $backup 'env.failed'))
  }
  if($stopped){Start-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'}
  throw "Cutover failed; original source retained/restored and task start requested. Recovery: $backup. Error: $failure"
}
