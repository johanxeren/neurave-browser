import SwiftUI

struct MenuSheet: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui

    var body: some View {
        let tab = browser.active, url = tab?.url
        NavigationStack {
            List {
                if let tab, let url {
                    HStack(spacing: Space.s) {
                        QuickAction(title: "Vorwärts", symbol: "chevron.forward") { tab.webView?.goForward(); ui.sheet = nil }.disabled(!tab.canGoForward)
                        QuickAction(title: browser.isBookmarked(url) ? "Gemerkt" : "Merken", symbol: browser.isBookmarked(url) ? "star.fill" : "star", isOn: browser.isBookmarked(url)) { browser.toggleBookmark(url, title: tab.name) }
                        QuickAction(title: "Suchen", symbol: "text.magnifyingglass") {
                            ui.sheet = nil
                            Task { try? await Task.sleep(for: .milliseconds(450)); tab.webView?.findInteraction?.presentFindNavigator(showingReplace: false) }
                        }
                        ShareLink(item: url) { QuickLabel(title: "Teilen", symbol: "square.and.arrow.up") }.buttonStyle(Press())
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 10, trailing: 0))
                    .plainRow()

                    Section {
                        Toggle(isOn: Binding { !browser.preferences.adsAllowed.contains(Sites.host(url)) } set: { _ in browser.toggleAds(on: url) }) {
                            RowLabel(title: "Werbeschutz auf dieser Seite", symbol: "shield")
                        }
                        .disabled(!browser.preferences.adblock)
                        Toggle(isOn: Binding { browser.preferences.popupsAllowed.contains(Sites.host(url)) } set: { _ in browser.togglePopups(on: url) }) {
                            RowLabel(title: "Popups auf dieser Seite erlauben", symbol: "macwindow.on.rectangle")
                        }
                        Toggle(isOn: Binding { tab.isDesktop } set: { tab.isDesktop = $0 }) { RowLabel(title: "Desktop-Ansicht", symbol: "desktopcomputer") }
                    }
                    .plainRow()
                }
                Section {
                    NavigationLink { BookmarksView() } label: { RowLabel(title: "Lesezeichen", symbol: "star") }
                    NavigationLink { HistoryView() } label: { RowLabel(title: "Verlauf", symbol: "clock") }
                    NavigationLink { DownloadsView() } label: { RowLabel(title: "Downloads", symbol: "arrow.down.circle") }
                    NavigationLink { SettingsView() } label: { RowLabel(title: "Einstellungen", symbol: "gearshape") }
                }
                .plainRow()
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Color.surface)
            .contentMargins(.top, 22, for: .scrollContent)
            .toolbar(.hidden, for: .navigationBar)
        }
        .presentationDetents([.medium, .large])
    }
}

private extension View {
    func plainRow() -> some View { listRowSeparator(.hidden).listRowBackground(Color.clear) }
}

private struct RowLabel: View {
    var title: String
    var symbol: String
    var body: some View {
        HStack(spacing: Space.m) {
            Image(systemName: symbol).font(.system(size: 17)).foregroundStyle(Color.muted).frame(width: 28)
            Text(title).foregroundStyle(Color.ink)
        }
        .frame(minHeight: 36)
    }
}

private struct QuickLabel: View {
    var title: String
    var symbol: String
    var isOn = false
    var body: some View {
        VStack(spacing: Space.s) {
            Image(systemName: symbol).font(.system(size: 19)).contentTransition(.symbolEffect(.replace)).frame(height: 24)
            Text(title).font(.caption).lineLimit(1).minimumScaleFactor(0.8)
        }
        .foregroundStyle(isOn ? Color.brand : Color.ink)
        .frame(maxWidth: .infinity, minHeight: 72)
        .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.surface, style: .continuous))
    }
}

private struct QuickAction: View {
    var title: String
    var symbol: String
    var isOn = false
    var action: () -> Void
    @Environment(\.isEnabled) private var isEnabled
    var body: some View {
        Button(action: action) { QuickLabel(title: title, symbol: symbol, isOn: isOn) }.buttonStyle(Press()).opacity(isEnabled ? 1 : 0.4).animation(.pop, value: isOn)
    }
}

// MARK: - Unterseiten

private struct Page<Content: View>: View {
    var title: String
    @ViewBuilder var content: Content
    var body: some View {
        List { content }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Color.surface)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
    }
}

struct BookmarksView: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    var body: some View {
        Page(title: "Lesezeichen") {
            if browser.bookmarks.isEmpty { Text("Mit „Merken“ im Menü speicherst du eine Seite hier.").foregroundStyle(Color.muted).plainRow() }
            ForEach(browser.bookmarks) { mark in
                Button { browser.go(mark.url); ui.sheet = nil } label: { LinkRow(link: Link(url: mark.url, title: mark.title)) }.plainRow()
            }
            .onDelete { for url in $0.map({ browser.bookmarks[$0].url }) { browser.removeBookmark(url) } }
        }
    }
}

struct HistoryView: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    @State private var query = ""

    var body: some View {
        let visits = browser.history(matching: query)
        let days = Dictionary(grouping: visits) { Calendar.current.startOfDay(for: $0.last) }.sorted { $0.key > $1.key }
        Page(title: "Verlauf") {
            if visits.isEmpty { Text(query.isEmpty ? "Noch keine besuchten Seiten." : "Keine Einträge gefunden.").foregroundStyle(Color.muted).plainRow() }
            ForEach(days, id: \.key) { day, visits in
                Section {
                    ForEach(visits) { visit in
                        Button { browser.go(visit.url); ui.sheet = nil } label: { LinkRow(link: Link(url: visit.url, title: visit.title)) }.plainRow()
                    }
                    .onDelete { for url in $0.map({ visits[$0].url }) { browser.forget(url) } }
                } header: { Text(name(day)).font(.subheadline.weight(.semibold)).foregroundStyle(Color.ink) }
            }
        }
        .searchable(text: $query, prompt: "Verlauf durchsuchen")
    }

    private func name(_ day: Date) -> String {
        if Calendar.current.isDateInToday(day) { return "Heute" }
        if Calendar.current.isDateInYesterday(day) { return "Gestern" }
        return day.formatted(.dateTime.weekday(.wide).day().month(.wide))
    }
}

struct DownloadsView: View {
    @Environment(Browser.self) private var browser
    var body: some View {
        Page(title: "Downloads") {
            if browser.downloads.items.isEmpty { Text("Geladene Dateien liegen in der App „Dateien“ im Ordner Neurave.").foregroundStyle(Color.muted).plainRow() }
            ForEach(browser.downloads.items) { item in
                DownloadRow(item: item).plainRow()
            }
            .onDelete { for item in $0.map({ browser.downloads.items[$0] }) { browser.downloads.remove(item) } }
        }
    }
}

private struct DownloadRow: View {
    var item: Downloads.Item
    @Environment(Browser.self) private var browser

    private var symbol: String {
        switch item.state {
        case .running: "arrow.down"
        case .paused: "pause"
        case .done: "doc"
        case .failed: "exclamationmark.triangle"
        }
    }

    var body: some View {
        HStack(spacing: Space.m) {
            Image(systemName: symbol).foregroundStyle(Color.brand).contentTransition(.symbolEffect(.replace)).frame(width: 32)
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(item.name).lineLimit(1)
                switch item.state {
                case .running: ProgressView(value: item.progress).tint(.brand)
                case .paused: Text("Angehalten bei \(Int(item.progress * 100)) %").font(.footnote).foregroundStyle(Color.muted)
                case .done: Text("Fertig").font(.footnote).foregroundStyle(Color.muted)
                case .failed: Text(item.failure ?? "Fehlgeschlagen").font(.footnote).foregroundStyle(Color.muted)
                }
            }
            if item.state == .running {
                RowButton(symbol: "pause.fill", label: "\(item.name) anhalten") { browser.downloads.pause(item) }
            } else if item.canResume {
                RowButton(symbol: item.state == .paused ? "play.fill" : "arrow.clockwise", label: "\(item.name) fortsetzen") { browser.downloads.resume(item) }
            } else if item.state == .done, let file = item.file {
                ShareLink(item: file) { Image(systemName: "square.and.arrow.up").frame(width: Size.touch, height: Size.touch) }.accessibilityLabel("\(item.name) teilen")
            }
        }
        .frame(minHeight: Size.touch)
        .animation(.smoothMove, value: item.state)
    }
}

private struct RowButton: View {
    var symbol: String
    var label: String
    var action: () -> Void
    var body: some View {
        Button(action: action) { Image(systemName: symbol).foregroundStyle(Color.ink).contentTransition(.symbolEffect(.replace)).frame(width: Size.touch, height: Size.touch) }
            .buttonStyle(Press())
            .accessibilityLabel(label)
    }
}

struct SettingsView: View {
    @Environment(Browser.self) private var browser
    @State private var asksHistory = false
    @State private var asksData = false

    var body: some View {
        @Bindable var browser = browser
        Page(title: "Einstellungen") {
            Section {
                Picker("Suchmaschine", selection: $browser.preferences.search) { ForEach(Sites.engines, id: \.0) { Text($0.1).tag($0.0) } }
                Picker("Startseite", selection: $browser.preferences.startPage) { Text("Google").tag("google"); Text("Meine Lesezeichen").tag("own") }
                Picker("Aussehen", selection: $browser.preferences.theme) { Text("Wie iOS").tag("system"); Text("Hell").tag("light"); Text("Dunkel").tag("dark") }
            }
            .plainRow()
            Section {
                Toggle(isOn: $browser.preferences.adblock) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Werbung und Tracker blockieren")
                        Text(blockerStatus).font(.footnote).foregroundStyle(Color.muted)
                    }
                }
                Toggle(isOn: $browser.preferences.saveHistory) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Verlauf speichern")
                        Text("Nur auf diesem Gerät").font(.footnote).foregroundStyle(Color.muted)
                    }
                }
            }
            .plainRow()
            Section {
                Button("Verlauf löschen") { asksHistory = true }
                    .confirmationDialog("Den ganzen Verlauf löschen?", isPresented: $asksHistory, titleVisibility: .visible) { Button("Verlauf löschen", role: .destructive) { browser.forgetAll() } }
                Button("Cookies und Zwischenspeicher löschen") { asksData = true }
                    .confirmationDialog("Danach bist du überall abgemeldet.", isPresented: $asksData, titleVisibility: .visible) { Button("Cookies löschen", role: .destructive) { Task { await browser.clearWebsiteData() } } }
            }
            .foregroundStyle(Color.brand)
            .plainRow()
            Text("Version \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")").font(.footnote).foregroundStyle(Color.muted).plainRow()
        }
    }

    private var blockerStatus: String {
        switch ContentBlocker.shared.status {
        case .loading: "Filter werden vorbereitet"
        case .ready: "Mitgelieferte Filter sind aktiv"
        case .failed: "Filter konnten nicht geladen werden"
        }
    }
}
