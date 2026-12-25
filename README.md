# Neurave Browser

Browser für Windows mit Videoerkennung (HLS, DASH, MP4) und Werbe-, Popup- und Weiterleitungsschutz. Eine iOS-App ist geplant und soll `shared/` mitnutzen.

- `shared/` Erkennung in der Seite (`detect.js`) und Auswertung der Manifeste (`media.js`)
- `engine/` Werbeschutz als Web Worker und Build-Skript
- `windows/` Programm in C# mit WebView2, Oberfläche in `windows/ui/`
- `tests/` Tests in Node und einem echten Chromium (braucht ffmpeg und Chrome)

## Bauen

    npm ci
    npm run build
    npm test
    dotnet publish windows -c Release --self-contained -o dist/app
    makensis windows/installer.nsi

`NeuraveBrowser.exe --selbsttest bericht.json` prüft das fertige Programm auf einem Windows-PC.
