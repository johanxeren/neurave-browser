import Foundation

struct Bookmark: Codable, Identifiable, Equatable {
    var url: String
    var title: String
    var id: String { url }
}

struct Visit: Codable, Identifiable, Equatable {
    var url: String
    var title: String
    var last: Date
    var count: Int
    var id: String { url }
}

struct SavedTab: Codable, Equatable {
    var url: String
    var title: String
    var pinned: Bool?
}

/// Ausnahmen je Seite. In privaten Tabs gelten eigene, bis der letzte geschlossen ist.
struct SiteRules: Codable, Equatable {
    var ads: Set<String> = []
    var popups: Set<String> = []
    var zoom: [String: Double] = [:]
}

struct Preferences: Codable, Equatable {
    var adblock = true
    var saveHistory = true
    var search = "google"
    /// google oder own (eigene Startseite mit Lesezeichen)
    var startPage = "google"
    var theme = "system"
    var restoreSession = true
    var adsAllowed: Set<String> = []
    var popupsAllowed: Set<String> = []
    var zoom: [String: Double] = [:]

    init() {}
    /// Fehlende Felder behalten ihren Standard, damit eine neue Version alte Dateien lesen kann.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        adblock = try c.decodeIfPresent(Bool.self, forKey: .adblock) ?? adblock
        saveHistory = try c.decodeIfPresent(Bool.self, forKey: .saveHistory) ?? saveHistory
        search = try c.decodeIfPresent(String.self, forKey: .search) ?? search
        startPage = try c.decodeIfPresent(String.self, forKey: .startPage) ?? startPage
        theme = try c.decodeIfPresent(String.self, forKey: .theme) ?? theme
        restoreSession = try c.decodeIfPresent(Bool.self, forKey: .restoreSession) ?? restoreSession
        zoom = try c.decodeIfPresent([String: Double].self, forKey: .zoom) ?? zoom
        adsAllowed = try c.decodeIfPresent(Set<String>.self, forKey: .adsAllowed) ?? adsAllowed
        popupsAllowed = try c.decodeIfPresent(Set<String>.self, forKey: .popupsAllowed) ?? popupsAllowed
    }
}

struct SavedState: Codable {
    var preferences = Preferences()
    var bookmarks: [Bookmark] = []
    var visits: [Visit] = []
    var tabs: [SavedTab] = []
    var active = 0
}

/// Was für ein Video zum Speichern gewählt ist. Bleibt, solange die App läuft.
struct Wish: Equatable {
    var height: Int?
    var format: String?
    var audio = ""
}

struct Link: Identifiable, Equatable {
    var url: String
    var title: String
    var isBookmark = false
    var id: String { url }
}

/// Ein erkanntes Video, so wie es shared/media.js liefert.
struct Video: Codable, Identifiable, Equatable {
    struct Variant: Codable, Equatable { var height: Double; var bandwidth: Double }
    struct Track: Codable, Equatable { var name: String }
    struct Info: Codable, Equatable {
        var live: Bool
        var encrypted: Bool
        var duration: Double
        var variants: [Variant]
        var audio: [Track]
        var subtitles: [Track]
    }
    var url: String
    var type: String
    var size: Double
    var drm: Bool
    var frame: String
    var info: Info?
    var id: String { url }

    var host: String { URL(string: url)?.host() ?? "" }
    var fileExtension: String { URL(string: url)?.pathExtension.lowercased() ?? "" }
    var heights: [Int] { Array(Set((info?.variants ?? []).map { Int($0.height) }.filter { $0 > 0 })).sorted(by: >) }
    /// iOS spielt HLS und MP4 selbst ab. DASH, WebM und MKV gehen nur auf der Seite.
    var isPlayable: Bool { !drm && (type == "hls" || type == "file" && !["webm", "mkv"].contains(fileExtension)) }

    var isSavable: Bool { !drm && info?.live != true && info?.encrypted != true }

    static let sounds = ["m4a", "mp3", "wav"]
    /// Das Format, in dem das Video beim Anbieter liegt. Aus Einzelteilen wird ohne andere Wahl MP4.
    var ownFormat: String { type == "file" && ["webm", "mkv", "mov", "m4v"].contains(fileExtension) ? fileExtension : "mp4" }
    /// Zielformate mit Namen. Für MP3 und WAV rechnet WebKit den Ton um, das kann es erst ab iOS 26.
    var formats: [(id: String, name: String)] {
        var out = [("mp4", "MP4"), ("mkv", "MKV"), ("m4a", "Nur Ton: M4A")]
        if !out.contains(where: { $0.0 == ownFormat }) { out.insert((ownFormat, ownFormat.uppercased()), at: 0) }
        if #available(iOS 26, *) { out += [("mp3", "Nur Ton: MP3"), ("wav", "Nur Ton: WAV")] }
        return out
    }
    var tracks: [String] {
        var seen: Set<String> = []
        return (info?.audio ?? []).map(\.name).filter { !$0.isEmpty && seen.insert($0).inserted }
    }
    /// Aus „de“ wird „Deutsch“, Namen bleiben, wie sie sind.
    static func language(_ name: String) -> String {
        name.range(of: "^[a-z]{2,3}(-[a-z0-9]+)*$", options: [.regularExpression, .caseInsensitive]) == nil ? name : Locale(identifier: "de").localizedString(forIdentifier: name) ?? name
    }

    var facts: [String] {
        var out: [String] = []
        if info?.live == true { out.append("Live") }
        if let best = heights.first { out.append((heights.count > 1 ? "bis " : "") + "\(best)p") }
        switch type {
        case "hls": out.append("HLS")
        case "dash": out.append("DASH")
        default: out.append(fileExtension.isEmpty ? "Datei" : fileExtension.uppercased())
        }
        if let info, !info.live, info.duration > 0 {
            out.append(Duration.seconds(info.duration).formatted(.time(pattern: info.duration >= 3600 ? .hourMinuteSecond : .minuteSecond)))
        }
        if size > 0 { out.append(Int64(size).formatted(.byteCount(style: .file))) }
        if let info, info.audio.count > 1 { out.append("\(info.audio.count) Tonspuren") }
        if info?.subtitles.isEmpty == false { out.append("Untertitel") }
        if drm { out.append("DRM-geschützt") }
        return out
    }
}

enum Sites {
    /// Anmeldefenster dieser Anbieter dürfen sich nach einem Tippen öffnen.
    static let login: Set<String> = [
        "accounts.google.com", "appleid.apple.com", "login.microsoftonline.com", "login.live.com", "github.com",
        "www.facebook.com", "discord.com", "www.paypal.com", "id.twitch.tv", "steamcommunity.com", "x.com", "api.twitter.com"
    ]
    static let engines = [("google", "Google"), ("duckduckgo", "DuckDuckGo"), ("startpage", "Startpage"), ("ecosia", "Ecosia"), ("bing", "Bing")]
    static let google = URL(string: "https://www.google.com/")!

    static func isWeb(_ url: URL) -> Bool { ["http", "https"].contains(url.scheme?.lowercased() ?? "") }
    static func host(_ url: URL?) -> String { url?.host()?.lowercased() ?? "" }
    static func label(_ url: URL?) -> String { let h = host(url); return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h }

    /// Registrierbare Domain, vereinfacht: kennt Endungen wie co.uk oder com.au.
    static func site(_ url: URL?) -> String {
        let host = Self.host(url), parts = host.split(separator: ".")
        if parts.count < 3 || host.contains(":") || parts.allSatisfy({ Int($0) != nil }) { return host }
        let second = ["co", "com", "org", "net", "gov", "ac", "edu", "or", "ne"].contains(String(parts[parts.count - 2]))
        return parts.suffix(parts.last!.count == 2 && second ? 3 : 2).joined(separator: ".")
    }

    /// Macht aus einer Eingabe eine Adresse oder eine Suche. Andere Schemata als http(s) werden gesucht, nie geöffnet.
    static func address(_ input: String, search: String) -> URL? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if let url = URL(string: text), isWeb(url), !host(url).isEmpty, url.user() == nil { return url }
        func matches(_ pattern: String) -> Bool { text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil }
        if matches(#"^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]\S*)?$"#) { return URL(string: "http://" + text) }
        if matches(#"^(?:[\p{L}\p{N}_-]+\.)+[a-z][a-z0-9-]+(?::\d+)?(?:[/?#]\S*)?$"#), let url = URL(string: "https://" + text) { return url }
        let base = switch search {
        case "duckduckgo": "https://duckduckgo.com/?q="
        case "startpage": "https://www.startpage.com/do/search?q="
        case "ecosia": "https://www.ecosia.org/search?q="
        case "bing": "https://www.bing.com/search?q="
        default: "https://www.google.com/search?q="
        }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        return URL(string: base + (text.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""))
    }
}
