import SwiftUI
import WebKit

struct Notice: Identifiable, Equatable {
    let id = UUID()
    var text: String
    var tab: BrowserTab.ID?
}

@MainActor @Observable
final class Browser {
    private(set) var tabs: [BrowserTab] = []
    private(set) var activeID: BrowserTab.ID?
    private(set) var bookmarks: [Bookmark] = []
    private(set) var visits: [String: Visit] = [:]
    private(set) var notice: Notice?
    var preferences = Preferences() {
        didSet {
            guard preferences != oldValue else { return }
            save()
            if preferences.adblock != oldValue.adblock || preferences.adsAllowed != oldValue.adsAllowed { tabs.forEach { $0.applyBlocker() } }
        }
    }
    let downloads = Downloads()

    @ObservationIgnored private let file: URL
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var hiding: Task<Void, Never>?

    init(folder: URL = .applicationSupportDirectory, first: URL? = nil) {
        file = folder.appending(path: "browser.json")
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if let data = try? Data(contentsOf: file) {
            if let state = try? JSONDecoder().decode(SavedState.self, from: data) {
                preferences = state.preferences
                bookmarks = state.bookmarks
                visits = Dictionary(state.visits.map { ($0.url, $0) }, uniquingKeysWith: { a, _ in a })
                tabs = state.tabs.compactMap { saved in URL(string: saved.url).map { BrowserTab(browser: self, url: $0, title: saved.title) } }
                activeID = tabs.indices.contains(state.active) ? tabs[state.active].id : tabs.first?.id
            } else {
                // Beschädigte Datei aufheben statt überschreiben.
                try? FileManager.default.moveItem(at: file, to: file.appendingPathExtension("defekt"))
            }
        }
        downloads.onStart = { [weak self] in self?.notify("Download gestartet: \($0)") }
        downloads.onEnd = { [weak self] in self?.notify($0) }
        if let first { open(first) } else if tabs.isEmpty { newTab() } else { active?.shown() }
        Task { [weak self] in
            await ContentBlocker.shared.load()
            self?.tabs.forEach { $0.applyBlocker() }
        }
    }

    var active: BrowserTab? { tabs.first { $0.id == activeID } }
    private var homeURL: URL? { preferences.startPage == "google" ? Sites.google : nil }

    // MARK: Tabs

    func newTab() {
        if let homeURL { open(homeURL) } else {
            let tab = BrowserTab(browser: self)
            tabs.append(tab)
            activeID = tab.id
        }
    }

    func open(_ url: URL) {
        let tab = BrowserTab(browser: self, url: url)
        tabs.insert(tab, at: tabs.firstIndex { $0.id == activeID }.map { $0 + 1 } ?? tabs.count)
        activate(tab)
    }

    /// Neues Fenster einer Seite: WebKit lädt es selbst und verlangt genau diese Konfiguration.
    func adopt(_ configuration: WKWebViewConfiguration, after parent: BrowserTab) -> WKWebView? {
        let tab = BrowserTab(browser: self)
        tab.wake(with: configuration)
        tabs.insert(tab, at: (tabs.firstIndex { $0.id == parent.id } ?? tabs.count - 1) + 1)
        activate(tab)
        return tab.webView
    }

    func activate(_ tab: BrowserTab) {
        if let old = active, old.id != tab.id { Task { await old.takeSnapshot() } }
        activeID = tab.id
        tab.shown()
        save()
    }

    func close(_ tab: BrowserTab) {
        guard let index = tabs.firstIndex(where: { $0.id == tab.id }) else { return }
        tab.close()
        tabs.remove(at: index)
        if tabs.isEmpty { newTab() } else if activeID == tab.id { activate(tabs[min(index, tabs.count - 1)]) }
        save()
    }

    func closeAll() {
        tabs.forEach { $0.close() }
        tabs = []
        newTab()
        save()
    }

    func go(_ input: String) {
        guard let url = Sites.address(input, search: preferences.search) else { return }
        if let active { active.load(url) } else { open(url) }
    }

    // MARK: Hinweise

    func notify(_ text: String, for tab: BrowserTab? = nil) {
        hiding?.cancel()
        notice = Notice(text: text, tab: tab?.id)
        hiding = Task { [weak self] in
            try? await Task.sleep(for: .seconds(tab == nil ? 3.5 : 6))
            if !Task.isCancelled { self?.notice = nil }
        }
    }
    func dismissNotice() { hiding?.cancel(); notice = nil }

    // MARK: Lesezeichen und Verlauf

    func isBookmarked(_ url: URL?) -> Bool { bookmarks.contains { $0.url == url?.absoluteString } }
    func toggleBookmark(_ url: URL, title: String) {
        if isBookmarked(url) { bookmarks.removeAll { $0.url == url.absoluteString } } else { bookmarks.append(Bookmark(url: url.absoluteString, title: title)) }
        save()
    }
    func removeBookmark(_ url: String) { bookmarks.removeAll { $0.url == url }; save() }

    func visited(_ url: URL) {
        guard preferences.saveHistory else { return }
        let key = url.absoluteString
        var visit = visits[key] ?? Visit(url: key, title: "", last: .now, count: 0)
        visit.last = .now
        visit.count += 1
        visits[key] = visit
        if visits.count > 10_000 { for old in visits.values.sorted(by: { $0.last < $1.last }).prefix(1000) { visits[old.url] = nil } }
        save()
    }
    func retitle(_ url: URL, _ title: String) {
        guard !title.isEmpty, visits[url.absoluteString] != nil else { return }
        visits[url.absoluteString]?.title = title
        save()
    }
    func forget(_ url: String) { visits[url] = nil; save() }
    func forgetAll() { visits = [:]; save() }
    func history(matching query: String) -> [Visit] {
        let words = query.split(separator: " ")
        return Array(visits.values.filter { v in words.allSatisfy { v.url.localizedCaseInsensitiveContains($0) || v.title.localizedCaseInsensitiveContains($0) } }.sorted { $0.last > $1.last }.prefix(300))
    }

    var frequent: [Link] {
        let known = Set(bookmarks.map(\.url))
        var hosts: Set<String> = []
        return visits.values.filter { $0.count > 1 && !known.contains($0.url) }.sorted { $0.count > $1.count }
            .filter { hosts.insert(Sites.host(URL(string: $0.url))).inserted }.prefix(12).map { Link(url: $0.url, title: $0.title) }
    }

    func suggestions(for query: String) -> [Link] {
        let words = query.split(separator: " ")
        guard let first = words.first else { return [] }
        func score(_ url: String, _ title: String, _ count: Int, _ last: Date, _ mark: Bool) -> Double? {
            guard words.allSatisfy({ url.localizedCaseInsensitiveContains($0) || title.localizedCaseInsensitiveContains($0) }) else { return nil }
            let start = Sites.label(URL(string: url)).hasPrefix(first.lowercased()) ? 50.0 : 0
            return start + (mark ? 15 : 0) + Double(min(count, 30)) + max(0, 20 + last.timeIntervalSinceNow / 86400) - Double(min(url.count, 200)) / 20
        }
        var found: [(Double, Link)] = bookmarks.compactMap { b in score(b.url, b.title, visits[b.url]?.count ?? 0, .distantPast, true).map { ($0, Link(url: b.url, title: b.title, isBookmark: true)) } }
        let known = Set(bookmarks.map(\.url))
        found += visits.values.compactMap { v in known.contains(v.url) ? nil : score(v.url, v.title, v.count, v.last, false).map { ($0, Link(url: v.url, title: v.title)) } }
        return found.sorted { $0.0 > $1.0 }.prefix(6).map { $0.1 }
    }

    // MARK: Seite und Daten

    func toggleAds(on url: URL?) {
        let host = Sites.host(url)
        if preferences.adsAllowed.remove(host) == nil { preferences.adsAllowed.insert(host) }
        active?.reload()
    }
    func togglePopups(on url: URL?) {
        let host = Sites.host(url)
        if preferences.popupsAllowed.remove(host) == nil { preferences.popupsAllowed.insert(host) }
    }
    func clearWebsiteData() async {
        await WKWebsiteDataStore.default().removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        notify("Cookies und Zwischenspeicher sind gelöscht.")
    }

    func save() {
        guard saving == nil else { return }
        saving = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            self?.saveNow()
        }
    }
    func saveNow() {
        saving?.cancel()
        saving = nil
        let open = tabs.filter { $0.url != nil }
        let state = SavedState(preferences: preferences, bookmarks: bookmarks, visits: Array(visits.values), tabs: open.map { SavedTab(url: $0.url!.absoluteString, title: $0.title) },
                               active: open.firstIndex { $0.id == activeID } ?? 0)
        if let data = try? JSONEncoder().encode(state) { try? data.write(to: file, options: .atomic) }
    }
}
