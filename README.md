# Neurave Browser

Browser für Windows und iOS mit Videoerkennung (HLS, DASH, MP4) und Werbe-, Popup- und Weiterleitungsschutz.

- `shared/` Erkennung in der Seite (`detect.js`) und Auswertung der Manifeste (`media.js`)
- `engine/` Werbeschutz als Web Worker und Build-Skript
- `windows/` Programm in C# mit WebView2, Oberfläche in `windows/ui/`
- `ios/` App in Swift mit WKWebView, Projektbeschreibung in `ios/project.yml` (XcodeGen)
- `tests/` Tests in Node und einem echten Chromium (braucht ffmpeg und Chrome)

## Windows bauen

    npm ci
    npm run build
    npm test
    dotnet publish windows -c Release --self-contained -o dist/app
    makensis windows/installer.nsi

`NeuraveBrowser.exe --selbsttest bericht.json` prüft das fertige Programm auf einem Windows-PC.

## iOS bauen

`.github/workflows/ios.yml` baut bei Änderungen eine unsignierte IPA und testet die App im iPhone-Simulator. Beides liegt danach als Artefakt am Lauf. Auf einem Mac:

    npm ci && npm run build:ios
    cd ios && xcodegen generate && open NeuraveBrowser.xcodeproj
