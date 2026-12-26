import Combine
import Foundation

/// Lädt eine einzelne Videodatei in Stücken. Nach einer Pause oder einem Abbruch geht es am Ende der Teildatei weiter.
@MainActor
final class FileSaver {
    private static let piece = 4 << 20
    private let video: Video
    private let agent: String
    private let file: URL
    private var size = 0
    /// Kennung der Datei beim Server. Liefert er inzwischen eine andere, beginnt der Download von vorn.
    private var tag: String?

    init(video: Video, agent: String, file: URL) {
        self.video = video
        self.agent = agent
        self.file = file
    }

    func run(progress: @escaping @MainActor (Double) -> Void) async throws {
        guard let url = URL(string: video.url) else { throw SaveFailure.format }
        var failures = 0
        while true {
            do {
                if try await next(url, progress) { return }
                failures = 0
            } catch SaveFailure.network where failures < 8 {
                failures += 1
                try await Task.sleep(for: .seconds(min(30, 1 << failures)))
            }
        }
    }

    /// Holt das nächste Stück und meldet, ob die Datei damit vollständig ist.
    private func next(_ url: URL, _ progress: @escaping @MainActor (Double) -> Void) async throws -> Bool {
        let had = size
        var headers = MediaFetcher.headers(frame: video.frame, media: url)
        headers["Accept-Encoding"] = "identity"
        headers["Range"] = "bytes=\(had)-\(had + Self.piece - 1)"
        if had > 0 { headers["If-Range"] = tag }
        let request = await MediaFetcher.request(url, headers: headers, agent: agent)
        let watcher = DownloadProgress { part, response in
            if response.statusCode == 200 { progress(part) }
            else if let total = Self.total(response) { progress((Double(had) + part * Double(min(Self.piece, total - had))) / Double(total)) }
        }
        guard let (loaded, answer) = try? await MediaFetcher.transfers.download(for: request, delegate: watcher), let response = answer as? HTTPURLResponse else {
            try Task.checkCancellation()
            throw SaveFailure.network
        }
        defer { try? FileManager.default.removeItem(at: loaded) }
        switch response.statusCode {
        case 206:
            let count = try append(loaded)
            tag = [response.value(forHTTPHeaderField: "ETag"), response.value(forHTTPHeaderField: "Last-Modified")].compactMap { $0 }.first { !$0.hasPrefix("W/") }
            if let total = Self.total(response) {
                if size < total, count == 0 { throw SaveFailure.network }
                return size >= total
            }
            return count < Self.piece
        case 200:
            // Dieser Server kennt keine Teilabrufe und schickt immer die ganze Datei.
            do {
                try? FileManager.default.removeItem(at: file)
                try FileManager.default.moveItem(at: loaded, to: file)
            } catch { throw SaveFailure.disk }
            return true
        case 416 where had > 0: return true
        case 408, 429, 500...: throw SaveFailure.network
        default: throw SaveFailure.expired
        }
    }

    private func append(_ piece: URL) throws -> Int {
        do {
            let data = try Data(contentsOf: piece, options: .mappedIfSafe)
            if size == 0 { try data.write(to: file) } else {
                let handle = try FileHandle(forWritingTo: file)
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(size))
                try handle.write(contentsOf: data)
            }
            size += data.count
            return data.count
        } catch { throw SaveFailure.disk }
    }

    private static func total(_ response: HTTPURLResponse) -> Int? {
        response.value(forHTTPHeaderField: "Content-Range")?.split(separator: "/").last.flatMap { Int($0) }
    }
}

/// Meldet, wie weit eine Übertragung ist, sobald der Server geantwortet hat.
final class DownloadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @MainActor (Double, HTTPURLResponse) -> Void
    private var watcher: AnyCancellable?
    init(report: @escaping @MainActor (Double, HTTPURLResponse) -> Void) { self.report = report }
    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        let report = report
        watcher = task.progress.publisher(for: \.fractionCompleted).receive(on: DispatchQueue.main).sink { [weak task] part in
            MainActor.assumeIsolated { if let response = task?.response as? HTTPURLResponse { report(part, response) } }
        }
    }
}
