$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$source = [IO.File]::ReadAllText((Join-Path $repo 'firmware/esp32_cnc_monitor.ino'))
$begin = $source.IndexOf('uint32_t compactCheck(const CompactMetadata& m)')
$end = $source.IndexOf("`n#endif", $begin)
if ($begin -lt 0 -or $end -lt 0) { throw 'Cannot locate the actual firmware compaction functions.' }
[IO.File]::WriteAllText((Join-Path $repo 'build-check/journal_compaction_actual.h'), $source.Substring($begin, $end - $begin))
$vcvars = 'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
$testSource = Join-Path $repo 'firmware/tests/journal_firmware_freestanding.cpp'
$obj = Join-Path $repo 'build-check/journal_firmware.obj'
$exe = Join-Path $repo 'build-check/journal_firmware.exe'
$command = '"{0}" >nul && cl.exe /nologo /GS- /GR- /c /Fo:"{1}" "{2}" && link.exe /nologo /nodefaultlib /entry:mainCRTStartup /subsystem:console /out:"{3}" "{1}" && "{3}"' -f $vcvars, $obj, $testSource, $exe
cmd.exe /c $command
exit $LASTEXITCODE
