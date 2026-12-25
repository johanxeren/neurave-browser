import SwiftUI

/// Was gerade über der Seite liegt.
@MainActor @Observable
final class Interface {
    enum Sheet: String, Identifiable { case videos, menu; var id: String { rawValue } }
    var sheet: Sheet?
    var showsTabs = false
    var isEditing = false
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
                .onOpenURL { if Sites.isWeb($0) { Self.browser.open($0) } }
        }
        .onChange(of: phase) { if phase != .active { Self.browser.saveNow() } }
    }
}

struct RootView: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        @Bindable var ui = ui
        ZStack {
            Color.surface.ignoresSafeArea()
            VStack(spacing: 0) {
                PageView()
                BottomBar()
            }
            .ignoresSafeArea(.keyboard)
            .scaleEffect(ui.showsTabs && !reduceMotion ? 0.94 : 1)
            .accessibilityHidden(ui.showsTabs || ui.isEditing)

            if ui.isEditing { AddressEditor().transition(.opacity).zIndex(1) }
            if ui.showsTabs {
                TabOverview()
                    .transition(reduceMotion ? .opacity : .scale(scale: 1.05).combined(with: .opacity))
                    .zIndex(2)
            }
            NoticeView().zIndex(3)
        }
        .animation(.smoothMove, value: ui.showsTabs)
        .animation(.easeOut(duration: 0.2), value: ui.isEditing)
        .sheet(item: $ui.sheet) { sheet in
            Group {
                switch sheet {
                case .videos: VideosSheet()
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
        switch browser.preferences.theme { case "light": .light; case "dark": .dark; default: nil }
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
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Seite nicht erreichbar").font(.title2.weight(.semibold))
                        Text(failure).foregroundStyle(Color.muted)
                        PillButton(title: "Erneut versuchen", symbol: "arrow.clockwise", primary: true) { tab.reload() }.padding(.top, 8)
                    }
                    .frame(maxWidth: 420, alignment: .leading)
                    .padding(28)
                    .transition(.opacity)
                } else if tab.url == nil {
                    HomeView().transition(.opacity)
                } else {
                    WebHost(tab: tab)
                }
            }
        }
        .animation(.easeOut(duration: 0.2), value: browser.active?.failure)
        .animation(.easeOut(duration: 0.2), value: browser.active?.url == nil)
    }
}

/// Hält die Webansicht des aktiven Tabs und blendet beim Wechsel weich über.
struct WebHost: UIViewRepresentable {
    var tab: BrowserTab

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.clipsToBounds = true
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        guard let web = tab.webView, view.subviews.last !== web else { return }
        let old = view.subviews.filter { $0 !== web }
        web.frame = view.bounds
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(web)
        guard !old.isEmpty else { return }
        web.alpha = 0
        UIView.animate(withDuration: 0.2, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) { web.alpha = 1 } completion: { _ in
            if view.subviews.last === web { old.forEach { $0.removeFromSuperview() } }
        }
    }
}

struct HomeView: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        let links = browser.bookmarks.map { Link(url: $0.url, title: $0.title, isBookmark: true) } + browser.frequent
        if links.isEmpty {
            Text("Lesezeichen und oft besuchte Seiten erscheinen hier.").foregroundStyle(Color.muted).multilineTextAlignment(.center).padding(40)
        } else {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 82), spacing: 10)], spacing: 24) {
                    ForEach(links) { link in
                        Button { browser.go(link.url) } label: {
                            VStack(spacing: 9) {
                                Letter(url: link.url, size: 60)
                                Text(link.title.isEmpty ? Sites.label(URL(string: link.url)) : link.title).font(.caption).foregroundStyle(Color.muted).lineLimit(1)
                            }
                        }
                        .buttonStyle(Press())
                    }
                }
                .padding(.horizontal, 22)
                .padding(.top, 70)
            }
        }
    }
}

struct NoticeView: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        VStack {
            Spacer()
            if let notice = browser.notice {
                HStack(spacing: 12) {
                    Text(notice.text).font(.subheadline).foregroundStyle(Color.ink).frame(maxWidth: .infinity, alignment: .leading)
                    if let tab = browser.tabs.first(where: { $0.id == notice.tab }), tab.blocked != nil {
                        Button("Öffnen") { browser.dismissNotice(); tab.openBlocked() }.font(.subheadline.weight(.semibold)).foregroundStyle(Color.brand).frame(minHeight: 44)
                    }
                }
                .padding(.horizontal, 18)
                .frame(minHeight: 50)
                .background(Color.raised, in: RoundedRectangle(cornerRadius: 17, style: .continuous))
                .shadow(color: .black.opacity(0.18), radius: 18, y: 6)
                .padding(.horizontal, 12)
                .padding(.bottom, 68)
                .frame(maxWidth: 560)
                .onTapGesture { browser.dismissNotice() }
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .id(notice.id)
                .onAppear { AccessibilityNotification.Announcement(notice.text).post() }
            }
        }
        .animation(.smoothMove, value: browser.notice)
    }
}
