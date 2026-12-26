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
        try await Task.sleep(for: .milliseconds(900))
        let window = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first(where: \.isKeyWindow))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        let folder = URL(filePath: "/tmp/neurave-bilder")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try XCTUnwrap(image.pngData()).write(to: folder.appending(path: "\(name).png"))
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

        // Speichern: aus Einzelteilen zusammengesetzt und als fertige Datei. iOS muss beide Dateien selbst lesen können.
        let stream = try XCTUnwrap(tab.videos.first { $0.url.hasSuffix("/master.m3u8") })
        for video in [stream, Video(url: "http://127.0.0.1:\(server.port)/film.mp4", type: "file", size: 0, drm: false, frame: "http://127.0.0.1:\(server.port)/rahmen", info: nil)] {
            browser.downloads.save(video, title: "Mein: Film?", height: 180, agent: await tab.agent())
            // Anhalten und Fortsetzen darf der fertigen Datei nicht schaden.
            let started = try XCTUnwrap(browser.downloads.items.first)
            try await Task.sleep(for: .milliseconds(150))
            browser.downloads.pause(started)
            if started.state == .paused {
                try await Task.sleep(for: .milliseconds(300))
                XCTAssertEqual(started.state, .paused)
                browser.downloads.resume(started)
            }
            try await wait("Video gespeichert \(video.type)", seconds: 25) { self.browser.downloads.items.first?.state != .running }
            let item = try XCTUnwrap(browser.downloads.items.first)
            XCTAssertNil(item.failure)
            XCTAssertEqual(item.progress, 1)
            let file = try XCTUnwrap(item.file)
            XCTAssertEqual(file.lastPathComponent, "Mein Film.mp4")
            let asset = AVURLAsset(url: file)
            let (duration, tracks, plays) = try await asset.load(.duration, .tracks, .isPlayable)
            XCTAssertEqual(duration.seconds, 5, accuracy: 0.3)
            XCTAssertEqual(Set(tracks.map(\.mediaType)), [.video, .audio])
            XCTAssertTrue(plays)
            try FileManager.default.removeItem(at: file)
        }

        // Normale Navigation, Zurück und Download
        await run("(location.href = '/leer')", in: tab)
        try await wait("Normale Weiterleitung") { tab.title == "Leer" }
        XCTAssertTrue(tab.videos.isEmpty, "Neue Seite, neue Liste")
        tab.webView?.goBack()
        try await wait("Zurück") { tab.title == "Mein Testfilm" }
        await run("(location.href = '/datei')", in: tab)
        try await wait("Download fertig") { self.browser.downloads.items.first?.state == .done }
        let file = try XCTUnwrap(browser.downloads.items.first?.file)
        XCTAssertEqual(try Data(contentsOf: file).count, 5000)
        try FileManager.default.removeItem(at: file)
        XCTAssertNil(tab.failure, "Ein Download ist kein Ladefehler")

        // Tabs
        await tab.takeSnapshot()
        XCTAssertNotNil(tab.snapshot)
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
        browser.close(tab)
        XCTAssertEqual(browser.tabs.count, count - 1)
        XCTAssertNil(tab.webView)

        // Nicht erreichbare Seite zeigt eine verständliche Meldung.
        browser.open(URL(string: "http://localhost:49998/")!)
        try await wait("Fehlermeldung") { self.browser.active?.failure != nil }
    }
}
