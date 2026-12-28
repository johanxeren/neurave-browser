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
                        Toggle(isOn: Binding { !browser.allowsAds(on: url, in: tab) } set: { _ in browser.toggleAds(in: tab) }) {
                            RowLabel(title: "Werbeschutz auf dieser Seite", symbol: "shield")
                        }
                        .disabled(!browser.preferences.adblock)
                        Toggle(isOn: Binding { browser.allowsPopups(on: url, in: tab) } set: { _ in browser.togglePopups(in: tab) }) {
                            RowLabel(title: "Popups auf dieser Seite erlauben", symbol: "macwindow.on.rectangle")
                        }
                        Toggle(isOn: Binding { tab.isDesktop } set: { tab.isDesktop = $0 }) { RowLabel(title: "Desktop-Ansicht", symbol: "desktopcomputer") }
                        ZoomRow(tab: tab)
                    }
                    .plainRow()
                }
                Section {
                    NavigationLink { BookmarksView() } label: { RowLabel(title: "Lesezeichen", symbol: "star") }
                    NavigationLink { HistoryView() } label: { RowLabel(title: "Verlauf", symbol: "clock") }
                    NavigationLink { DownloadsView() } label: {
                        HStack {
                            RowLabel(title: "Downloads", symbol: "arrow.down.circle")
                            Spacer(minLength: 0)
                            if let part = browser.downloads.overall { Text("\(Int(part * 100)) %").font(.subheadline.monospacedDigit()).foregroundStyle(Color.brand).contentTransition(.numericText(value: part)) }
                        }
                    }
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

/// Vergrößert die Seite. Der Wert gilt für diese Website und bleibt gemerkt.
private struct ZoomRow: View {
    var tab: BrowserTab
    @Environment(Browser.self) private var browser

    var body: some View {
        HStack(spacing: Space.xs) {
            RowLabel(title: "Zoom", symbol: "textformat.size")
            Spacer(minLength: 0)
            RowButton(symbol: "minus", label: "Kleiner") { browser.zoom(tab, by: -1) }.disabled(tab.zoom <= Browser.zoomSteps[0])
            Button { browser.zoom(tab, by: 0) } label: {
                Text("\(Int((tab.zoom * 100).rounded())) %").font(.subheadline.monospacedDigit()).foregroundStyle(tab.zoom == 1 ? Color.muted : Color.brand).contentTransition(.numericText(value: tab.zoom)).frame(minWidth: 56, minHeight: Size.touch)
            }
            .buttonStyle(Press())
            .accessibilityLabel("Zoom \(Int((tab.zoom * 100).rounded())) Prozent, zurücksetzen")
            RowButton(symbol: "plus", label: "Größer") { browser.zoom(tab, by: 1) }.disabled(tab.zoom >= Browser.zoomSteps.last!)
        }
        .animation(.pop, value: tab.zoom)
        .sensoryFeedback(.selection, trigger: tab.zoom)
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
                } header: { GroupTitle(name(day)) }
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

    private func openFolder() {
        if let url = URL(string: "shareddocuments://" + Downloads.folder.path()) { UIApplication.shared.open(url) }
    }

    var body: some View {
        Page(title: "Downloads") {
            if browser.downloads.items.isEmpty { Text("Noch keine Downloads. Erkannte Videos speicherst du in der Videoliste.").foregroundStyle(Color.muted).plainRow() }
            ForEach(browser.downloads.items) { item in
                DownloadRow(item: item).plainRow()
            }
            .onDelete { for item in $0.map({ browser.downloads.items[$0] }) { browser.downloads.remove(item) } }
            Section {
                Button { openFolder() } label: { RowLabel(title: "Ordner öffnen", symbol: "folder") }
                if browser.downloads.items.contains(where: { [.done, .failed].contains($0.state) }) {
                    Button { withAnimation(.smoothMove) { browser.downloads.clear() } } label: { RowLabel(title: "Liste leeren", symbol: "xmark.circle") }
                }
            } footer: {
                Text("In der App „Dateien“ unter „Auf meinem iPhone“, Ordner Neurave.").font(.footnote).foregroundStyle(Color.muted)
            }
            .plainRow()
        }
    }
}

private struct DownloadRow: View {
    var item: Downloads.Item
    @Environment(Browser.self) private var browser

    private var symbol: String {
        switch item.state {
        case .queued: "clock"
        case .running: "arrow.down"
        case .waiting: "wifi.exclamationmark"
        case .paused: "pause"
        case .done: Video.sounds.contains(item.file?.pathExtension ?? "") ? "music.note" : item.isPlayable ? "film" : "doc"
        case .failed: "exclamationmark.triangle"
        }
    }

    /// Dieselben Angaben wie auf dem PC: Größe, Tempo und Restzeit.
    private var facts: String {
        func size(_ bytes: Int) -> String { Int64(bytes).formatted(.byteCount(style: .file)) }
        let percent = "\(Int(item.progress * 100)) %"
        let amount = item.hasTotal ? "\(size(item.received)) von \(size(item.total ?? 0))" : item.order?.packs == true ? percent : size(item.received)
        switch item.state {
        case .queued: return "Wartet auf einen freien Platz"
        case .waiting: return "Keine Verbindung. Geht von selbst weiter."
        case .paused: return item.failure?.text ?? "Angehalten, " + amount
        case .failed: return item.failure?.text ?? "Abgebrochen"
        case .done: return size(item.received)
        case .running:
            if !browser.downloads.isOnline { return "Keine Verbindung. Geht von selbst weiter." }
            if item.isConverting { return "Wird umgewandelt, " + percent }
            var out = [amount]
            if item.speed > 0 { out.append((item.speed / 1e6).formatted(.number.precision(.fractionLength(1)).locale(Locale(identifier: "de"))) + " MB/s") }
            if let left = item.left, left < 86400 {
                let minutes = Int(left / 60)
                out.append(left < 60 ? "noch unter 1 Min." : minutes < 60 ? "noch \(minutes) Min." : "noch \(minutes / 60) Std. \(minutes % 60) Min.")
            }
            return out.joined(separator: " · ")
        }
    }

    var body: some View {
        HStack(spacing: Space.m) {
            Image(systemName: symbol).foregroundStyle(item.state == .failed ? Color.muted : Color.brand).contentTransition(.symbolEffect(.replace)).frame(width: 32)
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(item.name).lineLimit(1).truncationMode(.middle)
                Text(facts).font(.footnote.monospacedDigit()).foregroundStyle(Color.muted).lineLimit(2).contentTransition(.numericText())
                if item.state == .running || [.paused, .waiting].contains(item.state) && item.progress > 0 { ProgressView(value: item.progress).tint(.brand) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if item.isBusy {
                RowButton(symbol: "pause.fill", label: "\(item.name) anhalten") { browser.downloads.pause(item) }
            } else if item.canResume {
                RowButton(symbol: item.state == .paused ? "play.fill" : "arrow.clockwise", label: "\(item.name) fortsetzen") { browser.downloads.resume(item) }
            } else if item.state == .done, let file = item.file {
                if item.isPlayable {
                    RowButton(symbol: "play.fill", label: "\(item.name) abspielen") { Player.shared.open(file) { browser.notify("Diese Datei lässt sich nicht abspielen.") } }
                }
                ShareLink(item: file) { Image(systemName: "square.and.arrow.up").foregroundStyle(Color.ink).frame(width: Size.touch, height: Size.touch) }.buttonStyle(Press()).accessibilityLabel("\(item.name) teilen")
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

private struct GroupTitle: View {
    var title: String
    init(_ title: String) { self.title = title }
    var body: some View { Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Color.ink) }
}

private struct SettingLabel: View {
    var title: String
    var hint: String
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(hint).font(.footnote).foregroundStyle(Color.muted)
        }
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
                Toggle("Tabs beim Start wiederherstellen", isOn: $browser.preferences.restoreSession)
            } header: { GroupTitle("Allgemein") }
            .plainRow()
            Section {
                Toggle(isOn: $browser.preferences.adblock) { SettingLabel(title: "Werbung und Tracker blockieren", hint: blockerStatus) }
                Toggle(isOn: $browser.preferences.saveHistory) { SettingLabel(title: "Verlauf speichern", hint: "Nur auf diesem Gerät") }
            } header: { GroupTitle("Schutz und Privatsphäre") }
            .plainRow()
            Section {
                Button("Verlauf löschen") { asksHistory = true }
                    .confirmationDialog("Den ganzen Verlauf löschen?", isPresented: $asksHistory, titleVisibility: .visible) { Button("Verlauf löschen", role: .destructive) { browser.forgetAll() } }
                Button("Cookies und Zwischenspeicher löschen") { asksData = true }
                    .confirmationDialog("Danach bist du überall abgemeldet.", isPresented: $asksData, titleVisibility: .visible) { Button("Cookies löschen", role: .destructive) { Task { await browser.clearWebsiteData() } } }
            } header: { GroupTitle("Daten") }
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
