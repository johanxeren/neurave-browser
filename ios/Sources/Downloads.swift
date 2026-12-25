import Combine
import Foundation
import WebKit

@MainActor @Observable
final class Downloads: NSObject {
    @MainActor @Observable
    final class Item: Identifiable {
        enum State { case running, done, failed }
        let id = UUID()
        var name = "Download"
        var file: URL?
        var progress = 0.0
        var state = State.running
        @ObservationIgnored fileprivate var download: WKDownload?
        @ObservationIgnored fileprivate var watcher: AnyCancellable?
    }

    private(set) var items: [Item] = []
    @ObservationIgnored var onStart: (String) -> Void = { _ in }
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
        if item.state == .running { item.download?.cancel { _ in } }
        items.removeAll { $0.id == item.id }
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
        let name = suggestedFilename.replacingOccurrences(of: "/", with: "-")
        let base = (name as NSString).deletingPathExtension, ending = (name as NSString).pathExtension
        var file = Self.folder.appending(path: name), n = 1
        while FileManager.default.fileExists(atPath: file.path) {
            file = Self.folder.appending(path: "\(base) (\(n))" + (ending.isEmpty ? "" : "." + ending))
            n += 1
        }
        if let item = items.first(where: { $0.download === download }) { item.name = file.lastPathComponent; item.file = file }
        onStart(file.lastPathComponent)
        return file
    }
    func downloadDidFinish(_ download: WKDownload) { finish(download, .done) }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { finish(download, .failed) }
}
