@echo off
rem Builds "Keepbird Setup.exe" (next to the keepbird folder) with the compiler that comes with Windows.
rem Needs Node.js on this PC: its node.exe goes inside the setup file.
setlocal
set "A=%~dp0"
set "M=%~dp0.."
if "%~1"=="" (set "OUT=%~dp0..\..\Keepbird Setup.exe") else set "OUT=%~1"
set "T=%TEMP%\keepbird-build"
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%T%" mkdir "%T%"
set "OPT=/nologo /codepage:65001 /target:winexe /optimize "/win32icon:%A%app.ico""
for /f "delims=" %%N in ('where node.exe') do if not defined NODE set "NODE=%%N"
if not defined NODE echo Node.js not found& exit /b 1
"%CSC%" %OPT% /r:System.Web.Extensions.dll "/r:%A%lib\Microsoft.Web.WebView2.Core.dll" "/r:%A%lib\Microsoft.Web.WebView2.WinForms.dll" "/res:%A%signin.js,signin" "/out:%T%\app.exe" "%A%Keepbird.cs" || exit /b 1
"%CSC%" %OPT% /define:UNINSTALL /r:System.Management.dll "/out:%T%\uninstall.exe" "/res:%A%icon.png,icon" "%A%Setup.cs" || exit /b 1
powershell -NoProfile -Command "$i=[IO.File]::OpenRead($env:NODE);$o=[IO.File]::Create($env:T+'\node.gz');$g=New-Object IO.Compression.GZipStream($o,[IO.Compression.CompressionLevel]::Optimal);$i.CopyTo($g);$g.Close();$i.Close()" || exit /b 1
set "R="/res:%T%\app.exe,Keepbird.exe" "/res:%T%\node.gz,node.exe" "/res:%T%\uninstall.exe,Uninstall.exe" "/res:%A%icon.png,icon" "/res:%A%icon.png,chat-saver\app\icon.png""
for %%F in (Microsoft.Web.WebView2.Core.dll Microsoft.Web.WebView2.WinForms.dll WebView2Loader.dll WebView2-LICENSE.txt) do call set "R=%%R%% "/res:%A%lib\%%F,%%F""
rem Inside an installed copy the folder and main file keep their first names, so old versions can update.
set "R=%R% "/res:%M%\keepbird.js,chat-saver\chat-saver.js""
for %%F in (reader.js bundle.js updater.js viewer\app.html viewer\app.css viewer\app.js viewer\paper.css viewer\lib.js) do call set "R=%%R%% "/res:%M%\%%F,chat-saver\%%F""
"%CSC%" %OPT% /r:System.Management.dll /r:Microsoft.CSharp.dll "/out:%OUT%" %R% "%A%Setup.cs" || exit /b 1
echo Built: %OUT%
