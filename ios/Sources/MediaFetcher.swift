import Foundation
import WebKit

/// Lädt Manifeste und Videodaten mit denselben Kopfzeilen und Cookies, die auch die Seite verwendet.
@MainActor
enum MediaFetcher {
    static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 12
        return URLSession(configuration: c)
    }()

    /// Für Downloads: wartet bei fehlendem Netz, statt sofort aufzugeben. Teilt sich die Cookies mit der anderen Sitzung.
    static let transfers: URLSession = {
        let c = session.configuration
        c.timeoutIntervalForRequest = 30
        c.waitsForConnectivity = true
        return URLSession(configuration: c)
    }()

    static func headers(frame: String, media: URL) -> [String: String] {
        guard let page = URL(string: frame), Sites.isWeb(page), let host = page.host() else { return [:] }
        let origin = "\(page.scheme!)://\(host)" + (page.port.map { ":\($0)" } ?? "")
        var out = ["Referer": origin + "/"]
        if Sites.host(page) != Sites.host(media) || page.port != media.port { out["Origin"] = origin }
        return out
    }

    static func cookies() async -> [HTTPCookie] { await WKWebsiteDataStore.default().httpCookieStore.allCookies() }

    static func request(_ url: URL, headers: [String: String], agent: String) async -> URLRequest {
        // Der eigene Cookie-Speicher der Sitzung achtet selbst auf die passende Domain, auch bei Weiterleitungen.
        for cookie in await cookies() { session.configuration.httpCookieStorage?.setCookie(cookie) }
        var request = URLRequest(url: url)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if !agent.isEmpty { request.setValue(agent, forHTTPHeaderField: "User-Agent") }
        return request
    }

    static func load(_ url: URL, headers: [String: String], agent: String, with other: URLSession? = nil) async -> (Data, HTTPURLResponse)? {
        guard let (data, response) = try? await (other ?? session).data(for: request(url, headers: headers, agent: agent)), let http = response as? HTTPURLResponse else { return nil }
        return (data, http)
    }

    static func manifest(_ url: URL, headers: [String: String], agent: String) async -> (body: String, address: String, mime: String)? {
        guard let (data, http) = await load(url, headers: headers, agent: agent), http.statusCode == 200, data.count < 1 << 20,
              let body = String(data: data, encoding: .utf8) else { return nil }
        return (body, http.url?.absoluteString ?? url.absoluteString, http.mimeType ?? "")
    }
}
