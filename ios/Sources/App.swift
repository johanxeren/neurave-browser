import SwiftUI

/// Was gerade über der Seite liegt.
@MainActor @Observable
final class Interface {
    enum Sheet: String, Identifiable { case videos, downloads, menu; var id: String { rawValue } }
    var sheet: Sheet?
    var showsTabs = false
    var isEditing = false
    /// Bild der Seite, solange es zwischen Vollbild und Karte fliegt.
    private(set) var flight: UIImage?

    /// Zeigt oder schließt die Übersicht. Die Seite schrumpft dabei in ihre Karte und wächst wieder heraus.
    func setTabs(_ shown: Bool, from image: UIImage?) {
        guard showsTabs != shown, flight == nil else { return }
        guard let image, !UIAccessibility.isReduceMotionEnabled else {
            withAnimation(.smoothMove) { showsTabs = shown }
            return
        }
        flight = image
        Task {
            // Erst muss das Bild am Startpunkt stehen, dann fliegt es los.
            try? await Task.sleep(for: .milliseconds(20))
            withAnimation(.flight) { showsTabs = shown } completion: { self.flight = nil }
        }
    }
}

@main
struct NeuraveApp: App {
    static let browser = Browser()
    static let interface = Interface()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(Self.browser)
                .environment(Self.interface)
                // Nicht schon in init: Dort gibt es UIApplication noch nicht.
                .onAppear { Self.browser.downloads.restart() }
                .onOpenURL { if Sites.isWeb($0) { Self.browser.open($0) } }
        }
        .onChange(of: phase) {
            if phase != .active { Self.browser.saveNow() }
            if phase == .background { Self.browser.downloads.enterBackground() } else { Self.browser.downloads.endBackground() }
        }
    }
}

struct RootView: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var space

    var body: some View {
        @Bindable var ui = ui
        ZStack {
            Color.surface.ignoresSafeArea()
            VStack(spacing: 0) {
                PageView()
                    .background { Color.clear.matchedGeometryEffect(id: "seite", in: space, isSource: !ui.showsTabs) }
                BottomBar()
            }
            .ignoresSafeArea(.keyboard)
            .accessibilityHidden(ui.showsTabs || ui.isEditing)

            if ui.isEditing { AddressEditor().transition(.opacity).zIndex(1) }
            if ui.showsTabs { TabOverview(space: space).transition(.opacity).zIndex(2) }
            if let image = ui.flight {
                Color.surface
                    .overlay(alignment: .top) { Image(uiImage: image).resizable().scaledToFill() }
                    .clipShape(RoundedRectangle(cornerRadius: Radius.surface, style: .continuous))
                    .shadow(color: .black.opacity(0.22), radius: 22, y: 8)
                    .matchedGeometryEffect(id: "seite", in: space, isSource: false)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .transition(.identity)
                    .zIndex(3)
            }
            NoticeView().zIndex(4)
        }
        .animation(reduceMotion ? .easeOut(duration: 0.2) : .smoothMove, value: ui.isEditing)
        .animation(.easeOut(duration: 0.35), value: browser.active?.isPrivate)
        .sheet(item: $ui.sheet) { sheet in
            Group {
                switch sheet {
                case .videos: VideosSheet()
                case .downloads: NavigationStack { DownloadsView() }.presentationDetents([.medium, .large])
                case .menu: MenuSheet()
                }
            }
            .overlay { NoticeView() }
            .preferredColorScheme(scheme)
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(26)
            .presentationBackground(Color.surface)
        }
        .tint(.brand)
        .preferredColorScheme(scheme)
    }

    private var scheme: ColorScheme? {
        if browser.active?.isPrivate == true { return .dark }
        return switch browser.preferences.theme { case "light": .light; case "dark": .dark; default: nil }
    }
}

/// Die aktive Seite, die eigene Startseite oder eine Fehlermeldung.
struct PageView: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        ZStack {
            Color.surface
            if let tab = browser.active {
                if let failure = tab.failure {
                    VStack(alignment: .leading, spacing: Space.s) {
                        Text("Seite nicht erreichbar").font(.title2.weight(.semibold))
                        Text(failure).foregroundStyle(Color.muted)
                        PillButton(title: "Erneut versuchen", symbol: "arrow.clockwise", primary: true) { tab.reload() }.padding(.top, Space.s)
                    }
                    .frame(maxWidth: 420, alignment: .leading)
                    .padding(Space.xl)
                    .transition(.opacity)
                } else if tab.url == nil {
                    if tab.isPrivate { PrivateView().transition(.opacity) } else { HomeView().transition(.opacity) }
                } else {
                    WebHost(tab: tab, index: browser.tabs.firstIndex { $0.id == tab.id } ?? 0)
                }
            }
        }
        .animation(.easeOut(duration: 0.2), value: browser.active?.failure)
        .animation(.easeOut(duration: 0.2), value: browser.active?.url == nil)
    }
}

/// Hält die Webansicht des aktiven Tabs. Beim Wechsel schiebt sich die neue Seite aus der Richtung herein, in der ihr Tab liegt.
struct WebHost: UIViewRepresentable {
    var tab: BrowserTab
    var index: Int

    final class Memory { var index = 0 }
    func makeCoordinator() -> Memory { Memory() }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.clipsToBounds = true
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        let side: CGFloat = index < context.coordinator.index ? -1 : 1
        context.coordinator.index = index
        guard let web = tab.webView, view.subviews.last !== web else { return }
        let old = view.subviews.filter { $0 !== web }
        web.transform = .identity
        web.frame = view.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(web)
        guard !old.isEmpty else { return }
        let shift = UIAccessibility.isReduceMotionEnabled ? 0 : side * 56
        web.alpha = 0
        web.transform = CGAffineTransform(translationX: shift, y: 0)
        UIView.animate(springDuration: 0.42, bounce: 0.08, options: [.allowUserInteraction]) {
            web.alpha = 1
            web.transform = .identity
            old.forEach { $0.transform = CGAffineTransform(translationX: -shift * 0.6, y: 0) }
        } completion: { _ in
            old.forEach { $0.transform = .identity }
            if view.subviews.last === web { old.forEach { $0.removeFromSuperview() } }
        }
    }
}

struct HomeView: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        let links = browser.bookmarks.map { Link(url: $0.url, title: $0.title, isBookmark: true) } + browser.frequent
        if links.isEmpty {
            Text("Lesezeichen und oft besuchte Seiten erscheinen hier.").foregroundStyle(Color.muted).multilineTextAlignment(.center).padding(Space.xxl)
        } else {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 80), spacing: Space.s)], spacing: Space.xl) {
                    ForEach(Array(links.enumerated()), id: \.element.id) { index, link in
                        Button { browser.go(link.url) } label: {
                            VStack(spacing: Space.s) {
                                Letter(url: link.url, size: 60)
                                Text(link.title.isEmpty ? Sites.label(URL(string: link.url)) : link.title).font(.caption).foregroundStyle(Color.muted).lineLimit(1)
                            }
                        }
                        .buttonStyle(Press())
                        .rise(index)
                    }
                }
                .padding(.horizontal, Space.edge)
                .padding(.top, 72)
            }
        }
    }
}

/// Startseite eines privaten Tabs.
struct PrivateView: View {
    @State private var isShown = false

    var body: some View {
        VStack(spacing: Space.s) {
            Image(systemName: "eye.slash")
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(Color.brand)
                .symbolEffect(.bounce, value: isShown)
                .frame(width: 80, height: 80)
                .background(Color.brand.opacity(0.12), in: RoundedRectangle(cornerRadius: Radius.surface, style: .continuous))
                .accessibilityHidden(true)
                .padding(.bottom, Space.l)
                .rise(0)
            Text("Privater Tab").font(.title2.weight(.semibold)).foregroundStyle(Color.ink).accessibilityAddTraits(.isHeader).rise(1)
            Text("Verlauf, Cookies und Anmeldungen verschwinden, sobald du alle privaten Tabs schließt.").foregroundStyle(Color.ink).rise(2)
            Text("Downloads und Lesezeichen bleiben. Webseiten und dein Internetanbieter können deinen Besuch weiterhin sehen.").font(.footnote).foregroundStyle(Color.muted).lineLimit(nil).fixedSize(horizontal: false, vertical: true).rise(3)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 420)
        .padding(Space.xl)
        .onAppear { isShown = true }
    }
}

struct NoticeView: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui

    var body: some View {
        VStack {
            Spacer()
            if let notice = browser.notice {
                HStack(spacing: Space.m) {
                    Text(notice.text).font(.subheadline).foregroundStyle(Color.ink).frame(maxWidth: .infinity, alignment: .leading)
                    if let tab = browser.tabs.first(where: { $0.id == notice.tab }), tab.blocked != nil {
                        Button("Öffnen") { browser.dismissNotice(); tab.openBlocked() }.font(.subheadline.weight(.semibold)).foregroundStyle(Color.brand).frame(minHeight: Size.touch)
                    } else if notice.isDownload, ui.sheet != .downloads {
                        Button("Anzeigen") { browser.dismissNotice(); ui.sheet = .downloads }.font(.subheadline.weight(.semibold)).foregroundStyle(Color.brand).frame(minHeight: Size.touch)
                    }
                }
                .padding(.horizontal, Space.l)
                .frame(minHeight: 52)
                .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.surface, style: .continuous))
                .shadow(color: .black.opacity(0.18), radius: 18, y: 6)
                .padding(.horizontal, Space.m)
                .padding(.bottom, Size.bar + Space.s)
                .frame(maxWidth: 560)
                .onTapGesture { browser.dismissNotice() }
                .transition(.offset(y: 40).combined(with: .scale(scale: 0.92, anchor: .bottom)).combined(with: .opacity))
                .id(notice.id)
                .onAppear { AccessibilityNotification.Announcement(notice.text).post() }
            }
        }
        .animation(.smoothMove, value: browser.notice)
    }
}
