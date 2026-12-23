@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Simulink ODE Demo Server

if "%DEMO_HOST%"=="" set "DEMO_HOST=127.0.0.1"
if "%DEMO_PORT%"=="" set "DEMO_PORT=4173"

echo ============================================================
echo   Simulink ODE Demo Server
echo   Project: %CD%
echo   URL:     http://%DEMO_HOST%:%DEMO_PORT%/
echo ============================================================

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 22 and try again.
  goto :fail
)

where pnpm >nul 2>nul
if errorlevel 1 (
  echo [setup] pnpm not found, trying corepack enable...
  call corepack enable
  where pnpm >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] pnpm not found and corepack enable failed.
    goto :fail
  )
)

if not exist "node_modules\" (
  echo [setup] Installing dependencies with pnpm install...
  call pnpm install
  if errorlevel 1 goto :fail
)

if /I not "%~1"=="/nobuild" (
  echo [1/2] Building web frontend...
  call pnpm run demo:build
  if errorlevel 1 goto :fail
)

echo [2/2] Starting server...
echo Server will be available at http://%DEMO_HOST%:%DEMO_PORT%/
echo Press Ctrl+C to stop the server.
echo.

rem Open the default browser after a short delay in a hidden helper (no extra cmd window).
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 4; Start-Process 'http://%DEMO_HOST%:%DEMO_PORT%/'"

call pnpm run demo
set "ODE_EXIT=%ERRORLEVEL%"
echo.
echo Server stopped. You can close this window.
exit /b %ODE_EXIT%

:fail
echo.
echo [ERROR] Server failed to start or exited with an error.
pause
exit /b 1
