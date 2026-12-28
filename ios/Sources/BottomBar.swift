import SwiftUI

struct BottomBar: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    @GestureState(resetTransaction: Transaction(animation: .pop)) private var drag: CGFloat = 0
    @State private var switches = 0

    var body: some View {
        let tab = browser.active
        HStack(spacing: 0) {
            if tab?.canGoBack == true {
                BarButton(symbol: "chevron.backward", label: "Zurück") { tab?.webView?.goBack() }
                    .transition(.move(edge: .leading).combined(with: .opacity))
            }
            address(tab)
            VideosButton()
            Button { openTabs() } label: {
                Text("\(browser.tabs.count)")
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .contentTransition(.numericText())
                    .frame(minWidth: 21, minHeight: 21)
                    .overlay(RoundedRectangle(cornerRadius: 6.5, style: .continuous).strokeBorder(lineWidth: 1.6))
                    .foregroundStyle(Color.muted)
                    .frame(width: Size.touch, height: Size.touch)
            }
            .buttonStyle(Press())
            .accessibilityLabel("Tabs, \(browser.tabs.count) offen")
            .contextMenu {
                Button("Neuer Tab", systemImage: "plus") { browser.newTab() }
                Button("Neuer privater Tab", systemImage: "eye.slash") { browser.newPrivateTab() }
                if !browser.closed.isEmpty { Button("Geschlossenen Tab öffnen", systemImage: "arrow.uturn.backward") { browser.reopen() } }
                if let tab { Button("Tab schließen", systemImage: "xmark", role: .destructive) { browser.close(tab) } }
            }
            BarButton(symbol: "line.2.horizontal", label: browser.downloads.overall.map { "Menü, Downloads zu \(Int($0 * 100)) Prozent fertig" } ?? "Menü") { ui.sheet = .menu }
                .background { DownloadRing() }
        }
        .padding(.horizontal, Space.s)
        .frame(height: Size.bar)
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        .background(Color.surface)
        .overlay(alignment: .top) { ProgressLine() }
        .animation(.smoothMove, value: tab?.canGoBack)
        .animation(.smoothMove, value: tab?.videos.isEmpty)
        .animation(.pop, value: browser.tabs.count)
        .sensoryFeedback(.selection, trigger: switches)
    }

    /// Tippen öffnet die Eingabe, seitliches Wischen wechselt den Tab, nach oben Wischen zeigt alle Tabs.
    private func address(_ tab: BrowserTab?) -> some View {
        HStack(spacing: 0) {
            Button { ui.isEditing = true } label: {
                HStack(spacing: Space.s) {
                    if tab?.isPrivate == true { Image(systemName: "eye.slash").font(.caption).foregroundStyle(Color.brand).accessibilityLabel("Privater Tab") }
                    if tab?.url?.scheme == "http" { Image(systemName: "lock.open").font(.caption).foregroundStyle(Color.muted).accessibilityLabel("Nicht verschlüsselt") }
                    Text(tab?.url == nil ? "Suchen oder Adresse" : Sites.label(tab?.url))
                        .font(.subheadline)
                        .foregroundStyle(tab?.url == nil ? Color.muted : Color.ink)
                        .lineLimit(1)
                        .truncationMode(.head)
                        .contentTransition(.opacity)
                }
                .offset(x: drag * 0.6)
                .opacity(1 - min(Double(abs(drag)) / 160, 0.6))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.leading, tab?.url == nil ? 0 : Size.touch)
            }
            .buttonStyle(Press(scale: 0.98))
            .accessibilityHint("Adresse oder Suche eingeben")
            if let tab, tab.url != nil {
                Button { if tab.isLoading { tab.webView?.stopLoading() } else { tab.reload() } } label: {
                    Image(systemName: tab.isLoading ? "xmark" : "arrow.clockwise")
                        .font(.system(size: 14, weight: .medium))
                        .contentTransition(.symbolEffect(.replace))
                        .foregroundStyle(Color.muted)
                        .frame(width: Size.touch, height: Size.touch)
                }
                .buttonStyle(Press())
                .accessibilityLabel(tab.isLoading ? "Laden abbrechen" : "Neu laden")
            }
        }
        .frame(height: Size.touch)
        .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .padding(.horizontal, Space.xs)
        .highPriorityGesture(DragGesture(minimumDistance: 14)
            .updating($drag) { value, drag, _ in drag = abs(value.translation.width) > abs(value.translation.height) ? value.translation.width : 0 }
            .onEnded { value in
                let (dx, dy) = (value.translation.width, value.translation.height)
                if abs(dx) > 60, abs(dx) > abs(dy) { step(dx < 0 ? 1 : -1) } else if dy < -30, abs(dy) > abs(dx) { openTabs() }
            })
    }

    private func step(_ offset: Int) {
        guard let index = browser.tabs.firstIndex(where: { $0.id == browser.activeID }), browser.tabs.indices.contains(index + offset) else { return }
        browser.activate(browser.tabs[index + offset])
        switches += 1
    }

    private func openTabs() {
        let tab = browser.active
        Task {
            await tab?.takeSnapshot()
            ui.setTabs(true, from: tab?.url == nil ? nil : tab?.snapshot)
        }
    }
}

struct BarButton: View {
    var symbol: String
    var label: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 17, weight: .medium)).foregroundStyle(Color.muted).frame(width: Size.touch, height: Size.touch)
        }
        .buttonStyle(Press())
        .accessibilityLabel(label)
    }
}

/// Fortschritt aller laufenden Downloads als Ring um das Menü.
private struct DownloadRing: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        let part = browser.downloads.overall
        ZStack {
            if let part {
                ZStack {
                    Circle().stroke(Color.line, lineWidth: 2)
                    Circle().trim(from: 0, to: CGFloat(max(0.03, part))).stroke(Color.brand, style: StrokeStyle(lineWidth: 2, lineCap: .round)).rotationEffect(.degrees(-90))
                }
                .frame(width: 34, height: 34)
                .transition(.scale(scale: 0.6).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.5), value: part)
        .animation(.pop, value: part == nil)
        .accessibilityHidden(true)
    }
}

/// Der Kern des Browsers: wächst und färbt sich, sobald ein Video erkannt wurde.
struct VideosButton: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    @State private var finds = 0

    var body: some View {
        let count = browser.active?.videos.count ?? 0
        Button { ui.sheet = .videos } label: {
            HStack(spacing: Space.s) {
                Image(systemName: count > 0 ? "play.rectangle.fill" : "play.rectangle")
                    .font(.system(size: 16, weight: .medium))
                    .contentTransition(.symbolEffect(.replace))
                    .symbolEffect(.bounce, value: count)
                if count > 0 {
                    Text("\(count)").font(.subheadline.weight(.semibold).monospacedDigit()).contentTransition(.numericText(value: Double(count))).transition(.scale(scale: 0.4).combined(with: .opacity))
                }
            }
            .foregroundStyle(count > 0 ? Color.onBrand : Color.muted)
            .padding(.horizontal, count > 0 ? Space.m : 0)
            .frame(minWidth: Size.touch)
            .frame(height: Size.touch)
            .background(count > 0 ? Color.brand : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .background { Ripple(trigger: finds) }
        }
        .buttonStyle(Press())
        .animation(.pop, value: count)
        .onChange(of: count > 0) { if count > 0 { finds += 1 } }
        .sensoryFeedback(.success, trigger: finds)
        .accessibilityLabel(count == 0 ? "Videos, keine erkannt" : count == 1 ? "1 Video erkannt" : "\(count) Videos erkannt")
    }
}

struct ProgressLine: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        let tab = browser.active, loading = tab?.isLoading == true
        ZStack(alignment: .leading) {
            Rectangle().fill(Color.line).frame(height: 1 / 3)
            Rectangle().fill(Color.brand).frame(height: 2)
                .scaleEffect(x: loading ? CGFloat(max(0.05, tab?.progress ?? 0)) : 1, anchor: .leading)
                .opacity(loading ? 1 : 0)
                .animation(.easeOut(duration: 0.3), value: tab?.progress)
                .animation(.easeOut(duration: 0.35), value: loading)
        }
        .accessibilityHidden(true)
    }
}

/// Eingabe direkt über der Tastatur. Der beste Vorschlag liegt am nächsten am Daumen.
struct AddressEditor: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    @State private var text = ""
    @FocusState private var focused: Bool

    var body: some View {
        let links = browser.suggestions(for: text)
        VStack(spacing: 0) {
            Color.clear.contentShape(Rectangle()).onTapGesture { close() }.accessibilityHidden(true)
            VStack(spacing: Space.xs) {
                ForEach(links.reversed()) { link in
                    Button { browser.go(link.url); close() } label: { LinkRow(link: link) }
                        .buttonStyle(Press(scale: 0.98))
                        .transition(.opacity.combined(with: .offset(y: 18)).combined(with: .scale(scale: 0.96, anchor: .bottom)))
                }
            }
            .padding(.horizontal, Space.edge)
            .padding(.bottom, Space.s)
            .animation(.smoothMove, value: links)
            HStack(spacing: Space.xs) {
                HStack(spacing: 0) {
                    TextField("Suchen oder Adresse eingeben", text: $text)
                        .focused($focused)
                        .keyboardType(.webSearch)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit { browser.go(text); close() }
                        .padding(.leading, Space.m)
                    if !text.isEmpty {
                        Button { text = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Color.muted).frame(width: Size.touch, height: Size.touch) }.accessibilityLabel("Eingabe löschen")
                    }
                }
                .frame(height: Size.touch)
                .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(Color.brand, lineWidth: 1.5))
                Button("Abbrechen") { close() }.font(.subheadline).foregroundStyle(Color.brand).padding(.horizontal, Space.m).frame(minHeight: Size.touch)
            }
            .padding(.leading, Space.edge)
            .padding(.trailing, Space.xs)
            .padding(.vertical, Space.s)
        }
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        .background(Color.surface.ignoresSafeArea())
        .onAppear {
            text = browser.active?.url?.absoluteString ?? ""
            focused = true
            // Alles markieren, damit Tippen die alte Adresse ersetzt.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { UIApplication.shared.sendAction(#selector(UIResponder.selectAll(_:)), to: nil, from: nil, for: nil) }
        }
    }

    private func close() {
        focused = false
        ui.isEditing = false
    }
}
