import Combine
import Foundation

/// Lädt eine einzelne Datei in Stücken. Nach einer Pause, einem Abbruch oder einem Neustart geht es am Ende der Teildatei weiter.
@MainActor
struct FileSaver {
    private static let piece = 4 << 20
    let url: URL
    let frame: String
    let agent: String
    let file: URL
    let fetcher: MediaFetcher
    /// Geladene Bytes und, sobald der Server sie nennt, die Gesamtgröße.
    let report: @MainActor (Int, Int?) -> Void

    /// Kennung der Datei beim Server. Liefert er inzwischen eine andere, beginnt der Download von vorn.
    private var tag: URL { file.appendingPathExtension("kennung") }
    private var size: Int { (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int) ?? 0 }

    func run() async throws { while try await !next() {} }

    /// Holt das nächste Stück und meldet, ob die Datei damit vollständig ist.
    private func next() async throws -> Bool {
        try Task.checkCancellation()
        let had = size
        var headers = MediaFetcher.headers(frame: frame, media: url)
        headers["Accept-Encoding"] = "identity"
        headers["Range"] = "bytes=\(had)-\(had + Self.piece - 1)"
        if had > 0 { headers["If-Range"] = try? String(contentsOf: tag, encoding: .utf8) }
        let request = await fetcher.request(url, headers: headers, agent: agent)
        let watcher = DownloadProgress { [report] count, response in
            if response.statusCode == 200 { report(count, response.expectedContentLength > 0 ? Int(response.expectedContentLength) : nil) }
            else if response.statusCode == 206 { report(had + count, Self.total(response)) }
        }
        guard let (loaded, answer) = try? await fetcher.transfers.download(for: request, delegate: watcher), let response = answer as? HTTPURLResponse else {
            try Task.checkCancellation()
            throw SaveFailure.network
        }
        defer { try? FileManager.default.removeItem(at: loaded) }
        switch response.statusCode {
        case 206:
            let count = try await Self.append(loaded, to: file, at: had)
            let known = [response.value(forHTTPHeaderField: "ETag"), response.value(forHTTPHeaderField: "Last-Modified")].compactMap { $0 }.first { !$0.hasPrefix("W/") }
            try? known?.write(to: tag, atomically: true, encoding: .utf8)
            report(had + count, Self.total(response))
            if let total = Self.total(response) {
                if had + count < total, count == 0 { throw SaveFailure.network }
                return had + count >= total
            }
            return count < Self.piece
        case 200:
            // Dieser Server kennt keine Teilabrufe und schickt immer die ganze Datei.
            do {
                try? FileManager.default.removeItem(at: file)
                try FileManager.default.moveItem(at: loaded, to: file)
            } catch { throw SaveFailure.disk }
            report(size, size)
            return true
        case 416 where had > 0: return true
        case 408, 429, 500...: throw SaveFailure.network
        default: throw SaveFailure.expired
        }
    }

    /// Schreiben dauert bei großen Stücken mehrere Bilder lang, also nicht auf dem Hauptthread.
    private nonisolated static func append(_ piece: URL, to file: URL, at end: Int) async throws -> Int {
        do {
            let data = try Data(contentsOf: piece, options: .mappedIfSafe)
            if end == 0 { try data.write(to: file) } else {
                let handle = try FileHandle(forWritingTo: file)
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(end))
                try handle.write(contentsOf: data)
            }
            return data.count
        } catch { throw SaveFailure.disk }
    }

    private static func total(_ response: HTTPURLResponse) -> Int? {
        response.value(forHTTPHeaderField: "Content-Range")?.split(separator: "/").last.flatMap { Int($0) }
    }
}

/// Meldet, wie viel eine Übertragung schon geladen hat, sobald der Server geantwortet hat.
final class DownloadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @MainActor (Int, HTTPURLResponse) -> Void
    private var watcher: AnyCancellable?
    init(report: @escaping @MainActor (Int, HTTPURLResponse) -> Void) { self.report = report }
    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        let report = report
        watcher = task.publisher(for: \.countOfBytesReceived).receive(on: DispatchQueue.main).sink { [weak task] count in
            MainActor.assumeIsolated { if count > 0, let response = task?.response as? HTTPURLResponse { report(Int(count), response) } }
        }
    }
}
