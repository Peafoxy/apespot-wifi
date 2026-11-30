@echo off
REM Lanceur du robot WhatsApp APESPOT.
REM Se relance tout seul si le robot s'arrete (plantage, coupure reseau...).

REM --- Empeche que cliquer dans la fenetre mette le robot EN PAUSE ---
REM Desactive le "mode d'edition rapide" (QuickEdit) de la console Windows.
REM (sinon un simple clic dans la fenetre fige le robot = "Selection" dans le titre)
if "%~1"=="go" goto demarrer
reg query "HKCU\Console" /v QuickEdit 2>nul | find "0x0" >nul
if not errorlevel 1 goto demarrer
reg add "HKCU\Console" /v QuickEdit /t REG_DWORD /d 0 /f >nul 2>&1
start "" "%~f0" go
exit /b

:demarrer
cd /d "%~dp0"
:loop
echo ============================================
echo   ROBOT WHATSAPP APESPOT
echo ============================================
echo.
echo (Mode edition rapide desactive : cliquer dans la fenetre ne met plus le robot en pause.)
echo.
node robot.js
echo.
echo Le robot s'est arrete. Redemarrage automatique dans 5 secondes...
echo (Ferme cette fenetre pour l'arreter completement.)
timeout /t 5 /nobreak >nul
goto loop
