@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo =====================================================================
echo  aoEbookToAudiobook v2 - Conda Environment Setup (audiobook_v2)
echo  Uses isolated Python 3.11 + PyTorch CUDA 12 + Official Kokoro v1.0
echo  Does NOT modify the existing v1 "audiobook" environment.
echo =====================================================================
echo.

set "CONDA_ACTIVATE="
set "CONDA_EXE="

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
    if exist "%%~D\Scripts\conda.exe" (
        if not defined CONDA_EXE (
            set "CONDA_EXE=%%~D\Scripts\conda.exe"
            set "CONDA_ACTIVATE=%%~D\Scripts\activate.bat"
        )
    )
)

if not defined CONDA_EXE (
    where conda >nul 2>nul
    if not errorlevel 1 (
        for /f "delims=" %%C in ('where conda') do (
            if not defined CONDA_EXE set "CONDA_EXE=%%C"
        )
    )
)

if not defined CONDA_EXE (
    echo [ERROR] Could not locate Conda (Miniconda/Anaconda).
    echo Please install Miniconda3 or Anaconda3 and re-run this script.
    pause
    exit /b 1
)

echo [1/5] Found Conda: %CONDA_EXE%

set "ENV_EXISTS=0"
"%CONDA_EXE%" env list | findstr /R /C:"^audiobook_v2 " /C:"\\audiobook_v2$" >nul 2>nul
if not errorlevel 1 (
    set "ENV_EXISTS=1"
)

if "!ENV_EXISTS!"=="0" (
    echo [2/5] Creating new Conda environment "audiobook_v2" with Python 3.11...
    call "%CONDA_EXE%" create -n audiobook_v2 python=3.11 -y
    if errorlevel 1 (
        echo [ERROR] Failed to create Conda environment "audiobook_v2".
        pause
        exit /b 1
    )
) else (
    echo [2/5] Conda environment "audiobook_v2" already exists. Reusing it.
)

if defined CONDA_ACTIVATE (
    call "%CONDA_ACTIVATE%" audiobook_v2
) else (
    call conda activate audiobook_v2
)
if errorlevel 1 (
    echo [ERROR] Failed to activate Conda environment "audiobook_v2".
    pause
    exit /b 1
)

python -m pip install --upgrade pip

echo.
echo [3/5] Installing PyTorch with CUDA 12.4 support (auto-fallback to CPU if unavailable)...
python -m pip install torch --index-url https://download.pytorch.org/whl/cu124
if errorlevel 1 (
    echo [Warning] CUDA 12.4 PyTorch wheel install failed. Falling back to CPU PyTorch...
    python -m pip install torch
    if errorlevel 1 (
        echo [ERROR] Failed to install PyTorch.
        pause
        exit /b 1
    )
)

echo.
echo [4/5] Installing generator\requirements.txt and spaCy en_core_web_sm...
python -m pip install -r generator\requirements.txt
if errorlevel 1 (
    echo [ERROR] Failed to install Python dependencies from generator\requirements.txt.
    pause
    exit /b 1
)

python -m spacy download en_core_web_sm
if errorlevel 1 (
    echo [Warning] spaCy en_core_web_sm download reported an error. Kokoro may fallback to espeak-ng for OOD words.
)

echo.
echo [5/5] Verifying audiobook_v2 environment...
python -c "import sys, importlib.util, importlib.metadata as ilm, torch, kokoro, misaki, spacy, espeakng_loader, soundfile, numpy, ebooklib, bs4, mobi, fitz, docx, imageio_ffmpeg; print('Python:', sys.version.split()[0]); print('PyTorch:', torch.__version__, '| CUDA available:', torch.cuda.is_available(), '| GPU:', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'); print('spaCy en_core_web_sm:', spacy.util.is_package('en_core_web_sm')); print('espeakng_loader path:', espeakng_loader.get_data_path()); installed = {d.metadata['Name'].lower() for d in ilm.distributions() if d.metadata and d.metadata.get('Name')}; bad = [p for p in ('kokoro-onnx', 'onnxruntime-gpu') if p in installed]; print('Forbidden packages present:', bad); sys.exit(1 if bad else 0)"
if errorlevel 1 (
    echo [ERROR] Environment verification failed. See output above.
    pause
    exit /b 1
)

echo.
echo =====================================================================
echo  Setup Complete! "audiobook_v2" is ready.
echo  Launch the generator with: "aoAudiobook Generator v2.bat"
echo  Launch the reader with:    "Launch Synced Reader.bat"
echo =====================================================================
pause
