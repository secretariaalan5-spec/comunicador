@echo off
chcp 65001 >nul
title Backstage Intercom — Servidor Local
cd /d "%~dp0server"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERRO] Node.js nao encontrado. Instale o Node.js LTS em https://nodejs.org
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Instalando dependencias do servidor...
  call npm install
)

echo.
echo Iniciando Backstage Intercom em http://localhost:3000 ...
echo Feche esta janela (ou pressione Ctrl+C) para encerrar o servidor.
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node index.js
pause
