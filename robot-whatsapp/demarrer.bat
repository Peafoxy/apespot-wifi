@echo off
REM Lanceur du robot WhatsApp APESPOT.
REM  - Desactive le "mode edition rapide" (cliquer ne met plus le robot en pause).
REM  - Lance le robot en fenetre REDUITE (on utilise l'interface web a la place).
REM  - Ouvre l'interface  http://localhost:4300  dans le navigateur.

if "%~1"=="go" goto demarrer
reg add "HKCU\Console" /v QuickEdit /t REG_DWORD /d 0 /f >nul 2>&1
start "Robot APESPOT" /min "%~f0" go
exit /b

:demarrer
cd /d "%~dp0"
REM Ouvre l'interface dans le navigateur, apres un court delai (le temps que le robot demarre)
start "" /min cmd /c "timeout /t 6 >nul & start http://localhost:4300"
:loop
echo ============================================
echo   ROBOT WHATSAPP APESPOT
echo   Interface : http://localhost:4300
echo ============================================
echo.
node robot.js
echo.
echo Le robot s'est arrete. Redemarrage automatique dans 5 secondes...
echo (Ferme cette fenetre pour l'arreter completement.)
timeout /t 5 /nobreak >nul
goto loop
