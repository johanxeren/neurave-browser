# Design-Regeln des Neurave Browsers

Gilt für jede Änderung an der Oberfläche. Vorher lesen, danach mit Bildern prüfen (siehe „Prüfen“).

## Grundlage

Der Browser ist ein Werkzeug auf dem Windows-PC und eine App auf dem iPhone. Er soll ruhig wirken, denn im Mittelpunkt steht die Webseite. Darum gilt pro Gerät genau ein System, und aus den anderen kommen nur einzelne Regeln, die dort fehlen:

| Quelle | Was wir übernehmen |
|---|---|
| [Microsoft Fluent 2](https://fluent2.microsoft.design/layout) | **Hauptsystem am PC:** 4-px-Raster, Abstandsstufen, [Schriftstufen](https://fluent2.microsoft.design/typography) von Segoe UI Variable |
| [Apple HIG](https://developer.apple.com/design/human-interface-guidelines/layout) | **Hauptsystem am iPhone:** Bedienflächen ab 44 × 44 pt, dynamische Schriftgrößen. Für beide: höchstens ein bis zwei hervorgehobene Knöpfe, Kontrast ab 4,5:1 |
| [Material Design 3](https://m3.material.io/foundations/layout/canonical-examples/overview) | Seitenleiste neben der Seite („supporting pane“), Umbrüche bei 600 und 840 px, unter 600 px nur eine Fläche |
| [IBM Carbon](https://www.carbondesignsystem.com/building-blocks/foundations/spacing/overview) | Eine feste Skala für Abstände in und zwischen Bausteinen, keine Werte daneben |
| [Atlassian](https://atlassian.design/foundations/spacing) | Bedeutung der Stufen: bis 8 px innerhalb eines Bausteins, 12 bis 24 px zwischen Bausteinen, ab 32 px für ganze Bereiche |
| [Ant Design](https://ant.design/docs/spec/layout) | Zusammengehöriges 8, Verwandtes 16, Getrenntes 24 px. Das 24-Spalten-Raster ist für breite Verwaltungsseiten und passt hier nicht |

Bewusst anders als Fluent: Knöpfe und Felder haben 8 statt 4 px Radius, weil der Browser weicher wirken soll. Die Akzentfarbe kommt aus dem Neurave-Logo.

## Feste Werte am PC (`windows/ui/base.css`)

| Zweck | Variablen |
|---|---|
| Abstand | `--s-2 --s-4 --s-6 --s-8 --s-12 --s-16 --s-20 --s-24 --s-32 --s-48` (Zahl = px; 2 und 6 nur rund um Symbole und kleine Texte) |
| Radius | `--r-s` 4 in Knöpfen und Feldern, `--r-m` 8 für Knöpfe, Felder, Zeilen, Tabs, `--r-l` 12 für Menüs, `--r-xl` 16 für große Kacheln, `--r-full` für Schalter |
| Höhe | `--h-s` 24 kleinste Klickfläche, `--h-m` 32 Knöpfe und Felder, `--h-l` 36 Werkzeugleiste, `--h-row` 52 Zeile mit zwei Textzeilen |
| Schrift/Zeile | `--t-caption` 12/16, `--t-body` 14/20, `--t-subtitle` 16/22, `--t-title` 20/28, `--t-headline` 28/36, `--t-figure` 40/52. `--t-mini` 10 nur für den Buchstaben im Seitensymbol |

Schriftschnitte: normal und 600, sonst keine. Zahlen, die sich ändern, bekommen `tabular-nums`.

Radien ineinander: innen = außen minus Abstand. Beispiel: Menü 12, Abstand 4, Eintrag 8.

## Aufbau

- Tableiste 40 px, Werkzeugleiste 48 px.
- Seitenleiste 384 px, unter 840 px Fensterbreite 360 px, unter 600 px füllt sie das Fenster.
- Videoliste, auf PC und iPhone gleich: oben die Knöpfe Abspielen, Speichern und Link kopieren in einer Zeile, darunter die Auswahl von Qualität, Format und Tonspur.
- In der Seitenleiste gibt es zwei Kanten: Flächen (Hover, Suchfeld, Reiter) 8 px vom Rand, Texte und Bedienelemente 16 px. Das gilt links und rechts, in jeder Ansicht.
- Listen und Einstellungen stehen im selben Zeilenmaß von 52 px. Längere Listen bekommen Überschriften (`.group`, `.day`) statt Trennlinien.
- Texte links ausrichten. Mittig stehen nur die Startseite und der private Tab.

## Rangfolge

- Pro Ansicht höchstens ein `.button.primary`. Rang entsteht durch Farbe und Schriftschnitt, nicht durch verschieden große Knöpfe.
- Akzentfarbe nur für das, was gerade zählt: gefundene Videos, aktiver Zustand, wichtigste Aktion.
- Nebentexte `--muted` und `--t-caption`. Text braucht in Hell und Dunkel mindestens 4,5:1.
- Information nie nur über Farbe zeigen.

## Bewegung

- Nur `transform`, `translate`, `scale`, `rotate`, `opacity`, `clip-path`, mit den Kurven `--out` und `--spring` und den Hilfen in `base.js`.
- Knöpfe geben beim Drücken nach. Bei reduzierten Animationen in Windows oder iOS steht alles still.

## iPhone (`ios/Sources/Style.swift`)

- `Space` 4, 8, 12, 16, 24, 32, Rand zum Bildschirm 16. `Radius.control` 12, `Radius.surface` 16. `Size.touch` 44, `Size.bar` 60.
- Für Texte die Systemstile (`.body`, `.subheadline`, `.footnote`), damit die Schriftgröße aus den iOS-Einstellungen wirkt.

## Prüfen

1. `node --test tests/design.test.mjs` prüft feste Werte, Kanten, Knopfhöhen, Klickflächen, Kontrast und schmale Fenster.
2. `node tests/ansichten.mjs dist/ansichten` macht Bilder aller Ansichten in hell und dunkel bei 1280, 760 und 560 px.
3. Bilder ansehen: Stehen Kanten untereinander? Ist etwas abgeschnitten oder bricht es ungewollt um? Ist klar, was am wichtigsten ist? Fehler beheben und neu ansehen.
