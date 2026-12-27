@echo off
setlocal
cd /d "%~dp0"

REM Try activating "audiobook_v2" Conda environment; reader_server.py is stdlib-only so system Python also works
for %%D in (
    "%USERPROFILE%\miniconda3"
    "%USERPROFILE%\anaconda3"
    "%LOCALAPPDATA%\miniconda3"
    "%LOCALAPPDATA%\anaconda3"
    "C:\ProgramData\miniconda3"
    "C:\ProgramData\anaconda3"
    "C:\miniconda3"
    "C:\anaconda3"
) do (
    if exist "%%~D\Scripts\activate.bat" (
        if exist "%%~D\envs\audiobook_v2\python.exe" (
            call "%%~D\Scripts\activate.bat" audiobook_v2
            goto :run_server
        )
    )
)

where conda >nul 2>nul
if not errorlevel 1 (
    call conda activate audiobook_v2 2>nul
)

:run_server
REM Reads active output_dir from generator\settings.json (default: G:\My Drive\aoAudioBookOutput)
echo Starting aoEbookToAudiobook v2 Synced Reader Server...
python generator\reader_server.py %*
if errorlevel 1 (
    echo.
    echo Synced Reader server exited with an error.
    pause
)
