; Extra steps for the Windows installer.
;
; Uninstalling removes everything the app downloaded: electron-builder's
; "deleteAppDataOnUninstall" deletes the app's data folder (models, the model
; program, chats, settings). The model program is a separate process, so it is
; stopped first; otherwise Windows would keep its files locked.

!macro customUnInit
  nsExec::Exec `powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "Get-Process llama-server -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '*\COID AI\runner\*' } | Stop-Process -Force"`
!macroend
