@echo off
setlocal EnableDelayedExpansion

:: Set console codepage to UTF-8 agar karakter rapi
chcp 65001 >nul

:: Pastikan bekerja di direktori tempat script ini berada
cd /d "%~dp0"

title AG Multi-Account Switchboard - Extension Builder (.vsix)

echo ======================================================================
echo          AG Multi-Account Switchboard - Extension Builder
echo ======================================================================
echo.

:: Parameter Parsing
set "DO_CLEAN=0"
set "DO_INSTALL="
set "SHOW_HELP=0"
set "HAS_ARGS=0"

for %%A in (%*) do (
    set "HAS_ARGS=1"
    if /i "%%~A"=="--help" set "SHOW_HELP=1"
    if /i "%%~A"=="-h" set "SHOW_HELP=1"
    if /i "%%~A"=="help" set "SHOW_HELP=1"
    if /i "%%~A"=="--clean" set "DO_CLEAN=1"
    if /i "%%~A"=="clean" set "DO_CLEAN=1"
    if /i "%%~A"=="--install-ag" set "DO_INSTALL=ag"
    if /i "%%~A"=="-ag" set "DO_INSTALL=ag"
    if /i "%%~A"=="--install-code" set "DO_INSTALL=code"
    if /i "%%~A"=="-code" set "DO_INSTALL=code"
    if /i "%%~A"=="--install-all" set "DO_INSTALL=all"
    if /i "%%~A"=="--no-install" set "DO_INSTALL=none"
)

if "!SHOW_HELP!"=="1" goto :show_help

if "!DO_CLEAN!"=="1" (
    echo [INFO] Membersihkan direktori out\, cache build, dan file .vsix lama...
    if exist "out\" rmdir /s /q "out"
    del /f /q *.tsbuildinfo 2>nul
    del /f /q *.vsix 2>nul
    echo [OK] Pembersihan selesai.
    echo.
)

:: 1. Verifikasi instalasi Node.js
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js tidak ditemukan di sistem!
    echo Silakan install Node.js dari: https://nodejs.org/
    echo Pastikan opsi "Add to PATH" tercentang saat instalasi.
    echo.
    goto :script_end
)

:: 2. Verifikasi instalasi npm
where npm >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] npm tidak ditemukan di sistem!
    echo Pastikan instalasi Node.js Anda menyertakan npm di PATH sistem.
    echo.
    goto :script_end
)

for /f "tokens=*" %%v in ('node -v 2^>nul') do set "NODE_VER=%%v"
for /f "tokens=*" %%v in ('npm -v 2^>nul') do set "NPM_VER=%%v"
echo [INFO] Node.js terdeteksi : !NODE_VER!
echo [INFO] npm terdeteksi     : !NPM_VER!
echo.

:: 3. Verifikasi dependensi (node_modules)
if not exist "node_modules\" (
    echo [INFO] Folder 'node_modules' belum ada.
    echo [INFO] Menjalankan 'npm install' untuk mendownload dependensi proyek...
    echo.
    call npm install
    if !errorlevel! neq 0 (
        echo.
        echo [ERROR] Gagal menjalankan 'npm install'!
        echo Silakan periksa koneksi internet atau log pesan error di atas.
        echo.
        goto :script_end
    )
    echo.
    echo [OK] Dependensi berhasil diinstall!
    echo.
)

:: 4. Kompilasi & Build VSIX
echo [INFO] Memulai proses kompilasi dan pemaketan ekstensi...
echo        1. Kompilasi Extension TypeScript (tsc)
echo        2. Bundle Webview Assets (esbuild --production)
echo        3. Packaging file .vsix (vsce package)
echo.

:: Pastikan cache build tsc bersih jika file output belum ada
if not exist "out\extension.js" del /f /q *.tsbuildinfo 2>nul

call npm run package
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Proses build atau pemaketan vsce gagal!
    echo Silakan periksa pesan error di atas.
    echo.
    goto :script_end
)

:: 5. Mencari file .vsix terbaru yang dihasilkan
set "LATEST_VSIX="
for /f "delims=" %%F in ('dir /b /o-d *.vsix 2^>nul') do (
    if not defined LATEST_VSIX set "LATEST_VSIX=%%F"
)

if not defined LATEST_VSIX (
    echo.
    echo [ERROR] File .vsix tidak ditemukan setelah proses build selesai!
    echo.
    goto :script_end
)

for %%A in ("!LATEST_VSIX!") do (
    set "VSIX_NAME=%%~nxA"
    set "VSIX_PATH=%%~fA"
    set "VSIX_SIZE=%%~zA"
)
set /a VSIX_SIZE_KB=!VSIX_SIZE! / 1024

echo.
echo ======================================================================
echo [SUKSES] File ekstensi siap diinstal!
echo ======================================================================
echo Nama File : !VSIX_NAME!
echo Lokasi    : !VSIX_PATH!
echo Ukuran    : !VSIX_SIZE_KB! KB
echo ======================================================================
echo.

:: Deteksi CLI Antigravity IDE & VS Code
set "AG_CLI="
if exist "%LOCALAPPDATA%\Programs\Antigravity IDE\bin\antigravity-ide.cmd" (
    set "AG_CLI=%LOCALAPPDATA%\Programs\Antigravity IDE\bin\antigravity-ide.cmd"
) else (
    for /f "delims=" %%I in ('where antigravity-ide.cmd 2^>nul') do if not defined AG_CLI set "AG_CLI=%%~fI"
    if not defined AG_CLI for /f "delims=" %%I in ('where antigravity-ide 2^>nul') do if not defined AG_CLI set "AG_CLI=%%~fI"
)

set "CODE_CLI="
if exist "%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd" (
    set "CODE_CLI=%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd"
) else if exist "%ProgramFiles%\Microsoft VS Code\bin\code.cmd" (
    set "CODE_CLI=%ProgramFiles%\Microsoft VS Code\bin\code.cmd"
) else (
    for /f "delims=" %%I in ('where code.cmd 2^>nul') do if not defined CODE_CLI set "CODE_CLI=%%~fI"
    if not defined CODE_CLI for /f "delims=" %%I in ('where code 2^>nul') do if not defined CODE_CLI set "CODE_CLI=%%~fI"
)

:: Pilihan otomatis jika diberikan parameter
if "!DO_INSTALL!"=="ag" goto :do_install_ag
if "!DO_INSTALL!"=="code" goto :do_install_code
if "!DO_INSTALL!"=="all" goto :do_install_all
if "!DO_INSTALL!"=="none" goto :show_manual_guide

:: Menu Pilihan Interaktif
echo Mau langsung menginstal ekstensi ini ke editor Anda?
if defined AG_CLI (
    echo   [1] Install ke Antigravity IDE [Terdeteksi]
) else (
    echo   [1] Install ke Antigravity IDE [CLI tidak ditemukan]
)

if defined CODE_CLI (
    echo   [2] Install ke Visual Studio Code [Terdeteksi]
) else (
    echo   [2] Install ke Visual Studio Code [CLI tidak ditemukan]
)
echo   [3] Install ke Keduanya
echo   [4] Lewati / Selesai [Hanya simpan file .vsix]
echo.
set /p "CHOICE=Pilih opsi [1-4] (default: 1): "
if "!CHOICE!"=="" set "CHOICE=1"

if "!CHOICE!"=="1" goto :do_install_ag
if "!CHOICE!"=="2" goto :do_install_code
if "!CHOICE!"=="3" goto :do_install_all
if "!CHOICE!"=="4" goto :show_manual_guide

echo [WARNING] Opsi tidak valid. Menampilkan petunjuk instalasi manual.
goto :show_manual_guide

:do_install_all
call :install_to_ag
call :install_to_code
goto :finish_message

:do_install_ag
call :install_to_ag
goto :finish_message

:do_install_code
call :install_to_code
goto :finish_message

:install_to_ag
echo.
if not defined AG_CLI (
    echo [ERROR] CLI Antigravity IDE tidak ditemukan di sistem.
    exit /b 1
)
echo [INFO] Menginstal ekstensi ke Antigravity IDE...
call "%AG_CLI%" --install-extension "!VSIX_NAME!" --force
if !errorlevel! equ 0 (
    echo [OK] Ekstensi berhasil diinstal ke Antigravity IDE.
) else (
    echo [WARNING] Gagal menginstal ke Antigravity IDE via CLI.
)
exit /b 0

:install_to_code
echo.
if not defined CODE_CLI (
    echo [ERROR] CLI VS Code 'code' tidak ditemukan di sistem.
    exit /b 1
)
echo [INFO] Menginstal ekstensi ke Visual Studio Code...
call "%CODE_CLI%" --install-extension "!VSIX_NAME!" --force
if !errorlevel! equ 0 (
    echo [OK] Ekstensi berhasil diinstal ke Visual Studio Code.
) else (
    echo [WARNING] Gagal menginstal ke Visual Studio Code via CLI.
)
exit /b 0

:show_manual_guide
echo.
echo ----------------------------------------------------------------------
echo  Petunjuk Instalasi Manual:
echo ----------------------------------------------------------------------
echo  Metode 1 (Melalui GUI Editor):
echo    1. Buka Antigravity IDE atau VS Code.
echo    2. Masuk ke panel Extensions (tekan Ctrl+Shift+X).
echo    3. Klik ikon titik tiga (...) di pojok kanan atas panel Extensions.
echo    4. Pilih menu "Install from VSIX...".
echo    5. Arahkan dan pilih file: "!VSIX_NAME!".
echo.
echo  Metode 2 (Melalui Terminal / CMD):
echo    Antigravity IDE : antigravity-ide --install-extension "!VSIX_NAME!" --force
echo    VS Code         : code --install-extension "!VSIX_NAME!" --force
echo ----------------------------------------------------------------------
echo.
goto :finish_message

:finish_message
echo.
echo [SELESAI] Tips: Reload Window (Ctrl+R atau Developer: Reload Window) pada editor jika ekstensi sudah diinstal.
echo.
goto :script_end

:show_help
echo Penggunaan:
echo   build.bat                 : Build .vsix dan tampilkan opsi instalasi
echo   build.bat --clean         : Bersihkan folder out\ dan .vsix lama lalu build
echo   build.bat --install-ag    : Build dan langsung instal ke Antigravity IDE
echo   build.bat --install-code  : Build dan langsung instal ke VS Code
echo   build.bat --install-all   : Build dan langsung instal ke Antigravity dan VS Code
echo   build.bat --no-install    : Hanya build file .vsix tanpa instal
echo   build.bat --help          : Tampilkan panduan ini
echo.
goto :script_end

:script_end
if "!HAS_ARGS!"=="0" (
    echo.
    echo Tekan tombol apa saja untuk keluar...
    pause >nul
)
exit /b 0
