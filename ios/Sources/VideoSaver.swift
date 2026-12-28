import CryptoKit
import UIKit
import WebKit

enum SaveFailure: String, Error, Codable {
    case encrypted, live, expired, network, format, disk, noaudio

    var text: String {
        switch self {
        case .encrypted: "Dieses Video ist verschlüsselt und lässt sich nicht speichern."
        case .live: "Livestreams lassen sich nicht speichern."
        case .expired: "Der Link ist abgelaufen. Lade die Seite neu und versuche es noch einmal."
        case .network: "Die Verbindung ist abgebrochen."
        case .format: "Das geht in diesem Format nicht. Versuche MKV oder ein anderes."
        case .disk: "Die Datei konnte nicht geschrieben werden. Prüfe den freien Speicherplatz."
        case .noaudio: "Dieses Video hat keinen Ton."
        }
    }
}

/// Schon geladene Teile eines Videos. Nach einer Pause, einem Abbruch oder einem Neustart kommen sie von hier statt aus dem Netz.
/// Dateinamen: Schlüssel, Strich, Gesamtgröße.
@MainActor
final class PartStore {
    private let folder: URL
    private var parts: [String: Int] = [:]

    init(folder: URL) {
        self.folder = folder
        for file in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] {
            let words = file.split(separator: "-")
            if words.count == 2, words[0].count == 64, let total = Int(words[1]) { parts[String(words[0])] = total }
        }
    }

    private static func key(_ url: String, _ range: String?) -> String {
        SHA256.hash(data: Data(((range ?? "") + " " + url).utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func find(_ url: String, range: String?) async -> (data: Data, total: Int)? {
        let key = Self.key(url, range)
        guard let total = parts[key] else { return nil }
        let file = folder.appending(path: "\(key)-\(total)")
        guard let data = await Task.detached(operation: { try? Data(contentsOf: file) }).value else { return nil }
        return (data, total)
    }

    /// Klappt das nicht, etwa bei vollem Speicher, wird das Stück beim Fortsetzen eben neu geladen.
    func keep(_ data: Data, total: Int, for url: String, range: String?) async {
        let key = Self.key(url, range), file = folder.appending(path: "\(key)-\(total)")
        if await Task.detached(operation: { (try? data.write(to: file, options: .atomic)) != nil }).value { parts[key] = total }
    }
}

/// Setzt HLS- und DASH-Videos zusammen und wandelt geladene Dateien um, mit demselben Code wie auf dem PC (engine/save.js).
/// Der Code läuft in einer eigenen, unsichtbaren Webansicht. Er erreicht nur diese beiden Wege: Daten laden, Stück schreiben.
@MainActor
final class VideoSaver: NSObject {
    private let order: Downloads.Order
    private let fetcher: MediaFetcher
    private let file: FileHandle
    private let store: PartStore
    /// Die schon geladene Datei, wenn nur umgewandelt wird.
    private let source: URL?
    /// Anteil der fertigen Arbeit und frisch aus dem Netz geladene Bytes.
    private let progress: (Double) -> Void
    private let loaded: (Int) -> Void
    private var web: WKWebView?
    private var ready: CheckedContinuation<Void, Never>?
    private var ended: CheckedContinuation<String, Never>?
    private var running: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(order: Downloads.Order, fetcher: MediaFetcher, file: FileHandle, store: PartStore, source: URL?, progress: @escaping (Double) -> Void, loaded: @escaping (Int) -> Void) {
        self.order = order
        self.fetcher = fetcher
        self.file = file
        self.store = store
        self.source = source
        self.progress = progress
        self.loaded = loaded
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
            // Nur unter dem Namen localhost gilt die Seite als sicher. Das verlangt WebKit für das Umrechnen von Ton.
            web.load(URLRequest(url: URL(string: "neurave://localhost/index.html")!))
        }
        // Nach einem Abbruch antwortet die Webansicht nicht mehr. Deshalb beendet close() das Warten selbst.
        let result = await withTaskCancellationHandler {
            await withCheckedContinuation { (done: CheckedContinuation<String, Never>) in
                ended = done
                let options: [String: Any] = ["url": order.video.url, "type": order.video.type, "height": order.height, "format": order.format, "audio": order.audio, "title": order.title]
                web.callAsyncJavaScript("return await start(options)", arguments: ["options": options], in: nil, in: .page) { [weak self] answer in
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

    private typealias Answer = (status: Int, headers: [String: String], data: Data)

    private func answer(_ request: URLRequest) async -> Answer {
        switch request.url?.path() {
        case "/index.html": (200, ["Content-Type": "text/html; charset=utf-8"], Data("<!doctype html><script src=\"/save.js\"></script>".utf8))
        case "/save.js": (200, ["Content-Type": "text/javascript; charset=utf-8"], Data(MediaCore.resource("save.js").utf8))
        case "/load": await load(request)
        default: (404, [:], Data())
        }
    }

    private func load(_ request: URLRequest) async -> Answer {
        let range = request.value(forHTTPHeaderField: "Range")
        if let source { return await Self.piece(of: source, range) ?? (507, [:], Data()) }
        guard let url = request.url, let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let text = query.first(where: { $0.name == "u" })?.value, let target = URL(string: text), Sites.isWeb(target) else { return (400, [:], Data()) }
        let keeps = query.contains { $0.name == "keep" }
        if keeps, let known = await store.find(text, range: range) {
            return Self.body(known.data, from: range.flatMap(Self.bounds)?.lowerBound, total: known.total)
        }
        var headers = MediaFetcher.headers(frame: order.video.frame, media: target)
        headers["Range"] = range
        guard let (data, response) = await fetcher.load(target, headers: headers, agent: order.agent, waits: true) else { return (502, [:], Data()) }
        loaded(data.count)
        var out = ["Content-Type": "application/octet-stream", "X-Final-Url": response.url?.absoluteString ?? text]
        if let part = response.value(forHTTPHeaderField: "Content-Range") { out["Content-Range"] = part }
        if keeps, response.statusCode == (range == nil ? 200 : 206) {
            await store.keep(data, total: out["Content-Range"]?.split(separator: "/").last.flatMap { Int($0) } ?? data.count, for: text, range: range)
        }
        return (response.statusCode, out, data)
    }

    /// Aus „bytes=0-99“ wird 0..<100.
    private nonisolated static func bounds(_ range: String) -> Range<Int>? {
        let numbers = range.dropFirst("bytes=".count).split(separator: "-").compactMap { Int($0) }
        return numbers.count == 2 && numbers[0] <= numbers[1] ? numbers[0]..<numbers[1] + 1 : nil
    }

    private nonisolated static func body(_ data: Data, from start: Int?, total: Int) -> Answer {
        guard let start else { return (200, ["Content-Type": "application/octet-stream"], data) }
        return (206, ["Content-Type": "application/octet-stream", "Content-Range": "bytes \(start)-\(start + data.count - 1)/\(total)"], data)
    }

    /// Ein Bereich einer Datei auf dem Gerät.
    private nonisolated static func piece(of file: URL, _ range: String?) async -> Answer? {
        guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
        defer { try? handle.close() }
        guard let bounds = range.flatMap(bounds), let total = try? handle.seekToEnd(), bounds.lowerBound < total,
              (try? handle.seek(toOffset: UInt64(bounds.lowerBound))) != nil, let data = try? handle.read(upToCount: bounds.count) else { return nil }
        return body(data, from: bounds.lowerBound, total: Int(total))
    }
}

/// Bricht den Zyklus zwischen Webansicht und Speicherung.
private final class WriteRelay: NSObject, WKScriptMessageHandlerWithReply {
    weak var saver: VideoSaver?
    init(saver: VideoSaver) { self.saver = saver }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) { (await saver?.receive(message.body) ?? false, nil) }
}
