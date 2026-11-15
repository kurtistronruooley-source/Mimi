# Session-local build environment; does not edit machine/user environment variables.
$tcBuildRoot = 'E:\TeacherCuiToolchains\PortableBuild'
$tcCompiler = Join-Path $tcBuildRoot 'msvc\VC\Tools\MSVC\14.44.35207'
$tcSdk = Join-Path $tcBuildRoot 'microsoft.windows.sdk.cpp\c'
$tcSdkLib = Join-Path $tcBuildRoot 'microsoft.windows.sdk.cpp.x64\c'
$tcCmake = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages\Kitware.CMake_Microsoft.Winget.Source_8wekyb3d8bbwe\cmake-4.4.4-windows-x86_64\bin'
foreach ($tcExecutable in @("$tcCompiler\bin\Hostx64\x64\cl.exe", "$tcCompiler\bin\Hostx64\x64\link.exe", "$tcSdk\bin\10.0.26100.0\x64\rc.exe")) {
    if (!(Test-Path -LiteralPath $tcExecutable)) { throw 'Compiler/SDK extraction incomplete' }
    $tcSignature = Get-AuthenticodeSignature -LiteralPath $tcExecutable
    if ($tcSignature.Status -ne 'Valid' -or $tcSignature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
        throw 'Microsoft tool signature validation failed'
    }
}
$tcCargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
$env:PATH = "$tcCompiler\bin\Hostx64\x64;$tcSdk\bin\10.0.26100.0\x64;$tcCmake;$tcCargoBin;C:\Program Files\LLVM\bin;" + $env:PATH
$env:INCLUDE = "$tcCompiler\include;$tcSdk\Include\10.0.26100.0\ucrt;$tcSdk\Include\10.0.26100.0\shared;$tcSdk\Include\10.0.26100.0\um;$tcSdk\Include\10.0.26100.0\winrt"
$env:LIB = "$tcCompiler\lib\x64;$tcSdkLib\ucrt\x64;$tcSdkLib\um\x64"
$env:CARGO_HOME = Join-Path (Split-Path $PSScriptRoot -Parent) '.cargo-home'
$env:CARGO_TARGET_DIR = 'E:\TeacherCuiToolchains\Target'
# Git Bash prepends its own GNU link.exe; never let it replace the MSVC linker.
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = "$tcCompiler\bin\Hostx64\x64\link.exe"
$env:LIBCLANG_PATH = 'C:\Program Files\LLVM\bin'
$env:CMAKE_GENERATOR = 'NMake Makefiles'
$env:VSCMD_ARG_TGT_ARCH = 'x64'
$env:VSCMD_ARG_HOST_ARCH = 'x64'
$env:VCToolsInstallDir = "$tcCompiler\"
$env:VCToolsVersion = '14.44.35207'
$env:WindowsSdkDir = "$tcSdk\"
$env:WindowsSDKVersion = '10.0.26100.0\'
$env:CC = 'cl.exe'
$env:CXX = 'cl.exe'
