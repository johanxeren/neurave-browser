import Foundation
import WebKit

/// Lädt Manifeste und Videodaten mit denselben Kopfzeilen und Cookies, die auch die Seite verwendet.
/// Private Tabs teilen sich einen eigenen, der mit dem letzten von ihnen verschwindet.
@MainActor
final class MediaFetcher {
    static let shared = MediaFetcher(store: .default())
    /// Cookies und Daten der Webseiten.
    let store: WKWebsiteDataStore
    let isPrivate: Bool
    private let session: URLSession
    /// Für Downloads: wartet bei fehlendem Netz, statt sofort aufzugeben. Teilt sich die Cookies mit der anderen Sitzung.
    let transfers: URLSession
    /// Setzt unterbrochene Downloads von Seiten fort. Der Tab, aus dem sie stammen, kann schon geschlossen sein.
    private(set) lazy var carrier = WKWebView(frame: .zero, configuration: BrowserTab.configuration(store))

    init(store: WKWebsiteDataStore, isPrivate: Bool = false) {
        self.store = store
        self.isPrivate = isPrivate
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 12
        session = URLSession(configuration: c)
        c.timeoutIntervalForRequest = 30
        c.waitsForConnectivity = true
        transfers = URLSession(configuration: c)
    }

    static func headers(frame: String, media: URL) -> [String: String] {
        guard let page = URL(string: frame), Sites.isWeb(page), let host = page.host() else { return [:] }
        let origin = "\(page.scheme!)://\(host)" + (page.port.map { ":\($0)" } ?? "")
        var out = ["Referer": origin + "/"]
        if Sites.host(page) != Sites.host(media) || page.port != media.port { out["Origin"] = origin }
        return out
    }

    func cookies() async -> [HTTPCookie] { await store.httpCookieStore.allCookies() }

    func request(_ url: URL, headers: [String: String], agent: String) async -> URLRequest {
        // Der eigene Cookie-Speicher der Sitzung achtet selbst auf die passende Domain, auch bei Weiterleitungen.
        for cookie in await cookies() { session.configuration.httpCookieStorage?.setCookie(cookie) }
        var request = URLRequest(url: url)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if !agent.isEmpty { request.setValue(agent, forHTTPHeaderField: "User-Agent") }
        return request
    }

    func load(_ url: URL, headers: [String: String], agent: String, waits: Bool = false) async -> (Data, HTTPURLResponse)? {
        guard let (data, response) = try? await (waits ? transfers : session).data(for: request(url, headers: headers, agent: agent)), let http = response as? HTTPURLResponse else { return nil }
        return (data, http)
    }

    func manifest(_ url: URL, headers: [String: String], agent: String) async -> (body: String, address: String, mime: String)? {
        guard let (data, http) = await load(url, headers: headers, agent: agent), http.statusCode == 200, data.count < 1 << 20,
              let body = String(data: data, encoding: .utf8) else { return nil }
        return (body, http.url?.absoluteString ?? url.absoluteString, http.mimeType ?? "")
    }
}
