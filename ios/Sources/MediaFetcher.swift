import Foundation
import WebKit

/// Lädt Manifeste mit denselben Kopfzeilen und Cookies, die auch die Seite verwendet.
@MainActor
enum MediaFetcher {
    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 12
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

    static func manifest(_ url: URL, headers: [String: String], agent: String) async -> (body: String, address: String, mime: String)? {
        // Der eigene Cookie-Speicher der Sitzung achtet selbst auf die passende Domain, auch bei Weiterleitungen.
        for cookie in await cookies() { session.configuration.httpCookieStorage?.setCookie(cookie) }
        var request = URLRequest(url: url)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if !agent.isEmpty { request.setValue(agent, forHTTPHeaderField: "User-Agent") }
        guard let (data, response) = try? await session.data(for: request), let http = response as? HTTPURLResponse, http.statusCode == 200, data.count < 1 << 20,
              let body = String(data: data, encoding: .utf8) else { return nil }
        return (body, http.url?.absoluteString ?? url.absoluteString, http.mimeType ?? "")
    }
}
