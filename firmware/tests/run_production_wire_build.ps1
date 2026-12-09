$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
# Generate the exact parser and helpers from the sketch first.
& (Join-Path $PSScriptRoot 'run_production_protocol_test.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$source = [IO.File]::ReadAllText((Join-Path $repo 'firmware/esp32_cnc_monitor.ino'))
$begin = $source.IndexOf('if (bytes == sizeof(record) && record.magic')
$end = $source.IndexOf('} else if (bytes != 0)', $begin)
if ($begin -lt 0 -or $end -lt 0) { throw 'Cannot locate actual v2 serializer.' }
[IO.File]::WriteAllText((Join-Path $repo 'build-check/firmware_wire_actual.h'), $source.Substring($begin, $end - $begin) + '}')
$hello = $source.IndexOf('Serial.printf("{\"type\":\"protocol_hello\"')
$helloEnd = $source.IndexOf(';', $hello)
if ($hello -lt 0 -or $helloEnd -lt 0) { throw 'Cannot locate actual production hello.' }
[IO.File]::WriteAllText((Join-Path $repo 'build-check/firmware_hello_actual.h'), $source.Substring($hello, $helloEnd - $hello + 1))
$kernelDef = Join-Path $repo 'build-check/kernel32_test.def'
$ucrtDef = Join-Path $repo 'build-check/ucrtbase_test.def'
[IO.File]::WriteAllText($kernelDef, "LIBRARY kernel32.dll`nEXPORTS`nGetStdHandle`nReadFile`nWriteFile`n")
[IO.File]::WriteAllText($ucrtDef, "LIBRARY ucrtbase.dll`nEXPORTS`n__stdio_common_vsprintf`n")
$vcvars = 'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
$sourcePath = Join-Path $repo 'firmware/tests/production_wire_harness.cpp'
$obj = Join-Path $repo 'build-check/production_wire.obj'
$exe = Join-Path $repo 'build-check/production_wire.exe'
$kernelLib = Join-Path $repo 'build-check/kernel32_test.lib'
$ucrtLib = Join-Path $repo 'build-check/ucrtbase_test.lib'
$command = '"{0}" >nul && lib.exe /nologo /def:"{1}" /machine:x64 /out:"{2}" && lib.exe /nologo /def:"{3}" /machine:x64 /out:"{4}" && cl.exe /nologo /GS- /GR- /c /Fo:"{5}" "{6}" && link.exe /nologo /nodefaultlib /entry:mainCRTStartup /subsystem:console /out:"{7}" "{5}" "{2}" "{4}"' -f $vcvars,$kernelDef,$kernelLib,$ucrtDef,$ucrtLib,$obj,$sourcePath,$exe
cmd.exe /c $command
exit $LASTEXITCODE
