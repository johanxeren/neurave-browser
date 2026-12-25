import Combine
import UIKit
import WebKit

@MainActor @Observable
final class Downloads: NSObject {
    @MainActor @Observable
    final class Item: Identifiable {
        enum State { case running, done, failed }
        let id = UUID()
        var name = "Download"
        var file: URL?
        /// Adresse des Videos, wenn es aus der Videoliste stammt.
        fileprivate(set) var source = ""
        var progress = 0.0
        var state = State.running
        var failure: String?
        @ObservationIgnored fileprivate var download: WKDownload?
        @ObservationIgnored fileprivate var saving: Task<Void, Never>?
        @ObservationIgnored fileprivate var watcher: AnyCancellable?
    }

    private(set) var items: [Item] = []
    @ObservationIgnored var onStart: (String) -> Void = { _ in }
    @ObservationIgnored var onEnd: (String) -> Void = { _ in }
    var isRunning: Bool { items.contains { $0.state == .running } }

    /// Der Ordner erscheint in der Dateien-App unter „Auf meinem iPhone“.
    static let folder = URL.documentsDirectory

    func start(_ download: WKDownload) {
        let item = Item()
        item.download = download
        item.watcher = download.progress.publisher(for: \.fractionCompleted).receive(on: DispatchQueue.main).sink { [weak item] in item?.progress = $0 }
        items.insert(item, at: 0)
        download.delegate = self
    }

    func remove(_ item: Item) {
        if item.state == .running {
            item.download?.cancel { _ in }
            item.saving?.cancel()
        }
        items.removeAll { $0.id == item.id }
    }

    /// Freier Name im Download-Ordner.
    private static func free(_ name: String) -> URL {
        let base = (name as NSString).deletingPathExtension, ending = (name as NSString).pathExtension
        var file = folder.appending(path: name), n = 1
        while FileManager.default.fileExists(atPath: file.path) {
            file = folder.appending(path: "\(base) (\(n))" + (ending.isEmpty ? "" : "." + ending))
            n += 1
        }
        return file
    }

    // MARK: Erkannte Videos

    func running(_ video: Video) -> Item? { items.first { $0.state == .running && $0.source == video.url } }

    func isSaved(_ video: Video) -> Bool { items.first { $0.source == video.url }?.state == .done }

    func save(_ video: Video, title: String, height: Int?, agent: String) {
        guard running(video) == nil else { return }
        let item = Item()
        let clean = title.components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters).union(.newlines)).joined(separator: " ")
            .split(separator: " ").joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        let ending = video.type == "file" && ["webm", "mkv", "mov", "m4v"].contains(video.fileExtension) ? video.fileExtension : "mp4"
        item.name = (clean.isEmpty ? "Video" : String(clean.prefix(100))) + "." + ending
        item.source = video.url
        items.insert(item, at: 0)
        onStart(item.name)
        item.saving = Task { [weak self] in
            // Unfertiges liegt außerhalb des sichtbaren Ordners und verschwindet bei einem Abbruch.
            let part = URL.temporaryDirectory.appending(path: item.id.uuidString + "." + ending)
            defer { try? FileManager.default.removeItem(at: part) }
            UIApplication.shared.isIdleTimerDisabled = true
            do {
                if video.type == "file" { try await Self.fetch(video, to: part, agent: agent) { item.progress = $0 } }
                else {
                    guard FileManager.default.createFile(atPath: part.path, contents: nil), let handle = try? FileHandle(forWritingTo: part) else { throw SaveFailure.disk }
                    defer { try? handle.close() }
                    try await VideoSaver(video: video, height: height, agent: agent, file: handle) { item.progress = $0 }.run()
                }
                try Task.checkCancellation()
                let file = Self.free(item.name)
                do { try FileManager.default.moveItem(at: part, to: file) } catch { throw SaveFailure.disk }
                item.file = file
                item.name = file.lastPathComponent
                item.progress = 1
                item.state = .done
                self?.onEnd("Gespeichert: \(item.name)")
            } catch {
                item.state = .failed
                if !Task.isCancelled {
                    item.failure = (error as? SaveFailure ?? .network).text
                    self?.onEnd(item.failure!)
                }
            }
            if self?.isRunning != true { UIApplication.shared.isIdleTimerDisabled = false }
        }
    }

    private static func fetch(_ video: Video, to part: URL, agent: String, progress: @escaping @MainActor (Double) -> Void) async throws {
        guard let url = URL(string: video.url) else { throw SaveFailure.format }
        let request = await MediaFetcher.request(url, headers: MediaFetcher.headers(frame: video.frame, media: url), agent: agent)
        let (file, response) = try await MediaFetcher.session.download(for: request, delegate: DownloadProgress(report: progress))
        guard let status = (response as? HTTPURLResponse)?.statusCode, 200..<300 ~= status else { throw SaveFailure.expired }
        do { try FileManager.default.moveItem(at: file, to: part) } catch { throw SaveFailure.disk }
    }

    private func finish(_ download: WKDownload, _ state: Item.State) {
        guard let item = items.first(where: { $0.download === download }) else { return }
        item.state = state
        item.download = nil
        item.watcher = nil
    }
}

extension Downloads: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let file = Self.free(suggestedFilename.replacingOccurrences(of: "/", with: "-"))
        if let item = items.first(where: { $0.download === download }) { item.name = file.lastPathComponent; item.file = file }
        onStart(file.lastPathComponent)
        return file
    }
    func downloadDidFinish(_ download: WKDownload) { finish(download, .done) }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { finish(download, .failed) }
}
