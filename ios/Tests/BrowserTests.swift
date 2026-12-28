import AVFoundation
import SwiftUI
import WebKit
import XCTest
@testable import NeuraveBrowser

/// Läuft in der echten App im Simulator: echte Webansicht, echte Filter, echter Player.
@MainActor
final class BrowserTests: XCTestCase {
    private var browser: Browser { NeuraveApp.browser }
    private var ui: Interface { NeuraveApp.interface }

    private func wait(_ what: String, seconds: Double = 15, file: StaticString = #filePath, line: UInt = #line, until done: () async -> Bool) async throws {
        let end = Date.now.addingTimeInterval(seconds)
        while Date.now < end {
            if await done() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("Nicht erreicht: \(what)", file: file, line: line)
        throw CancellationError()
    }

    private func js(_ code: String, in tab: BrowserTab) async -> String { (try? await tab.webView?.evaluateJavaScript(code) as? String) ?? "" }

    private func run(_ code: String, in tab: BrowserTab) async { _ = await js(code + "; 'fertig'", in: tab) }

    /// Legt ein Bild des Fensters neben die Testergebnisse, damit man das Design ansehen kann.
    private func picture(_ name: String) async throws {
        // Der Simulator auf dem Testrechner ist langsam. Früher stünden Blätter und Zeilen noch mitten in ihrer Bewegung.
        try await Task.sleep(for: .milliseconds(2500))
        let window = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first(where: \.isKeyWindow))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        let folder = URL(filePath: "/tmp/neurave-bilder")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try XCTUnwrap(image.pngData()).write(to: folder.appending(path: "\(name).png"))
    }

    /// Ein falsch geschriebenes Symbol meldet niemand, der Knopf bleibt einfach leer.
    func testSymboleGibtEs() throws {
        let sources = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Sources")
        var names = Set<String>()
        for file in try FileManager.default.contentsOfDirectory(at: sources, includingPropertiesForKeys: nil) where file.pathExtension == "swift" {
            for line in try String(contentsOf: file, encoding: .utf8).split(separator: "\n") where line.contains(#/(systemName|systemImage|symbol): |case \.\w+: .*"/#) {
                names.formUnion(line.matches(of: #/"([a-z0-9]+(\.[a-z0-9]+)*)"/#).map { String($0.1) })
            }
        }
        names.remove("http") // Vergleich mit dem Schema, kein Symbol
        XCTAssertGreaterThan(names.count, 30)
        XCTAssertEqual(names.filter { UIImage(systemName: $0) == nil }.sorted(), [], "Diese Symbole gibt es nicht")
    }

    func testAdressen() {
        let search = { Sites.address($0, search: "google")?.absoluteString }
        XCTAssertEqual(search("wikipedia.org/wiki/Test"), "https://wikipedia.org/wiki/Test")
        XCTAssertEqual(search(" https://a.example/x?y=1 "), "https://a.example/x?y=1")
        XCTAssertEqual(search("localhost:8080/a"), "http://localhost:8080/a")
        XCTAssertEqual(search("wie alt ist die erde?"), "https://www.google.com/search?q=wie%20alt%20ist%20die%20erde%3F")
        XCTAssertEqual(search("a&b=c"), "https://www.google.com/search?q=a%26b%3Dc")
        XCTAssertTrue(search("javascript:alert(1)")!.hasPrefix("https://www.google.com/search"))
        XCTAssertTrue(search("file:///etc/passwd")!.hasPrefix("https://www.google.com/search"))
        XCTAssertNil(search("  "))
        XCTAssertEqual(Sites.site(URL(string: "https://a.b.example.co.uk/")), "example.co.uk")
        XCTAssertEqual(Sites.site(URL(string: "https://cdn.example.com/")), "example.com")
        XCTAssertEqual(Sites.site(URL(string: "http://127.0.0.1:1/")), "127.0.0.1")
    }

    func testVideolisteAusGemeinsamemCode() {
        let collector = MediaCore.shared.collector()
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhoch/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\nklein.m3u8\n"
        XCTAssertTrue(collector.add(["url": "https://cdn.example/a/master.m3u8?t=1", "body": master, "mime": "text/plain"]))
        // Unterlisten gehören zum Hauptmanifest. Das klappt nur, wenn relative Adressen richtig aufgelöst werden.
        _ = collector.add(["url": "https://cdn.example/a/hoch/index.m3u8"])
        let list = collector.list()
        XCTAssertEqual(list.map(\.url), ["https://cdn.example/a/master.m3u8?t=1"])
        XCTAssertEqual(list.first?.heights, [1080, 360])
        XCTAssertEqual(list.first?.facts, ["bis 1080p", "HLS"])
        XCTAssertEqual(list.first?.isPlayable, true)
    }

    func testFormateUndTonspuren() throws {
        func file(_ name: String) -> Video { Video(url: "https://a.example/" + name, type: "file", size: 0, drm: false, frame: "", info: nil) }
        XCTAssertEqual(file("film.webm?x=1").ownFormat, "webm")
        XCTAssertEqual(file("film").ownFormat, "mp4")
        XCTAssertEqual(file("film.webm").formats.map(\.id).prefix(4), ["webm", "mp4", "mkv", "m4a"])
        XCTAssertEqual(file("film.mp4").formats.map(\.id).prefix(3), ["mp4", "mkv", "m4a"])
        if #available(iOS 26, *) { XCTAssertEqual(file("film.mp4").formats.map(\.id).suffix(2), ["mp3", "wav"]) }

        let collector = MediaCore.shared.collector()
        let audio = ["de", "en", "de"].enumerated().map { "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"\($1)\",LANGUAGE=\"\($1)\",URI=\"\($0).m3u8\"" }.joined(separator: "\n")
        XCTAssertTrue(collector.add(["url": "https://cdn.example/m.m3u8", "body": "#EXTM3U\n\(audio)\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO=\"a\"\nv.m3u8\n", "mime": "text/plain"]))
        XCTAssertEqual(try XCTUnwrap(collector.list().first).tracks, ["de", "en"])
        XCTAssertEqual(Video.language("de"), "Deutsch")
        XCTAssertEqual(Video.language("Kommentar"), "Kommentar")
    }

    func testTabsAnheftenPrivatUndZoom() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let one = URL(string: "http://localhost:1/eins")!, two = URL(string: "http://localhost:1/zwei")!, secret = URL(string: "http://localhost:1/geheim")!
        let first = Browser(folder: folder, first: one)
        first.open(two)
        first.pin(try XCTUnwrap(first.active))
        XCTAssertEqual(first.tabs.map(\.url), [two, one], "Angeheftete stehen vorn")

        first.newPrivateTab(secret)
        let hidden = try XCTUnwrap(first.active)
        XCTAssertTrue(hidden.isPrivate)
        XCTAssertFalse(hidden.fetcher.store.isPersistent, "Cookies bleiben nur im Speicher")
        first.open(secret, from: hidden)
        XCTAssertTrue(first.active!.isPrivate, "Aus privat wird nie normal")
        first.pin(hidden)
        XCTAssertFalse(hidden.isPinned)
        first.toggleAds(in: hidden)
        first.zoom(hidden, by: 1)
        XCTAssertEqual(hidden.zoom, 1.1)
        XCTAssertTrue(first.allowsAds(on: secret, in: hidden))
        XCTAssertFalse(first.allowsAds(on: one, in: first.tabs[0]), "Private Ausnahmen gelten nur privat")
        XCTAssertEqual(first.preferences, Preferences())
        first.saveNow()
        let text = try String(contentsOf: folder.appending(path: "browser.json"), encoding: .utf8)
        XCTAssertFalse(text.contains("geheim"), "Private Tabs werden nie gespeichert")

        first.tabs.filter(\.isPrivate).forEach(first.close)
        XCTAssertTrue(first.closed.isEmpty)
        first.newPrivateTab(secret)
        XCTAssertFalse(first.allowsAds(on: secret, in: first.active!), "Mit dem letzten privaten Tab ist alles vergessen")
        XCTAssertFalse(first.active!.fetcher === hidden.fetcher)
        first.close(first.active!)

        let normal = try XCTUnwrap(first.tabs.last)
        first.zoom(normal, by: -1)
        XCTAssertEqual(first.tabs.map(\.zoom), [0.9, 0.9], "Zoom gilt für die Website")
        first.close(normal)
        XCTAssertEqual(first.tabs.map(\.url), [two])
        first.reopen()
        XCTAssertEqual(first.tabs.map(\.url), [two, one])
        first.preferences.restoreSession = false
        first.saveNow()
        let second = Browser(folder: folder)
        XCTAssertEqual(second.tabs.map(\.url), [two], "Ohne Wiederherstellen kommen nur angeheftete Tabs zurück")
        XCTAssertEqual(second.tabs.map(\.isPinned), [true])
        (first.tabs + second.tabs).forEach { $0.close() }
    }

    /// Ein angehaltener Download geht nach einem Neustart der App dort weiter, wo er war.
    func testDownloadNachNeustart() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let server = try await Server(), origin = "http://127.0.0.1:\(server.port)"
        let video = Video(url: origin + "/film.mp4", type: "file", size: 0, drm: false, frame: origin + "/rahmen", info: nil)
        let first = Downloads(folder: folder)
        for n in 1...4 { first.save(.init(video: video, height: n, title: "Neustart \(n)"), with: .shared) }
        XCTAssertEqual(first.items.map(\.state), [.queued, .running, .running, .running], "Drei laufen, der vierte wartet")
        first.items.forEach(first.pause)
        first.save(.init(video: video, height: 9, title: "Privat"), with: MediaFetcher(store: .nonPersistent(), isPrivate: true))
        first.pause(first.items[0])

        let second = Downloads(folder: folder)
        XCTAssertEqual(second.items.map(\.name), ["Neustart 4.mp4", "Neustart 3.mp4", "Neustart 2.mp4", "Neustart 1.mp4"], "Der private fehlt")
        XCTAssertEqual(Set(second.items.map(\.state)), [.paused])
        second.items.forEach(second.resume)
        try await wait("Alle fertig") { second.items.allSatisfy { $0.state == .done } }
        for item in second.items {
            let file = try XCTUnwrap(item.file)
            XCTAssertEqual(try Data(contentsOf: file).count, item.received)
            try FileManager.default.removeItem(at: file)
        }
        second.clear()
        XCTAssertTrue(second.items.isEmpty)
        first.items.forEach(first.remove)
    }

    func testSpeichernUndLaden() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let first = Browser(folder: folder)
        XCTAssertEqual(first.active?.url, Sites.google, "Google ist die Startseite")
        first.preferences.theme = "dark"
        first.toggleBookmark(URL(string: "https://de.wikipedia.org/")!, title: "Wikipedia")
        first.visited(URL(string: "https://www.tagesschau.de/")!)
        XCTAssertEqual(first.suggestions(for: "wiki").map(\.title), ["Wikipedia"])
        first.saveNow()
        let second = Browser(folder: folder)
        XCTAssertEqual(second.preferences.theme, "dark")
        XCTAssertEqual(second.bookmarks.map(\.title), ["Wikipedia"])
        XCTAssertEqual(second.history(matching: "tages").count, 1)
        XCTAssertEqual(second.tabs.map(\.url), [Sites.google])
        first.tabs.forEach { $0.close() }
        second.tabs.forEach { $0.close() }
        // Alte Dateien ohne neue Felder bleiben lesbar.
        XCTAssertEqual(try JSONDecoder().decode(Preferences.self, from: Data("{\"adblock\":false}".utf8)).search, "google")
    }

    func testAllesInDerEchtenApp() async throws {
        await ContentBlocker.shared.load()
        XCTAssertEqual(ContentBlocker.shared.status, .ready, "Beide Filterlisten übersetzt")
        XCTAssertTrue(ContentBlocker.shared.isAd(URL(string: "https://ad.doubleclick.net/x")!))
        XCTAssertFalse(ContentBlocker.shared.isAd(URL(string: "https://www.google.com/")!))
        try await picture("1-start")

        let server = try await Server()
        browser.open(URL(string: "http://localhost:\(server.port)/")!)
        let tab = try XCTUnwrap(browser.active)
        try await wait("Seite geladen") { tab.title == "Mein Testfilm" && !tab.isLoading }

        // Erkennung: im fremden Rahmen, getarnt als Text und als bloße Adresse.
        try await wait("Manifest im eingebetteten Rahmen") { tab.videos.contains { $0.url.hasSuffix("/master.m3u8") && $0.heights == [360, 180] } }
        try await wait("Getarntes Manifest") { tab.videos.contains { $0.url.hasSuffix("/getarnt.txt") && $0.type == "hls" && $0.info?.duration == 5 } }
        try await wait("Bloße Adresse nachgeladen") { tab.videos.contains { $0.url.hasSuffix("/nur-adresse.m3u8") && $0.info != nil } }

        // Werbeschutz
        let script = await js("window.werbung", in: tab)
        XCTAssertEqual(script, "blockiert", "Werbeskript")
        let slot = await js("getComputedStyle(document.querySelector('.ad-slot')).display", in: tab)
        XCTAssertEqual(slot, "none", "Werbefläche")

        try await picture("2-seite")
        ui.sheet = .videos
        try await picture("3-videos")
        ui.sheet = .menu
        try await wait("Menü sichtbar") { Dialog.top?.presentingViewController != nil }
        try await picture("4-menue")
        ui.sheet = nil
        try await Task.sleep(for: .seconds(1))
        ui.isEditing = true
        try await picture("5-eingabe")
        ui.isEditing = false

        // Popups und Weiterleitungen
        let count = browser.tabs.count
        await run("window.open('http://127.0.0.1:\(server.port)/leer')", in: tab)
        await run("setTimeout(() => location.href = 'http://ad.doubleclick.net/klick', 100)", in: tab)
        try await wait("Werbe-Weiterleitung blockiert") { tab.blocked?.host() == "ad.doubleclick.net" }
        try await picture("6-hinweis")
        XCTAssertEqual(browser.tabs.count, count, "Popup ohne Tippen blockiert")
        XCTAssertEqual(tab.title, "Mein Testfilm")
        XCTAssertEqual(tab.url?.host(), "localhost")
        XCTAssertNil(tab.failure)

        // Eigener Player: Der Testserver verlangt bei jeder Anfrage die richtige Herkunft.
        for name in ["master.m3u8", "film.mp4", "getarnt.txt"] {
            let video = try XCTUnwrap(tab.videos.first { $0.url.hasSuffix(name) } ?? (name == "film.mp4" ? Video(url: "http://127.0.0.1:\(server.port)/film.mp4", type: "file", size: 0, drm: false, frame: "http://127.0.0.1:\(server.port)/rahmen", info: nil) : nil), name)
            var failed = false
            await Player.shared.play(video, height: nil, in: tab) { failed = true }
            try await wait("Player spielt \(name)") { failed || (Player.shared.controller?.player?.currentTime().seconds ?? 0) > 0.4 }
            XCTAssertFalse(failed, name)
            if name == "master.m3u8" { try await picture("7-player") }
            Player.shared.controller?.dismiss(animated: false)
            Player.shared.stop()
            try await Task.sleep(for: .milliseconds(700))
        }

        // Speichern: aus Einzelteilen zusammengesetzt, als fertige Datei und umgewandelt. iOS muss die Dateien selbst lesen können.
        let stream = try XCTUnwrap(tab.videos.first { $0.url.hasSuffix("/master.m3u8") })
        let film = Video(url: "http://127.0.0.1:\(server.port)/film.mp4", type: "file", size: 0, drm: false, frame: "http://127.0.0.1:\(server.port)/rahmen", info: nil)
        var wishes = [(stream, ""), (film, ""), (stream, "m4a"), (film, "mkv")]
        if #available(iOS 26, *) { wishes += [(film, "mp3"), (stream, "wav")] }
        for (video, format) in wishes {
            let what = video.type + " " + format
            browser.downloads.save(.init(video: video, height: 180, format: format, title: "Mein: Film?", agent: await tab.agent()), with: tab.fetcher)
            // Anhalten und Fortsetzen darf der fertigen Datei nicht schaden.
            let item = try XCTUnwrap(browser.downloads.items.first)
            try await Task.sleep(for: .milliseconds(150))
            browser.downloads.pause(item)
            if item.state == .paused {
                try await Task.sleep(for: .milliseconds(300))
                XCTAssertEqual(item.state, .paused)
                browser.downloads.resume(item)
            }
            try await wait("Video gespeichert \(what)", seconds: 25) { !item.isBusy }
            XCTAssertNil(item.failure, what)
            XCTAssertEqual(item.progress, 1)
            let file = try XCTUnwrap(item.file, what)
            XCTAssertEqual(file.lastPathComponent, "Mein Film." + (format.isEmpty ? "mp4" : format))
            if format == "mkv" {
                // MKV liest iOS nicht selbst. Die Kennung und die Größe müssen stimmen.
                let data = try Data(contentsOf: file)
                XCTAssertEqual(data.prefix(4), Data([0x1A, 0x45, 0xDF, 0xA3]))
                XCTAssertGreaterThan(data.count, 10_000)
            } else {
                let (duration, tracks, plays) = try await AVURLAsset(url: file).load(.duration, .tracks, .isPlayable)
                XCTAssertEqual(duration.seconds, 5, accuracy: 0.3, what)
                XCTAssertEqual(Set(tracks.map(\.mediaType)), format.isEmpty ? [.video, .audio] : [.audio], what)
                XCTAssertTrue(plays, what)
            }
            if format == "m4a" {
                ui.sheet = .downloads
                try await picture("10-downloads")
                ui.sheet = nil
                try await Task.sleep(for: .milliseconds(600))
            }
            try FileManager.default.removeItem(at: file)
        }

        // Normale Navigation, Zurück und Download
        await run("(location.href = '/leer')", in: tab)
        try await wait("Normale Weiterleitung") { tab.title == "Leer" }
        XCTAssertTrue(tab.videos.isEmpty, "Neue Seite, neue Liste")
        XCTAssertTrue(tab.responds(to: Selector(("webView:contextMenuConfigurationForElement:completionHandler:"))), "Langes Drücken auf einen Link öffnet das eigene Menü")
        tab.webView?.goBack()
        try await wait("Zurück") { tab.title == "Mein Testfilm" }
        let earlier = browser.downloads.items.count
        await run("(location.href = '/datei')", in: tab)
        try await wait("Download fertig") { self.browser.downloads.items.count > earlier && self.browser.downloads.items.first?.state == .done }
        let file = try XCTUnwrap(browser.downloads.items.first?.file)
        XCTAssertEqual(try Data(contentsOf: file).count, 5000)
        try FileManager.default.removeItem(at: file)
        XCTAssertNil(tab.failure, "Ein Download ist kein Ladefehler")

        // Tabs
        await tab.takeSnapshot()
        XCTAssertNotNil(tab.snapshot)
        browser.newPrivateTab()
        try await picture("11-privat")
        let hidden = try XCTUnwrap(browser.active)
        browser.activate(tab)
        ui.setTabs(true, from: tab.snapshot)
        try await wait("Seite in ihre Karte geflogen") { self.ui.showsTabs && self.ui.flight == nil }
        try await picture("8-tabs")
        ui.setTabs(false, from: tab.snapshot)
        try await wait("Seite wieder im Vollbild") { !self.ui.showsTabs && self.ui.flight == nil }
        browser.preferences.theme = "light"
        ui.sheet = .videos
        try await picture("9-hell")
        ui.sheet = nil
        browser.preferences.theme = "system"
        browser.close(hidden)
        browser.close(tab)
        XCTAssertEqual(browser.tabs.count, count - 1)
        XCTAssertNil(tab.webView)

        // Nicht erreichbare Seite zeigt eine verständliche Meldung.
        browser.open(URL(string: "http://localhost:49998/")!)
        try await wait("Fehlermeldung") { self.browser.active?.failure != nil }
    }
}
