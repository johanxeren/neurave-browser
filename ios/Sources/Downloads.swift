import Combine
import Observation
import UIKit
import WebKit

@MainActor @Observable
final class Downloads: NSObject {
    @MainActor @Observable
    final class Item: Identifiable {
        enum State { case running, paused, done, failed }
        let id = UUID()
        fileprivate(set) var name = "Download"
        fileprivate(set) var file: URL?
        /// Adresse des Videos, wenn es aus der Videoliste stammt.
        fileprivate(set) var source = ""
        fileprivate(set) var height: Int?
        fileprivate(set) var progress = 0.0
        fileprivate(set) var state = State.running
        fileprivate(set) var failure: String?
        fileprivate var resumeData: Data?
        @ObservationIgnored fileprivate var download: WKDownload?
        @ObservationIgnored fileprivate var watcher: AnyCancellable?
        @ObservationIgnored fileprivate var attempts = 0
        /// Lädt ein Video und macht dort weiter, wo der letzte Versuch aufgehört hat.
        @ObservationIgnored fileprivate var job: (() async throws -> Void)?
        @ObservationIgnored fileprivate var running: Task<Void, Never>?
        /// Unfertiges liegt außerhalb des sichtbaren Ordners.
        fileprivate var folder: URL { Downloads.unfinished.appending(path: id.uuidString) }
        fileprivate var part: URL { folder.appending(path: "video") }

        var canResume: Bool { state == .paused || state == .failed && (job != nil || resumeData != nil) }
    }

    private(set) var items: [Item] = []
    @ObservationIgnored var onStart: (String) -> Void = { _ in }
    @ObservationIgnored var onEnd: (String) -> Void = { _ in }
    var isRunning: Bool { items.contains { $0.state == .running } }

    /// Der Ordner erscheint in der Dateien-App unter „Auf meinem iPhone“.
    static let folder = URL.documentsDirectory
    fileprivate static let unfinished = URL.cachesDirectory.appending(path: "Downloads")

    /// Setzt unterbrochene Downloads fort. Der Tab, aus dem sie stammen, kann schon geschlossen sein.
    @ObservationIgnored private lazy var carrier = WKWebView(frame: .zero, configuration: BrowserTab.configuration())
    @ObservationIgnored private var background = UIBackgroundTaskIdentifier.invalid

    override init() {
        super.init()
        // Reste eines früheren Programmstarts lassen sich nicht mehr fortsetzen.
        try? FileManager.default.removeItem(at: Self.unfinished)
    }

    func pause(_ item: Item) {
        guard item.state == .running else { return }
        item.state = .paused
        item.running?.cancel()
        if let download = item.download {
            detach(item)
            Task {
                item.resumeData = await download.cancel()
                if item.resumeData == nil { fail(item, "Diese Datei lässt sich nicht fortsetzen.") }
            }
        }
        stayAwake()
    }

    func resume(_ item: Item) {
        guard item.canResume else { return }
        item.attempts = 0
        if item.job != nil { run(item) } else if item.resumeData != nil { reconnect(item) }
    }

    func remove(_ item: Item) {
        items.removeAll { $0.id == item.id }
        item.running?.cancel()
        item.download?.cancel { _ in }
        detach(item)
        stayAwake()
        Task {
            // Erst wenn der letzte Schreibzugriff vorbei ist, lässt sich der Ordner sicher löschen.
            await item.running?.value
            clean(item)
        }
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

    private func fail(_ item: Item, _ text: String) {
        item.state = .failed
        item.failure = text
        onEnd(text)
        stayAwake()
    }

    private func clean(_ item: Item) {
        item.job = nil
        item.resumeData = nil
        try? FileManager.default.removeItem(at: item.folder)
    }

    // MARK: Hintergrund

    /// Solange etwas lädt, schaltet sich das Display nicht von selbst ab.
    private func stayAwake() {
        UIApplication.shared.isIdleTimerDisabled = isRunning
        if !isRunning { endBackground() }
    }

    /// Nach dem Verlassen der App lädt es noch so lange weiter, wie iOS es zulässt. Danach geht es beim nächsten Öffnen weiter.
    func enterBackground() {
        guard isRunning, background == .invalid else { return }
        background = UIApplication.shared.beginBackgroundTask { [weak self] in self?.endBackground() }
    }

    func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    // MARK: Erkannte Videos

    func running(_ video: Video) -> Item? { items.first { $0.state == .running && $0.source == video.url } }

    func isSaved(_ video: Video) -> Bool { items.first { $0.source == video.url }?.state == .done }

    func save(_ video: Video, title: String, height: Int?, agent: String) {
        guard running(video) == nil else { return }
        if let old = items.first(where: { $0.source == video.url && $0.height == height && $0.canResume }) { return resume(old) }
        let item = Item()
        let clean = title.components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters).union(.newlines)).joined(separator: " ")
            .split(separator: " ").joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        let ending = video.type == "file" && ["webm", "mkv", "mov", "m4v"].contains(video.fileExtension) ? video.fileExtension : "mp4"
        item.name = (clean.isEmpty ? "Video" : String(clean.prefix(100))) + "." + ending
        item.source = video.url
        item.height = height
        let part = item.part
        if video.type == "file" {
            let saver = FileSaver(video: video, agent: agent, file: part)
            item.job = { [weak item] in try await saver.run { item?.progress = $0 } }
        } else {
            let store = PartStore(folder: item.folder)
            item.job = { [weak item] in
                guard FileManager.default.createFile(atPath: part.path, contents: nil), let handle = try? FileHandle(forWritingTo: part) else { throw SaveFailure.disk }
                defer { try? handle.close() }
                try await VideoSaver(video: video, height: height, agent: agent, file: handle, store: store) { item?.progress = $0 }.run()
            }
        }
        items.insert(item, at: 0)
        onStart(item.name)
        run(item)
    }

    private func run(_ item: Item) {
        guard let job = item.job else { return }
        item.state = .running
        item.failure = nil
        let previous = item.running
        item.running = Task { [weak self] in
            // Der angehaltene Versuch muss die Teildatei erst loslassen.
            await previous?.value
            do {
                try Task.checkCancellation()
                do { try FileManager.default.createDirectory(at: item.folder, withIntermediateDirectories: true) } catch { throw SaveFailure.disk }
                try await job()
                try Task.checkCancellation()
                self?.finish(item)
            } catch {
                // Angehalten oder entfernt ist kein Fehler.
                if !Task.isCancelled { self?.fail(item, (error as? SaveFailure ?? .network).text) }
            }
        }
        stayAwake()
    }

    private func finish(_ item: Item) {
        let file = Self.free(item.name)
        do { try FileManager.default.moveItem(at: item.part, to: file) } catch { return fail(item, SaveFailure.disk.text) }
        item.file = file
        item.name = file.lastPathComponent
        item.progress = 1
        item.state = .done
        clean(item)
        onEnd("Gespeichert: \(item.name)")
        stayAwake()
    }

    // MARK: Dateien von Seiten

    func start(_ download: WKDownload) {
        let item = Item()
        items.insert(item, at: 0)
        attach(download, to: item)
    }

    private func attach(_ download: WKDownload, to item: Item) {
        item.state = .running
        item.failure = nil
        item.download = download
        item.watcher = download.progress.publisher(for: \.fractionCompleted).receive(on: DispatchQueue.main).sink { [weak item] in item?.progress = $0 }
        download.delegate = self
        stayAwake()
    }

    private func detach(_ item: Item) {
        item.download = nil
        item.watcher = nil
    }

    private func reconnect(_ item: Item) {
        guard let data = item.resumeData else { return }
        item.state = .running
        item.failure = nil
        item.running = Task {
            if item.attempts > 0 { try? await Task.sleep(for: .seconds(1 << item.attempts)) }
            guard !Task.isCancelled else { return }
            let download = await carrier.resumeDownload(fromResumeData: data)
            if Task.isCancelled { _ = await download.cancel() } else { attach(download, to: item) }
        }
        stayAwake()
    }
}

extension Downloads: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let item = items.first { $0.download === download }
        // Ein fortgesetzter Download schreibt in seine alte Datei weiter.
        if let file = item?.file { return file }
        let file = Self.free(suggestedFilename.replacingOccurrences(of: "/", with: "-"))
        item?.name = file.lastPathComponent
        item?.file = file
        onStart(file.lastPathComponent)
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let item = items.first(where: { $0.download === download }) else { return }
        detach(item)
        item.progress = 1
        item.state = .done
        stayAwake()
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let item = items.first(where: { $0.download === download }) else { return }
        detach(item)
        item.resumeData = resumeData
        item.attempts += 1
        if resumeData != nil, item.attempts < 6 { reconnect(item) } else { fail(item, SaveFailure.network.text) }
    }
}
