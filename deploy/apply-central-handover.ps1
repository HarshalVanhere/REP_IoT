$ErrorActionPreference='Stop'
$release='d1f2444956cb9927'
$archive=Join-Path $PSScriptRoot "REP-IoT-V2-$release.zip"
if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne 'EBD0D8C86D73649172A0074C7CFF39625B67C91611B35EB529EF0D7033444039'){throw 'Release archive mismatch'}
$root='C:\REP_IoT'
$backend=Join-Path $root backend
$data=Join-Path $env:USERPROFILE 'REP_IoT_V2_Data'
$base=Join-Path $data 'stage-aacbc815846b872a\release'
$stage=Join-Path $data "stage-$release"
$dest=Join-Path $stage release
$task=Get-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\'
if(@($task.Actions).Count -ne 1 -or $task.Actions[0].WorkingDirectory -ine $backend){throw 'Unexpected backend task'}
$node=$task.Actions[0].Execute.Trim('"')
$health=Invoke-RestMethod http://127.0.0.1:5000/api/health -TimeoutSec 5
if($health.database -ne 'connected' -or $health.edgeGateway -ne $false){throw 'Central database or host role unexpected'}
New-Item -ItemType Directory -Path $stage -Force|Out-Null
$acl=New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach($sid in @($me,'S-1-5-18','S-1-5-32-544')|Select-Object -Unique){
 $rule=New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($sid)),'FullControl','ContainerInherit,ObjectInherit','None','Allow')
 $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $stage -AclObject $acl
if(!(Test-Path -LiteralPath $dest)){Expand-Archive -LiteralPath $archive -DestinationPath $dest}
foreach($line in Get-Content (Join-Path $dest SHA256SUMS.txt)){
 if($line -notmatch '^([a-f0-9]{64})  (.+)$'){throw 'Invalid manifest'}
 $expected=$Matches[1];$member=Join-Path $dest $Matches[2]
 if((Get-FileHash -LiteralPath $member -Algorithm SHA256).Hash -ne $expected){throw "Release member mismatch: $member"}
}
$names=@('backend\src\config\db-setup.js','frontend\dist\index.html')
foreach($name in $names){
 $liveHash=(Get-FileHash -LiteralPath (Join-Path $root $name)).Hash
 if($liveHash -ne (Get-FileHash -LiteralPath (Join-Path $base $name)).Hash -and $liveHash -ne (Get-FileHash -LiteralPath (Join-Path $dest $name)).Hash){throw "Live file differs: $name"}
}
$snapshot=Join-Path $stage ('handover-recovery-'+[guid]::NewGuid())
New-Item -ItemType Directory -Path $snapshot|Out-Null
$dump='C:\Program Files\MySQL\MySQL Server 26.10\bin\mysqldump.exe'
if(!(Test-Path -LiteralPath $dump)){throw 'Configured central mysqldump executable missing'}
& $node (Join-Path $PSScriptRoot snapshot-central.cjs) $backend $snapshot $dump
if($LASTEXITCODE -ne 0){throw 'Database snapshot failed; no live files changed'}
& tar.exe -czf (Join-Path $snapshot central-application.tgz) -C $root backend/src backend/.env backend/package.json backend/package-lock.json frontend/dist
if($LASTEXITCODE -ne 0){throw 'Application snapshot failed; no live files changed'}
Export-ScheduledTask -TaskName 'CNC Dashboard Backend' -TaskPath '\' | Set-Content -LiteralPath (Join-Path $snapshot backend-task.xml)
# Preserve protected station profiles, acceptance records and TLS state, including
# the existing pilot credentials. All remain in the restricted snapshot directory.
$oldStage=Join-Path $data 'stage-aacbc815846b872a'
& tar.exe -czf (Join-Path $snapshot central-configuration.tgz) -C $data stage-aacbc815846b872a/profiles stage-aacbc815846b872a/central-tls
if($LASTEXITCODE -ne 0){throw 'TLS/profile snapshot failed; no live files changed'}

# Copy new hashed assets first and retain the old ones for open browser tabs.
$assets=Join-Path $dest 'frontend\dist\assets'
foreach($file in Get-ChildItem -LiteralPath $assets -File -Recurse){
 $rel=$file.FullName.Substring($assets.Length+1)
 $target=Join-Path (Join-Path $root 'frontend\dist\assets') $rel
 if(Test-Path -LiteralPath $target){if((Get-FileHash $target).Hash -ne (Get-FileHash $file.FullName).Hash){throw 'Asset collision'}}
 else{New-Item -ItemType Directory -Path (Split-Path $target) -Force|Out-Null;Copy-Item -LiteralPath $file.FullName -Destination $target}
}
$changed=@()
try{
 foreach($name in $names){
  $live=Join-Path $root $name;$next=$live+'.handover-next-'+[guid]::NewGuid()
  $before=Join-Path $snapshot ('before-'+[IO.Path]::GetFileName($name))
  Copy-Item -LiteralPath (Join-Path $dest $name) -Destination $next
  [IO.File]::Replace($next,$live,$before)
  $changed+=@{live=$live;before=$before}
 }
 $health=Invoke-RestMethod http://127.0.0.1:5000/api/health -TimeoutSec 5
 if($health.database -ne 'connected' -or $health.edgeGateway -ne $false){throw 'Post-deployment health failed'}
 $page=Invoke-WebRequest http://127.0.0.1:5000/ -UseBasicParsing -TimeoutSec 5
 $sha=[Security.Cryptography.SHA256]::Create()
 try{$servedHash=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($page.Content)))).Replace('-','')}finally{$sha.Dispose()}
 if($servedHash -ne (Get-FileHash (Join-Path $dest 'frontend\dist\index.html')).Hash){throw 'Served dashboard differs'}
 [ordered]@{release=$release;database='connected';dashboardVerified=$true;servicesRestarted=$false;controlSettingsChanged=$false;backup=$snapshot}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $snapshot deployment.json)
 Write-Output "PASS central $release dashboard and onboarding update deployed. No restart or control-setting change. Transfer recovery directory: $snapshot"
}catch{
 foreach($item in $changed){Copy-Item -LiteralPath $item.before -Destination $item.live -Force}
 throw
}
