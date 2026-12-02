@echo off
title Day code len GitHub - Onhsg
cd /d "%~dp0"
echo ======================================================
echo    Day commit moi nhat len GitHub (origin/main)
echo ======================================================
echo.
git status -sb
echo.
git push -u origin main
echo.
echo ======================================================
echo    Hoan tat! Bam phim bat ky de dong cua so nay.
echo ======================================================
pause

