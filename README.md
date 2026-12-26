# Neurave Browser

Browser für Windows und iOS mit Videoerkennung (HLS, DASH, MP4) und Werbe-, Popup- und Weiterleitungsschutz.

- `shared/` Erkennung in der Seite (`detect.js`) und Auswertung der Manifeste (`media.js`)
- `engine/` Werbeschutz als Web Worker und Build-Skript
- `windows/` Programm in C# mit WebView2, Oberfläche in `windows/ui/`
- `ios/` App in Swift mit WKWebView, Projektbeschreibung in `ios/project.yml` (XcodeGen)
- `tests/` Tests in Node und einem echten Chromium (braucht ffmpeg und Chrome)
- `DESIGN.md` Regeln für die Oberfläche, geprüft von `tests/design.test.mjs`

## Windows bauen

    npm ci
    npm run build
    npm test
    dotnet publish windows -c Release --self-contained -o dist/app
    makensis windows/installer.nsi

Ein Tag wie `v1.1.0` startet `.github/workflows/windows.yml`: Der Installer wird gebaut und auf GitHub veröffentlicht, installierte Browser bieten ihn als Update an. Das Repository muss dafür öffentlich sein.

`NeuraveBrowser.exe --selbsttest bericht.json` prüft das fertige Programm auf einem Windows-PC.

## iOS bauen

`.github/workflows/ios.yml` baut bei Änderungen eine unsignierte IPA und testet die App im iPhone-Simulator. Beides liegt danach als Artefakt am Lauf. Auf einem Mac:

    npm ci && npm run build:ios
    cd ios && xcodegen generate && open NeuraveBrowser.xcodeproj
