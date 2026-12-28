import Combine
import Observation
import UIKit
import WebKit

@MainActor @Observable
final class BrowserTab: NSObject, Identifiable {
    let id = UUID()
    /// Lädt mit den Cookies dieses Tabs. Private Tabs haben einen eigenen.
    let fetcher: MediaFetcher
    var isPrivate: Bool { fetcher.isPrivate }
    var isPinned = false
    private(set) var zoom = 1.0
    private(set) var url: URL?
    private(set) var title = ""
    private(set) var progress = 0.0
    private(set) var isLoading = false
    private(set) var canGoBack = false
    private(set) var canGoForward = false
    private(set) var videos: [Video] = []
    private(set) var hasProtectedVideo = false
    private(set) var failure: String?
    private(set) var snapshot: UIImage?
    var isDesktop = false { didSet { webView?.customUserAgent = isDesktop ? Self.desktopAgent : nil; webView?.reload() } }
    /// Zuletzt blockiertes Fenster oder Weiterleitungsziel, kann nachträglich geöffnet werden.
    private(set) var blocked: URL?

    @ObservationIgnored private(set) var webView: WKWebView?
    @ObservationIgnored private weak var browser: Browser?
    @ObservationIgnored private var watchers = Set<AnyCancellable>()
    @ObservationIgnored private var collector = MediaCore.shared.collector()
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var intent: (url: URL, until: Date)?
    @ObservationIgnored private var requested: URL?
    @ObservationIgnored private var refresh: Task<Void, Never>?
    @ObservationIgnored private var listsActive = false
    @ObservationIgnored private var needsReload = false

    static let desktopAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
    private static let script = MediaCore.resource("detect.js")

    init(browser: Browser, url: URL? = nil, title: String = "", fetcher: MediaFetcher? = nil) {
        self.fetcher = fetcher ?? .shared
        super.init()
        self.browser = browser
        self.url = url
        self.title = title
    }

    var name: String { !title.isEmpty ? title : url == nil ? isPrivate ? "Privater Tab" : "Neuer Tab" : Sites.label(url) }
    var isProtected: Bool { protects(url) }
    private func protects(_ target: URL?) -> Bool {
        guard let browser else { return false }
        return browser.preferences.adblock && !browser.allowsAds(on: target, in: self)
    }

    // MARK: Webansicht

    static func configuration(_ store: WKWebsiteDataStore) -> WKWebViewConfiguration {
        let c = WKWebViewConfiguration()
        c.websiteDataStore = store
        c.allowsInlineMediaPlayback = true
        c.allowsPictureInPictureMediaPlayback = true
        c.preferences.isElementFullscreenEnabled = true
        // Ohne Safari-Kennung lehnen manche Seiten, etwa Anmeldungen, eingebettete Ansichten ab.
        let version = UIDevice.current.systemVersion.split(separator: ".").prefix(2).joined(separator: ".")
        c.applicationNameForUserAgent = "Version/\(version) Mobile/15E148 Safari/604.1"
        return c
    }

    /// Erzeugt die Ansicht erst, wenn der Tab gebraucht wird. Neue Fenster bringen ihre Konfiguration mit.
    func wake(with configuration: WKWebViewConfiguration? = nil) {
        guard webView == nil else { return }
        let configuration = configuration ?? Self.configuration(fetcher.store)
        let content = WKUserContentController()
        content.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .page))
        content.add(MessageRelay(tab: self), contentWorld: .page, name: "neurave")
        configuration.userContentController = content
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 700), configuration: configuration)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        web.isFindInteractionEnabled = true
        // Bis zum ersten Inhalt durchsichtig, sonst blitzt es im dunklen Design weiß auf.
        web.isOpaque = false
        web.backgroundColor = .clear
        let pull = UIRefreshControl()
        pull.addAction(UIAction { [weak web, weak pull] _ in web?.reload(); pull?.endRefreshing() }, for: .valueChanged)
        web.scrollView.refreshControl = pull
        webView = web

        web.publisher(for: \.title).sink { [weak self] in self?.titleChanged($0 ?? "") }.store(in: &watchers)
        web.publisher(for: \.url).sink { [weak self] in if let new = $0, Sites.isWeb(new) { self?.urlChanged(new) } }.store(in: &watchers)
        web.publisher(for: \.estimatedProgress).sink { [weak self] in self?.progress = $0 }.store(in: &watchers)
        web.publisher(for: \.isLoading).sink { [weak self] in self?.isLoading = $0 }.store(in: &watchers)
        web.publisher(for: \.canGoBack).sink { [weak self] in self?.canGoBack = $0 }.store(in: &watchers)
        web.publisher(for: \.canGoForward).sink { [weak self] in self?.canGoForward = $0 }.store(in: &watchers)
        applyBlocker()
        applyZoom()
        if let url { load(url) }
    }

    func load(_ target: URL) {
        url = target
        requested = target
        failure = nil
        if webView == nil { wake() } else { webView?.load(URLRequest(url: target)) }
    }

    /// Die Kennung der Webansicht, damit Manifest und Player wie die Seite selbst auftreten.
    func agent() async -> String { (try? await webView?.evaluateJavaScript("navigator.userAgent") as? String) ?? "" }

    func shown() {
        if webView == nil { if url != nil { wake() } } else if needsReload { webView?.reload() }
        needsReload = false
    }

    func reload() {
        if failure != nil, let url { load(url) } else { webView?.reload() }
    }

    func applyBlocker() { applyBlocker(for: url) }
    private func applyBlocker(for target: URL?) {
        guard let content = webView?.configuration.userContentController else { return }
        let lists = ContentBlocker.shared.lists, wanted = protects(target) && !lists.isEmpty
        guard wanted != listsActive else { return }
        listsActive = wanted
        content.removeAllContentRuleLists()
        if wanted { for list in lists { content.add(list) } }
    }

    /// Zoom gilt je Seite und übersteht jedes Laden.
    func applyZoom() {
        zoom = browser?.zoom(on: url, in: self) ?? 1
        if let webView, abs(webView.pageZoom - CGFloat(zoom)) > 0.004 { webView.pageZoom = CGFloat(zoom) }
    }

    func takeSnapshot() async {
        guard let webView, webView.window != nil, url != nil else { return }
        let configuration = WKSnapshotConfiguration()
        configuration.snapshotWidth = 360
        if let image = try? await webView.takeSnapshot(configuration: configuration) { snapshot = image }
    }

    func close() {
        refresh?.cancel()
        webView?.stopLoading()
        webView?.configuration.userContentController.removeAllScriptMessageHandlers()
        webView?.removeFromSuperview()
        webView = nil
    }

    private func titleChanged(_ new: String) {
        guard new != title, !(new.isEmpty && isLoading) else { return }
        title = new
        if let url, !isPrivate { browser?.retitle(url, new) }
    }

    private func urlChanged(_ new: URL) {
        guard new != url else { return }
        url = new
        applyZoom()
        browser?.save()
    }

    // MARK: Erkennung

    fileprivate func receive(_ message: WKScriptMessage) {
        // Diese Nachrichten kann jede Webseite fälschen. Sie füllen nur Listen und werden vor jeder Nutzung geprüft.
        guard let body = message.body as? [String: Any], let data = body["d"] as? [String: Any] else { return }
        switch body["neurave"] as? String {
        case "media":
            guard let text = data["url"] as? String, let link = URL(string: text), Sites.isWeb(link) else { return }
            var report = data
            report["page"] = url?.absoluteString ?? ""
            report["frame"] = message.frameInfo.request.url?.absoluteString ?? ""
            guard collector.add(report) else { return }
            if collector.needsManifest(text) { fetchLater(text) }
            showVideos()
        case "drm": hasProtectedVideo = true
        case "intent":
            if let text = data["url"] as? String, let link = URL(string: text) { intent = (link, Date.now.addingTimeInterval(2)) }
        default: break
        }
    }

    private func showVideos() {
        guard refresh == nil else { return }
        refresh = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(120))
            guard let self, !Task.isCancelled else { return }
            refresh = nil
            videos = collector.list()
        }
    }

    /// Safari lädt HLS selbst, ohne dass die Seite das Manifest sieht. Dann holt die App es einmal nach.
    private func fetchLater(_ text: String) {
        let current = generation
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(1.5))
            guard let self, generation == current, collector.needsManifest(text), let link = URL(string: text) else { return }
            let frame = collector.list().first { $0.url == text }?.frame ?? ""
            guard let found = await fetcher.manifest(link, headers: MediaFetcher.headers(frame: frame, media: link), agent: await agent()), generation == current else { return }
            if collector.add(["url": text, "finalUrl": found.address, "mime": found.mime, "body": found.body, "source": "network"]) { showVideos() }
        }
    }

    private func resetVideos() {
        generation += 1
        refresh?.cancel()
        refresh = nil
        collector = MediaCore.shared.collector()
        videos = []
        hasProtectedVideo = false
        blocked = nil
    }

    private func isIntended(_ target: URL) -> Bool {
        guard let intent, intent.until > .now else { return false }
        return intent.url.absoluteString == target.absoluteString
    }

    func openBlocked() {
        guard let blocked else { return }
        self.blocked = nil
        browser?.open(blocked, from: self)
    }
}

/// Bricht den Zyklus zwischen Tab und Webansicht.
private final class MessageRelay: NSObject, WKScriptMessageHandler {
    weak var tab: BrowserTab?
    init(tab: BrowserTab) { self.tab = tab }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) { tab?.receive(message) }
}

// MARK: - Navigation

extension BrowserTab: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let target = navigationAction.request.url else { return .cancel }
        if navigationAction.shouldPerformDownload { return .download }
        let scheme = target.scheme?.lowercased() ?? ""
        guard ["http", "https", "about", "blob", "data"].contains(scheme) else {
            if isIntended(target), scheme != "javascript", scheme != "file" { await UIApplication.shared.open(target) }
            else { browser?.notify("Die Seite wollte ungefragt eine App öffnen. Das wurde blockiert.") }
            return .cancel
        }
        guard navigationAction.targetFrame?.isMainFrame == true, Sites.isWeb(target) else { return .allow }
        // Eigene Eingaben und angetippte Links sind frei. Alles andere darf nicht auf eine Werbedomain führen.
        let foreign = url != nil && Sites.site(target) != Sites.site(webView.url)
        let own = requested == target || isIntended(target) || [.backForward, .reload].contains(navigationAction.navigationType)
        if webView.url != nil, foreign, !own, isProtected, ContentBlocker.shared.isAd(target) {
            blocked = target
            browser?.notify("Weiterleitung zu \(Sites.label(target)) blockiert.", for: self)
            return .cancel
        }
        if protects(target) { await ContentBlocker.shared.prepare(atMost: 2) }
        applyBlocker(for: target)
        return .allow
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        return !navigationResponse.canShowMIMEType || disposition.lowercased().hasPrefix("attachment") ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { browser?.downloads.start(download, from: fetcher) }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { browser?.downloads.start(download, from: fetcher) }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        requested = nil
        failure = nil
        webView.isOpaque = true
        resetVideos()
        applyZoom()
        if let current = webView.url, Sites.isWeb(current), !isPrivate { browser?.visited(current) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { titleChanged(webView.title ?? "") }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        // Abgebrochen, zum Download geworden oder von uns gestoppt: kein Fehler.
        if error.code == NSURLErrorCancelled || error.domain == "WebKitErrorDomain" && error.code == 102 {
            if let shown = webView.url { url = shown }
            return
        }
        failure = switch error.code {
        case NSURLErrorNotConnectedToInternet: "Du bist nicht mit dem Internet verbunden."
        case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed: "Diese Adresse gibt es nicht. Prüfe die Schreibweise."
        case NSURLErrorCannotConnectToHost: "Der Server der Seite nimmt gerade keine Verbindung an."
        case NSURLErrorTimedOut: "Die Seite antwortet nicht."
        case NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorSecureConnectionFailed:
            "Die Verbindung ist nicht sicher. Das Zertifikat der Seite ist ungültig."
        default: error.localizedDescription
        }
    }

    /// iOS beendet Seiten bei Speichermangel. Verdeckte Tabs laden erst wieder, wenn sie gebraucht werden.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if browser?.activeID == id { webView.reload() } else { needsReload = true }
    }

    func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let space = challenge.protectionSpace
        guard [NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodHTTPDigest].contains(space.authenticationMethod), challenge.previousFailureCount < 3 else { return (.performDefaultHandling, nil) }
        guard let (user, password) = await Dialog.login(host: space.host) else { return (.cancelAuthenticationChallenge, nil) }
        return (.useCredential, URLCredential(user: user, password: password, persistence: .forSession))
    }
}

// MARK: - Fenster und Dialoge

extension BrowserTab: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let browser, let target = navigationAction.request.url else { return nil }
        let intended = isIntended(target), web = Sites.isWeb(target)
        let always = browser.allowsPopups(on: url, in: self)
        var allowed = always || web && (intended || Sites.login.contains(Sites.host(target)) || Sites.site(target) == Sites.site(url))
        if allowed, !always, !intended, isProtected, ContentBlocker.shared.isAd(target) { allowed = false }
        guard allowed else {
            if web { blocked = target }
            browser.notify(web ? "Popup von \(Sites.label(target)) blockiert." : "Popup blockiert.", for: web ? self : nil)
            return nil
        }
        return browser.adopt(configuration, after: self)
    }

    func webViewDidClose(_ webView: WKWebView) { browser?.close(self) }

    /// Langes Drücken auf einen Link. Die Einträge von iOS bleiben darunter stehen.
    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo) async -> UIContextMenuConfiguration? {
        guard let link = elementInfo.linkURL, Sites.isWeb(link) else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] known in
            var own = [UIAction(title: "In neuem Tab öffnen", image: UIImage(systemName: "plus.square.on.square")) { _ in if let self { self.browser?.open(link, from: self) } }]
            if self?.isPrivate == false { own.append(UIAction(title: "Privat öffnen", image: UIImage(systemName: "eye.slash")) { _ in self?.browser?.newPrivateTab(link) }) }
            return UIMenu(children: [UIMenu(options: .displayInline, children: own)] + known)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await Dialog.ask(title: Sites.label(webView.url), message: message, confirm: "OK", cancel: nil)
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await Dialog.ask(title: Sites.label(webView.url), message: message, confirm: "OK", cancel: "Abbrechen")
    }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await Dialog.input(title: Sites.label(webView.url), message: prompt, fields: [(defaultText ?? "", false)])?.first
    }
}

@MainActor
enum Dialog {
    static var top: UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var controller = scenes.flatMap(\.windows).first(where: \.isKeyWindow)?.rootViewController
        while let next = controller?.presentedViewController { controller = next }
        return controller is UIAlertController ? nil : controller
    }

    static func ask(title: String, message: String, confirm: String, cancel: String?) async -> Bool {
        guard let top else { return false }
        return await withCheckedContinuation { done in
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            if let cancel { alert.addAction(UIAlertAction(title: cancel, style: .cancel) { _ in done.resume(returning: false) }) }
            alert.addAction(UIAlertAction(title: confirm, style: .default) { _ in done.resume(returning: true) })
            top.present(alert, animated: true)
        }
    }

    static func input(title: String, message: String, fields: [(text: String, secret: Bool)]) async -> [String]? {
        guard let top else { return nil }
        return await withCheckedContinuation { done in
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            for field in fields { alert.addTextField { $0.text = field.text; $0.isSecureTextEntry = field.secret; $0.autocapitalizationType = .none } }
            alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel) { _ in done.resume(returning: nil) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in done.resume(returning: alert?.textFields?.map { $0.text ?? "" }) })
            top.present(alert, animated: true)
        }
    }

    static func login(host: String) async -> (String, String)? {
        guard let answer = await input(title: host, message: "Diese Seite verlangt Benutzername und Passwort.", fields: [("", false), ("", true)]), answer.count == 2 else { return nil }
        return (answer[0], answer[1])
    }
}
