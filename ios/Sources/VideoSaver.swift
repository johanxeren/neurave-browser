import UIKit
import WebKit

enum SaveFailure: String, Error {
    case encrypted, live, expired, network, format, disk

    var text: String {
        switch self {
        case .encrypted: "Dieses Video ist verschlüsselt und lässt sich nicht speichern."
        case .live: "Livestreams lassen sich nicht speichern."
        case .expired: "Der Link ist abgelaufen. Lade die Seite neu und versuche es noch einmal."
        case .network: "Die Verbindung ist abgebrochen."
        case .format: "Dieses Videoformat lässt sich nicht speichern."
        case .disk: "Die Datei konnte nicht geschrieben werden. Prüfe den freien Speicherplatz."
        }
    }
}

/// Schon geladene Teile eines Videos. Nach einer Pause oder einem Abbruch kommen sie von hier statt aus dem Netz.
@MainActor
final class PartStore {
    typealias Answer = (status: Int, headers: [String: String], data: Data)
    private let folder: URL
    private var parts: [String: (file: URL, status: Int, headers: [String: String])] = [:]

    init(folder: URL) { self.folder = folder }

    func find(_ key: String) async -> Answer? {
        guard let part = parts[key], let data = await Task.detached(operation: { try? Data(contentsOf: part.file) }).value else { return nil }
        return (part.status, part.headers, data)
    }

    func keep(_ answer: Answer, for key: String) async {
        let file = folder.appending(path: UUID().uuidString), data = answer.data
        guard await Task.detached(operation: { (try? data.write(to: file)) != nil }).value else { return }
        parts[key] = (file, answer.status, answer.headers)
    }
}

/// Setzt ein HLS- oder DASH-Video zu einer MP4-Datei zusammen, mit demselben Code wie auf dem PC (engine/save.js).
/// Der Code läuft in einer eigenen, unsichtbaren Webansicht. Er erreicht nur diese beiden Wege: Segment laden, Stück schreiben.
@MainActor
final class VideoSaver: NSObject {
    private let video: Video
    private let height: Int
    private let agent: String
    private let file: FileHandle
    private let store: PartStore
    private let progress: (Double) -> Void
    private var web: WKWebView?
    private var ready: CheckedContinuation<Void, Never>?
    private var ended: CheckedContinuation<String, Never>?
    private var running: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(video: Video, height: Int?, agent: String, file: FileHandle, store: PartStore, progress: @escaping (Double) -> Void) {
        self.video = video
        self.height = height ?? 0
        self.agent = agent
        self.file = file
        self.store = store
        self.progress = progress
    }

    func run() async throws {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(self, forURLScheme: "neurave")
        configuration.userContentController.addScriptMessageHandler(WriteRelay(saver: self), contentWorld: .page, name: "speichern")
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        self.web = web
        defer { close() }
        web.navigationDelegate = self
        web.alpha = 0.01
        web.isUserInteractionEnabled = false
        web.accessibilityElementsHidden = true
        // Ohne Fenster würde iOS die Ansicht drosseln.
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first(where: \.isKeyWindow)?.addSubview(web)
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            ready = done
            web.load(URLRequest(url: URL(string: "neurave://app/index.html")!))
        }
        // Nach einem Abbruch antwortet die Webansicht nicht mehr. Deshalb beendet close() das Warten selbst.
        let result = await withTaskCancellationHandler {
            await withCheckedContinuation { (done: CheckedContinuation<String, Never>) in
                ended = done
                web.callAsyncJavaScript("return await start(url, type, height)", arguments: ["url": video.url, "type": video.type, "height": height], in: nil, in: .page) { [weak self] answer in
                    self?.end((try? answer.get()) as? String ?? "format")
                }
            }
        } onCancel: {
            Task { @MainActor in self.close() }
        }
        try Task.checkCancellation()
        if !result.isEmpty { throw SaveFailure(rawValue: result) ?? .format }
    }

    private func end(_ result: String) {
        ended?.resume(returning: result)
        ended = nil
    }

    private func close() {
        running.values.forEach { $0.cancel() }
        running = [:]
        web?.configuration.userContentController.removeAllScriptMessageHandlers()
        // Die leere Seite beendet auch das noch laufende Skript.
        web?.loadHTMLString("", baseURL: nil)
        web?.removeFromSuperview()
        web = nil
        end("network")
        ready?.resume()
        ready = nil
    }

    fileprivate func receive(_ body: Any) async -> Bool {
        guard let message = body as? [String: Any] else { return false }
        if let part = message["part"] as? Double { progress(part); return true }
        guard let at = message["at"] as? UInt64, let text = message["data"] as? String else { return false }
        // Umwandeln und Schreiben dauern bei großen Stücken mehrere Bilder lang, also nicht auf dem Hauptthread.
        return await Task.detached { [file] in
            guard let data = Data(base64Encoded: text) else { return false }
            do {
                try file.seek(toOffset: at)
                try file.write(contentsOf: data)
                return true
            } catch { return false }
        }.value
    }
}

extension VideoSaver: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        ready?.resume()
        ready = nil
    }

    /// iOS hat die unsichtbare Seite bei Speichermangel beendet.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { close() }
}

extension VideoSaver: WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let key = ObjectIdentifier(task)
        running[key] = Task {
            let (status, headers, data) = await answer(task.request)
            // Nach einem Abbruch darf WebKit nichts mehr bekommen.
            guard !Task.isCancelled, running.removeValue(forKey: key) != nil, let url = task.request.url,
                  let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else { return }
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) { running.removeValue(forKey: ObjectIdentifier(task))?.cancel() }

    private func answer(_ request: URLRequest) async -> PartStore.Answer {
        switch request.url?.path() {
        case "/index.html":
            return (200, ["Content-Type": "text/html; charset=utf-8"], Data("<!doctype html><script src=\"/save.js\"></script>".utf8))
        case "/save.js":
            return (200, ["Content-Type": "text/javascript; charset=utf-8"], Data(MediaCore.resource("save.js").utf8))
        case "/load":
            guard let url = request.url, let text = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "u" })?.value,
                  let target = URL(string: text), Sites.isWeb(target) else { return (400, [:], Data()) }
            let range = request.value(forHTTPHeaderField: "Range"), key = (range ?? "") + " " + text
            if let known = await store.find(key) { return known }
            var headers = MediaFetcher.headers(frame: video.frame, media: target)
            headers["Range"] = range
            guard let (data, response) = await MediaFetcher.load(target, headers: headers, agent: agent, with: MediaFetcher.transfers) else { return (502, [:], Data()) }
            var out = ["Content-Type": "application/octet-stream", "X-Final-Url": response.url?.absoluteString ?? text]
            if let range = response.value(forHTTPHeaderField: "Content-Range") { out["Content-Range"] = range }
            if 200..<300 ~= response.statusCode { await store.keep((response.statusCode, out, data), for: key) }
            return (response.statusCode, out, data)
        default: return (404, [:], Data())
        }
    }
}

/// Bricht den Zyklus zwischen Webansicht und Speicherung.
private final class WriteRelay: NSObject, WKScriptMessageHandlerWithReply {
    weak var saver: VideoSaver?
    init(saver: VideoSaver) { self.saver = saver }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) { (await saver?.receive(message.body) ?? false, nil) }
}
