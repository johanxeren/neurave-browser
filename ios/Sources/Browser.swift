import SwiftUI
import WebKit

struct Notice: Identifiable, Equatable {
    let id = UUID()
    var text: String
    var tab: BrowserTab.ID?
    /// Der Hinweis führt zur Liste der Downloads.
    var isDownload = false
}

@MainActor @Observable
final class Browser {
    private(set) var tabs: [BrowserTab] = []
    private(set) var activeID: BrowserTab.ID?
    private(set) var bookmarks: [Bookmark] = []
    private(set) var visits: [String: Visit] = [:]
    private(set) var notice: Notice?
    /// Zuletzt geschlossene Tabs, der jüngste am Ende. Private kommen hier nie an.
    private(set) var closed: [SavedTab] = []
    var wishes: [String: Wish] = [:]
    var preferences = Preferences() {
        didSet {
            guard preferences != oldValue else { return }
            save()
            if preferences.adblock != oldValue.adblock || preferences.adsAllowed != oldValue.adsAllowed { tabs.forEach { $0.applyBlocker() } }
        }
    }
    let downloads: Downloads

    /// Private Tabs teilen sich Cookies und Ausnahmen. Beides verschwindet mit dem letzten von ihnen.
    @ObservationIgnored private var hidden: MediaFetcher?
    private var hiddenRules = SiteRules()
    @ObservationIgnored private let file: URL
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var hiding: Task<Void, Never>?

    init(folder: URL = .applicationSupportDirectory, first: URL? = nil) {
        file = folder.appending(path: "browser.json")
        downloads = Downloads(folder: folder)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if let data = try? Data(contentsOf: file) {
            if let state = try? JSONDecoder().decode(SavedState.self, from: data) {
                preferences = state.preferences
                bookmarks = state.bookmarks
                visits = Dictionary(state.visits.map { ($0.url, $0) }, uniquingKeysWith: { a, _ in a })
                // Angeheftete Tabs kommen immer wieder.
                tabs = state.tabs.filter { $0.pinned == true || preferences.restoreSession }.compactMap { saved in
                    guard let url = URL(string: saved.url) else { return nil }
                    let tab = BrowserTab(browser: self, url: url, title: saved.title)
                    tab.isPinned = saved.pinned == true
                    return tab
                }
                activeID = tabs.indices.contains(state.active) ? tabs[state.active].id : tabs.first?.id
            } else {
                // Beschädigte Datei aufheben statt überschreiben.
                try? FileManager.default.moveItem(at: file, to: file.appendingPathExtension("defekt"))
            }
        }
        downloads.onStart = { [weak self] in self?.notify($0, isDownload: true) }
        downloads.onEnd = { [weak self] in self?.notify($0, isDownload: true) }
        if let first { open(first) } else if tabs.isEmpty { newTab() } else { active?.shown() }
        Task { [weak self] in
            await ContentBlocker.shared.load()
            self?.tabs.forEach { $0.applyBlocker() }
        }
    }

    var active: BrowserTab? { tabs.first { $0.id == activeID } }
    private var homeURL: URL? { preferences.startPage == "google" ? Sites.google : nil }

    // MARK: Tabs

    private var pins: Int { tabs.filter(\.isPinned).count }
    /// Platz direkt hinter einem Tab, aber nie zwischen den angehefteten.
    private func place(behind id: BrowserTab.ID?) -> Int { max(pins, tabs.firstIndex { $0.id == id }.map { $0 + 1 } ?? tabs.count) }

    func newTab() {
        insert(BrowserTab(browser: self, url: homeURL), behind: tabs.last?.id)
    }

    func newPrivateTab(_ url: URL? = nil) {
        let fetcher = hidden ?? MediaFetcher(store: .nonPersistent(), isPrivate: true)
        hidden = fetcher
        insert(BrowserTab(browser: self, url: url, fetcher: fetcher), behind: url == nil ? tabs.last?.id : activeID)
    }

    /// Neue Tabs aus einem privaten bleiben privat.
    func open(_ url: URL, from parent: BrowserTab? = nil) {
        insert(BrowserTab(browser: self, url: url, fetcher: parent?.fetcher), behind: parent?.id ?? activeID)
    }

    private func insert(_ tab: BrowserTab, behind id: BrowserTab.ID?) {
        tabs.insert(tab, at: place(behind: id))
        activate(tab)
    }

    /// Neues Fenster einer Seite: WebKit lädt es selbst und verlangt genau diese Konfiguration.
    func adopt(_ configuration: WKWebViewConfiguration, after parent: BrowserTab) -> WKWebView? {
        let tab = BrowserTab(browser: self, fetcher: parent.fetcher)
        tab.wake(with: configuration)
        insert(tab, behind: parent.id)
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
        retire(tab)
        tabs.remove(at: index)
        forgetHidden()
        if tabs.isEmpty { newTab() } else if activeID == tab.id { activate(tabs[min(index, tabs.count - 1)]) }
        save()
    }

    /// Angeheftete Tabs und auf Wunsch einer bleiben.
    func closeAll(except kept: BrowserTab? = nil) {
        let gone = tabs.filter { !$0.isPinned && $0.id != kept?.id }
        gone.forEach(retire)
        tabs.removeAll { tab in gone.contains { $0.id == tab.id } }
        forgetHidden()
        if tabs.isEmpty { newTab() } else if active == nil { activate(kept ?? tabs[0]) }
        save()
    }

    private func retire(_ tab: BrowserTab) {
        if !tab.isPrivate, let url = tab.url { closed = closed.suffix(24) + [SavedTab(url: url.absoluteString, title: tab.title)] }
        tab.close()
    }

    private func forgetHidden() {
        guard !tabs.contains(where: \.isPrivate) else { return }
        hidden = nil
        hiddenRules = SiteRules()
    }

    func reopen() {
        guard let last = closed.popLast(), let url = URL(string: last.url) else { return }
        insert(BrowserTab(browser: self, url: url, title: last.title), behind: activeID)
    }

    func duplicate(_ tab: BrowserTab) {
        insert(BrowserTab(browser: self, url: tab.url, title: tab.title, fetcher: tab.fetcher), behind: tab.id)
    }

    func pin(_ tab: BrowserTab) {
        guard !tab.isPrivate, let index = tabs.firstIndex(where: { $0.id == tab.id }) else { return }
        tabs.remove(at: index)
        tab.isPinned.toggle()
        // Angeheftete stehen vorn, ein gelöster Tab direkt dahinter.
        tabs.insert(tab, at: pins)
        save()
    }

    func go(_ input: String) {
        guard let url = Sites.address(input, search: preferences.search) else { return }
        if let active { active.load(url) } else { open(url) }
    }

    // MARK: Hinweise

    func notify(_ text: String, for tab: BrowserTab? = nil, isDownload: Bool = false) {
        hiding?.cancel()
        notice = Notice(text: text, tab: tab?.id, isDownload: isDownload)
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

    func allowsAds(on url: URL?, in tab: BrowserTab) -> Bool { preferences.adsAllowed.contains(Sites.host(url)) != (tab.isPrivate && hiddenRules.ads.contains(Sites.host(url))) }
    func allowsPopups(on url: URL?, in tab: BrowserTab) -> Bool { preferences.popupsAllowed.contains(Sites.host(url)) != (tab.isPrivate && hiddenRules.popups.contains(Sites.host(url))) }

    /// In privaten Tabs gilt das Umschalten nur, bis sie geschlossen sind.
    func toggleAds(in tab: BrowserTab) {
        let host = Sites.host(tab.url)
        if tab.isPrivate { hiddenRules.ads.formSymmetricDifference([host]) } else { preferences.adsAllowed.formSymmetricDifference([host]) }
        tab.applyBlocker()
        tab.reload()
    }
    func togglePopups(in tab: BrowserTab) {
        let host = Sites.host(tab.url)
        if tab.isPrivate { hiddenRules.popups.formSymmetricDifference([host]) } else { preferences.popupsAllowed.formSymmetricDifference([host]) }
    }

    static let zoomSteps = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
    func zoom(on url: URL?, in tab: BrowserTab) -> Double { (tab.isPrivate ? hiddenRules.zoom : preferences.zoom)[Sites.host(url)] ?? 1 }
    /// by: 1 größer, -1 kleiner, 0 zurück auf 100 %. Gilt für alle Tabs mit dieser Seite.
    func zoom(_ tab: BrowserTab, by step: Int) {
        let host = Sites.host(tab.url)
        guard !host.isEmpty else { return }
        let new = step == 0 ? 1 : step > 0 ? Self.zoomSteps.first { $0 > tab.zoom + 0.01 } ?? 3 : Self.zoomSteps.last { $0 < tab.zoom - 0.01 } ?? 0.5
        let stored = new == 1 ? nil : new
        if tab.isPrivate { hiddenRules.zoom[host] = stored } else { preferences.zoom[host] = stored }
        tabs.forEach { $0.applyZoom() }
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
        let open = tabs.filter { $0.url != nil && !$0.isPrivate }
        let state = SavedState(preferences: preferences, bookmarks: bookmarks, visits: Array(visits.values), tabs: open.map { SavedTab(url: $0.url!.absoluteString, title: $0.title, pinned: $0.isPinned ? true : nil) },
                               active: open.firstIndex { $0.id == activeID } ?? 0)
        if let data = try? JSONEncoder().encode(state) { try? data.write(to: file, options: .atomic) }
    }
}
