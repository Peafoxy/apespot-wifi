@echo off
REM ============================================================
REM  Moteur du robot WhatsApp APESPOT (mode invisible).
REM  Ce fichier est appele par lancer-robot.vbs : il tourne
REM  dans une fenetre totalement cachee et se relance tout
REM  seul si le robot s'arrete.
REM  Ne pas double-cliquer dessus directement : utilisez
REM  lancer-robot.vbs a la place.
REM ============================================================
cd /d "%~dp0"
:loop
node robot.js
timeout /t 5 /nobreak >nul
goto loop
