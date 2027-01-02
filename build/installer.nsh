; Codara Studio: additions to the Windows uninstaller (package.json build.nsis.include).

; What src/main/open-with.ts registers for Explorer, for one file type.
!macro removeOpenWith EXT
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\CodaraStudio.Open"
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "CodaraStudio.Preview"
!macroend

; Before the app's files go, take claude-follow's line out of the user's shell
; startup files (src/main/claude-follow/uninstall-entry.ts), so a plain
; `claude` typed in another terminal is exactly as it was before Codara.
; The script runs through the app's own executable as plain Node, hidden, and
; always exits 0, so it can never block the uninstall.
;
; Never for an update: electron-updater runs the old uninstaller on its way to
; the new version, which keeps the line, and the line must not blink out.
!macro customUnInstall
  ${ifNot} ${isUpdated}
  ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar.unpacked\out\main\claude-follow-uninstall.js"
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\resources\app.asar.unpacked\out\main\claude-follow-uninstall.js"'
    Pop $0
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", n)i'
  ${endIf}

  ; Explorer's "Open in Codara Studio" and Open With entries. Never for an
  ; update either: the app registers them again only when they change.
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\CodaraStudio.Preview"
    !insertmacro removeOpenWith "png"
    !insertmacro removeOpenWith "jpg"
    !insertmacro removeOpenWith "jpeg"
    !insertmacro removeOpenWith "webp"
    !insertmacro removeOpenWith "gif"
    !insertmacro removeOpenWith "bmp"
    !insertmacro removeOpenWith "ico"
    !insertmacro removeOpenWith "avif"
    !insertmacro removeOpenWith "svg"
    !insertmacro removeOpenWith "pdf"
    !insertmacro removeOpenWith "html"
    !insertmacro removeOpenWith "htm"
    !insertmacro removeOpenWith "mp4"
    !insertmacro removeOpenWith "webm"
    !insertmacro removeOpenWith "ogv"
    !insertmacro removeOpenWith "m4v"
    !insertmacro removeOpenWith "mov"
    !insertmacro removeOpenWith "mp3"
    !insertmacro removeOpenWith "wav"
    !insertmacro removeOpenWith "ogg"
    !insertmacro removeOpenWith "oga"
    !insertmacro removeOpenWith "flac"
    !insertmacro removeOpenWith "m4a"
    !insertmacro removeOpenWith "aac"
    !insertmacro removeOpenWith "docx"
    !insertmacro removeOpenWith "docm"
    !insertmacro removeOpenWith "dotx"
    !insertmacro removeOpenWith "dotm"
    !insertmacro removeOpenWith "pptx"
    !insertmacro removeOpenWith "pptm"
    !insertmacro removeOpenWith "ppsx"
    !insertmacro removeOpenWith "ppsm"
    !insertmacro removeOpenWith "potx"
    !insertmacro removeOpenWith "potm"
    !insertmacro removeOpenWith "xlsx"
    !insertmacro removeOpenWith "xlsm"
    !insertmacro removeOpenWith "xltx"
    !insertmacro removeOpenWith "xltm"
    !insertmacro removeOpenWith "csv"
    !insertmacro removeOpenWith "tsv"
    !insertmacro removeOpenWith "psv"
    !insertmacro removeOpenWith "md"
    !insertmacro removeOpenWith "markdown"
    !insertmacro removeOpenWith "mdown"
    !insertmacro removeOpenWith "mkd"
    !insertmacro removeOpenWith "mkdn"
    !insertmacro removeOpenWith "ipynb"
    !insertmacro removeOpenWith "sqlite"
    !insertmacro removeOpenWith "sqlite3"
    !insertmacro removeOpenWith "db"
    ; Not registered any more; versions with the whiteboard did.
    !insertmacro removeOpenWith "coraboard"
  ${endIf}
!macroend
