$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$source = [IO.File]::ReadAllText((Join-Path $repo 'firmware/esp32_cnc_monitor.ino'))
$helpers = $source.IndexOf('void formatEventId(')
$helpersEnd = $source.IndexOf("`n#endif", $helpers)
$parser = $source.IndexOf('void parseCommand(const char* line)')
$parserEnd = $source.IndexOf("`n/**", $parser)
if ($helpers -lt 0 -or $helpersEnd -lt 0 -or $parser -lt 0 -or $parserEnd -lt 0) { throw 'Cannot locate firmware protocol functions.' }
[IO.File]::WriteAllText((Join-Path $repo 'build-check/firmware_protocol_actual.h'), $source.Substring($helpers, $helpersEnd - $helpers) + "`n" + $source.Substring($parser, $parserEnd - $parser))
$vcvars = 'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
$testSource = Join-Path $repo 'firmware/tests/production_protocol_freestanding.cpp'
$obj = Join-Path $repo 'build-check/firmware_protocol.obj'
$exe = Join-Path $repo 'build-check/firmware_protocol.exe'
$command = '"{0}" >nul && cl.exe /nologo /GS- /GR- /c /Fo:"{1}" "{2}" && link.exe /nologo /nodefaultlib /entry:mainCRTStartup /subsystem:console /out:"{3}" "{1}" && "{3}"' -f $vcvars, $obj, $testSource, $exe
cmd.exe /c $command
exit $LASTEXITCODE
