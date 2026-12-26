---
name: oberflaeche
description: Vor und nach jeder Änderung an der Oberfläche des Neurave Browsers verwenden (windows/ui oder ios/Sources). Regeln lesen, feste Werte nutzen, gerenderte Bilder prüfen.
---

# Oberfläche des Neurave Browsers ändern

1. `DESIGN.md` im Projektordner ganz lesen. Diese Regeln gehen vor eigenem Geschmack und vor anderen Design-Systemen.
2. Bilder vom jetzigen Stand machen: `npm ci && npm run build`, dann `node tests/ansichten.mjs dist/vorher`.
3. Ändern. Abstände, Radien, Höhen und Schriftgrößen nur über die Variablen aus `windows/ui/base.css`, am iPhone über `Space`, `Radius` und `Size` aus `ios/Sources/Style.swift`. Vorhandene Bausteine (`.button`, `.iconbutton`, `.row`, `.setting`, `.group`) wiederverwenden. Fehlt ein Wert, erst prüfen, ob eine vorhandene Stufe passt; neue Stufen gehören in `DESIGN.md`.
4. `node --test tests/design.test.mjs tests/browser.test.mjs tests/bedienung.test.mjs` ausführen und Fehler beheben, nicht den Test lockern.
5. `node tests/ansichten.mjs dist/nachher` ausführen und die Bilder wirklich ansehen, in hell und dunkel und bei 1280, 760 und 560 px: Kanten, Weißraum, Rangfolge, Abgeschnittenes, ungewollte Umbrüche.
6. Gefundene Fehler selbst beheben und Schritt 4 und 5 für die betroffenen Ansichten wiederholen. Erst dann das Ergebnis zeigen, mit Vorher- und Nachher-Bild.

iOS-Ansichten lassen sich nur auf einem Mac oder über GitHub Actions ansehen. Ohne das offen sagen, dass sie ungesehen sind.
