' ============================================================
'  LANCEUR INVISIBLE DU ROBOT WHATSAPP APESPOT
'  Double-cliquez sur ce fichier pour demarrer le robot.
'  Aucune fenetre noire ne s'ouvre : seulement l'interface web.
'  Interface : http://localhost:4300
' ============================================================
Option Explicit
Dim sh, fso, ici
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
ici = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = ici

' Lance le moteur du robot en arriere-plan, fenetre totalement cachee.
'   0     = aucune fenetre
'   False = ne pas attendre, continuer tout de suite
sh.Run "cmd /c """ & ici & "\robot-silencieux.bat""", 0, False

' Laisse le temps au robot de demarrer, puis ouvre l'interface dans le navigateur.
WScript.Sleep 7000
sh.Run "http://localhost:4300", 1, False
