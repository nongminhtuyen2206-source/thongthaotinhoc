@echo off
title HSG Python Server
cd /d "%~dp0"
echo ======================================================
echo    HSG Python Server - Khoi chay may chu cuc bo
echo ======================================================
echo    Truy cap trinh duyet: http://localhost:8000
echo ======================================================
echo.
python -m uvicorn main:app --app-dir backend --host 0.0.0.0 --port 8000 --reload
pause

