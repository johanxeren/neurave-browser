import Network
import Observation
import UIKit
import WebKit

@MainActor @Observable
final class Downloads: NSObject {
    /// Was gespeichert werden soll. Damit geht ein Download auch nach einem Neustart weiter.
    struct Order: Codable, Equatable {
        var video: Video
        var height = 0
        /// mp4, mkv, m4a, mp3 oder wav. Leer: die Datei so, wie sie beim Anbieter liegt.
        var format = ""
        /// Name der Tonspur, leer für die Standardspur.
        var audio = ""
        var title = ""
        var agent = ""

        /// Wird aus Einzelteilen zusammengesetzt.
        var packs: Bool { video.type != "file" }
        /// Erst ganz laden, dann umwandeln.
        var converts: Bool { video.type == "file" && !format.isEmpty }
    }

    @MainActor @Observable
    final class Item: Identifiable {
        enum State: String, Codable { case queued, running, waiting, paused, done, failed }
        nonisolated let id: UUID
        fileprivate(set) var name = "Download"
        fileprivate(set) var file: URL?
        fileprivate(set) var state = State.queued
        fileprivate(set) var failure: SaveFailure?
        /// Bei Videos aus der Videoliste. Sonst kommt die Datei von einer Seite.
        fileprivate(set) var order: Order?
        fileprivate(set) var received = 0
        fileprivate(set) var total: Int?
        /// Fertiger Anteil beim Zusammensetzen und Umwandeln.
        fileprivate(set) var part = 0.0
        /// Bytes je Sekunde und Anteil je Sekunde, geglättet.
        fileprivate(set) var speed = 0.0
        fileprivate var pace = 0.0
        /// Die Datei ist da, nur das Umwandeln fehlt noch.
        fileprivate(set) var isConverting = false
        fileprivate var resumeData: Data?
        fileprivate var link: URL?
        @ObservationIgnored fileprivate var fetcher = MediaFetcher.shared
        @ObservationIgnored fileprivate var download: WKDownload?
        @ObservationIgnored fileprivate var running: Task<Void, Never>?
        @ObservationIgnored fileprivate var attempts = 0
        @ObservationIgnored fileprivate var traffic = 0
        @ObservationIgnored fileprivate var last = (bytes: 0, share: 0.0)

        fileprivate init(id: UUID = UUID()) { self.id = id }

        fileprivate var isPrivate: Bool { fetcher.isPrivate }
        /// Unfertiges liegt außerhalb des sichtbaren Ordners.
        fileprivate var folder: URL { Downloads.unfinished.appending(path: id.uuidString) }
        fileprivate var result: URL { folder.appending(path: "ergebnis") }
        fileprivate var original: URL { folder.appending(path: "quelle") }

        var isBusy: Bool { [.queued, .running, .waiting].contains(state) }
        var hasTotal: Bool { !isConverting && order?.packs != true && (total ?? 0) > 0 }
        /// Fertiger Anteil zwischen 0 und 1.
        var progress: Double { state == .done ? 1 : hasTotal ? min(1, Double(received) / Double(total!)) : part }
        var canResume: Bool {
            switch state {
            case .paused, .waiting: true
            case .failed: ![.encrypted, .live, .noaudio].contains(failure) && (order != nil || resumeData != nil || link != nil)
            default: false
            }
        }
        /// Sekunden, die es bei diesem Tempo noch dauert.
        var left: Double? { state == .running && pace > 1e-6 ? (1 - progress) / pace : nil }
        /// iOS spielt diese Formate selbst ab.
        var isPlayable: Bool { state == .done && ["mp4", "m4v", "mov", "m4a", "mp3", "wav"].contains(file?.pathExtension.lowercased() ?? "") }

        fileprivate func measure(_ seconds: Double) {
            func smooth(_ old: Double, _ new: Double) -> Double { old == 0 ? new : old + (new - old) * 0.12 }
            let bytes = order?.packs == true ? traffic : received
            speed = smooth(speed, Double(max(0, bytes - last.bytes)) / seconds)
            pace = smooth(pace, max(0, progress - last.share) / seconds)
            last = (bytes, progress)
        }
    }

    private struct Saved: Codable {
        var id: UUID
        var name: String
        var file: String?
        var state: Item.State
        var failure: SaveFailure?
        var order: Order?
        var link: URL?
        var resumeData: Data?
        var received: Int
        var total: Int?
        var part: Double
    }

    private(set) var items: [Item] = []
    private(set) var isOnline = true
    @ObservationIgnored var onStart: (String) -> Void = { _ in }
    @ObservationIgnored var onEnd: (String) -> Void = { _ in }
    var isRunning: Bool { items.contains { $0.state == .running } }
    /// Mittlerer Fortschritt von allem, was läuft oder wartet. Leer, wenn nichts läuft.
    var overall: Double? {
        let busy = items.filter(\.isBusy)
        return busy.isEmpty ? nil : busy.reduce(0) { $0 + $1.progress } / Double(busy.count)
    }

    /// Der Ordner erscheint in der Dateien-App unter „Auf meinem iPhone“.
    static let folder = URL.documentsDirectory
    fileprivate static let unfinished = URL.cachesDirectory.appending(path: "Downloads")
    private static let parallel = 3, patience = 20

    @ObservationIgnored private var background = UIBackgroundTaskIdentifier.invalid
    @ObservationIgnored private var ticking: Task<Void, Never>?
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private let list: URL

    init(folder: URL) {
        list = folder.appending(path: "downloads.json")
        super.init()
        let saved = (try? Data(contentsOf: list)).flatMap { try? JSONDecoder().decode([Saved].self, from: $0) } ?? []
        items = saved.map { entry in
            let item = Item(id: entry.id)
            item.name = entry.name
            item.file = entry.file.map { Self.folder.appending(path: $0) }
            item.state = entry.state
            item.failure = entry.failure
            item.order = entry.order
            item.link = entry.link
            item.resumeData = entry.resumeData
            item.received = entry.received
            item.total = entry.total
            item.part = entry.part
            return item
        }
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor in self?.connectionChanged(online) }
        }
        monitor.start(queue: .main)
    }

    /// Beim Start der App: Was lief, geht weiter. Ordner ohne Eintrag sind Reste.
    func restart() {
        let known = Set(items.map(\.id.uuidString))
        for name in (try? FileManager.default.contentsOfDirectory(atPath: Self.unfinished.path)) ?? [] where !known.contains(name) {
            try? FileManager.default.removeItem(at: Self.unfinished.appending(path: name))
        }
        pump()
    }

    // MARK: Bedienung

    func pause(_ item: Item) {
        guard item.isBusy else { return }
        item.state = .paused
        item.failure = nil
        halt(item)
        pump()
    }

    func resume(_ item: Item) {
        guard item.canResume else { return }
        item.attempts = 0
        item.state = .queued
        pump()
    }

    func remove(_ item: Item) {
        items.removeAll { $0.id == item.id }
        halt(item, keeps: false)
        let last = item.running
        Task {
            // Erst wenn der letzte Schreibzugriff vorbei ist, lässt sich der Ordner sicher löschen.
            await last?.value
            clean(item)
        }
        pump()
    }

    func clear() {
        for item in items where [.done, .failed].contains(item.state) { clean(item) }
        items.removeAll { [.done, .failed].contains($0.state) }
        pump()
    }

    /// Hält an, was gerade läuft. Seitendownloads geben dabei ihre Fortsetzungsdaten heraus.
    private func halt(_ item: Item, keeps: Bool = true) {
        item.running?.cancel()
        guard let download = item.download else { return }
        item.download = nil
        guard keeps else { return download.cancel { _ in } }
        item.running = Task { [weak self] in
            item.resumeData = await download.cancel()
            self?.remember()
        }
    }

    private func clean(_ item: Item) {
        item.resumeData = nil
        try? FileManager.default.removeItem(at: item.folder)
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

    // MARK: Warteschlange

    /// Startet Wartendes, das älteste zuerst, solange Plätze frei sind.
    private func pump() {
        while items.filter({ $0.state == .running && $0.order != nil }).count < Self.parallel, let next = items.last(where: { $0.state == .queued }) { begin(next) }
        UIApplication.shared.isIdleTimerDisabled = isRunning
        if !isRunning { endBackground() }
        if isRunning, ticking == nil {
            ticking = Task { [weak self] in
                var time = ContinuousClock.now
                while (try? await Task.sleep(for: .milliseconds(500))) != nil, let self, isRunning {
                    let now = ContinuousClock.now
                    tick((now - time) / .seconds(1))
                    time = now
                }
                self?.ticking = nil
            }
        }
        remember()
    }

    private func tick(_ seconds: Double) {
        for item in items where item.state == .running {
            if let progress = item.download?.progress {
                item.received = Int(progress.completedUnitCount)
                item.total = progress.totalUnitCount > 0 ? Int(progress.totalUnitCount) : nil
            }
            if seconds > 0.1, seconds < 5 { item.measure(seconds) }
        }
    }

    private func begin(_ item: Item) {
        item.state = .running
        item.failure = nil
        item.speed = 0
        item.pace = 0
        item.last = (item.order?.packs == true ? item.traffic : item.received, item.progress)
        let previous = item.running
        item.running = Task { [weak self] in
            // Der angehaltene Versuch muss die Teildatei erst loslassen.
            await previous?.value
            guard !Task.isCancelled, let self else { return }
            do {
                do { try FileManager.default.createDirectory(at: item.folder, withIntermediateDirectories: true) } catch { throw SaveFailure.disk }
                if let order = item.order {
                    try await work(on: item, order)
                    try Task.checkCancellation()
                    finish(item)
                } else { try await reconnect(item) }
            } catch {
                // Angehalten oder entfernt ist kein Fehler.
                if !Task.isCancelled { fail(item, error as? SaveFailure ?? .network) }
            }
        }
    }

    private func work(on item: Item, _ order: Order) async throws {
        let source = order.converts ? item.original : nil, folder = item.folder
        if !order.packs, !FileManager.default.fileExists(atPath: folder.appending(path: "geladen").path) {
            guard let url = URL(string: order.video.url) else { throw SaveFailure.format }
            try await FileSaver(url: url, frame: order.video.frame, agent: order.agent, file: source ?? item.result, fetcher: item.fetcher) { [weak item] received, total in
                if let item, received > item.received { item.attempts = 0 }
                item?.received = received
                item?.total = total
            }.run()
            if source != nil { FileManager.default.createFile(atPath: folder.appending(path: "geladen").path, contents: nil) }
        }
        guard order.packs || order.converts else { return }
        item.part = 0
        item.isConverting = order.converts
        defer { item.isConverting = false }
        let result = item.result
        guard FileManager.default.createFile(atPath: result.path, contents: nil), let handle = try? FileHandle(forWritingTo: result) else { throw SaveFailure.disk }
        defer { try? handle.close() }
        try await VideoSaver(order: order, fetcher: item.fetcher, file: handle, store: PartStore(folder: folder), source: source) { [weak item] in
            item?.part = $0
        } loaded: { [weak item] in
            item?.traffic += $0
            item?.attempts = 0
        }.run()
    }

    private func finish(_ item: Item) {
        let file = Self.free(item.name)
        do { try FileManager.default.moveItem(at: item.result, to: file) } catch { return fail(item, .disk) }
        item.file = file
        item.name = file.lastPathComponent
        item.received = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int) ?? item.received
        item.total = item.received
        item.state = .done
        clean(item)
        onEnd("Gespeichert: \(item.name)")
        pump()
    }

    private func fail(_ item: Item, _ failure: SaveFailure) {
        item.failure = failure
        switch failure {
        case .network where item.attempts < Self.patience:
            // Ohne Verbindung in wachsenden Abständen neu versuchen.
            item.attempts += 1
            item.state = .waiting
            let pause = min(60, 5 << min(item.attempts - 1, 5))
            item.running = Task { [weak self] in
                guard (try? await Task.sleep(for: .seconds(pause))) != nil else { return }
                self?.retry(item)
            }
        case .network where item.order != nil || item.resumeData != nil, .disk:
            // Das Geladene bleibt, bis es wieder geht.
            item.state = .paused
            onEnd(failure.text)
        default:
            item.state = .failed
            clean(item)
            onEnd(failure.text)
        }
        pump()
    }

    private func retry(_ item: Item) {
        guard item.state == .waiting else { return }
        item.running?.cancel()
        item.state = .queued
        pump()
    }

    private func connectionChanged(_ online: Bool) {
        let back = online && !isOnline
        isOnline = online
        if back { items.filter { $0.state == .waiting }.forEach(retry) }
    }

    /// Downloads aus privaten Tabs werden nie gemerkt.
    private func remember() {
        let saved = items.filter { !$0.isPrivate }.prefix(200).map {
            Saved(id: $0.id, name: $0.name, file: $0.file?.lastPathComponent, state: [.running, .waiting].contains($0.state) ? .queued : $0.state, failure: $0.failure, order: $0.order, link: $0.link,
                  resumeData: $0.resumeData, received: $0.received, total: $0.total, part: $0.part)
        }
        if let data = try? JSONEncoder().encode(saved) { try? data.write(to: list, options: .atomic) }
    }

    // MARK: Hintergrund

    /// Nach dem Verlassen der App lädt es noch so lange weiter, wie iOS es zulässt. Danach geht es beim nächsten Öffnen weiter.
    func enterBackground() {
        remember()
        guard isRunning, background == .invalid else { return }
        background = UIApplication.shared.beginBackgroundTask { [weak self] in self?.endBackground() }
    }

    func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    // MARK: Erkannte Videos

    /// Der Eintrag zu diesem Video, das neueste zuerst.
    func busy(_ video: Video) -> Item? { items.first { $0.isBusy && $0.order?.video.url == video.url } }
    func isSaved(_ video: Video) -> Bool { items.first { $0.order?.video.url == video.url }?.state == .done }

    func save(_ order: Order, with fetcher: MediaFetcher) {
        var order = order
        // Eine Datei im eigenen Format wird nur geladen, nicht umgewandelt.
        if order.packs { if order.format.isEmpty { order.format = "mp4" } } else if order.format == order.video.ownFormat { order.format = "" }
        func isSame(_ other: Order?) -> Bool { other.map { $0.video.url == order.video.url && $0.height == order.height && $0.format == order.format && $0.audio == order.audio } ?? false }
        if let old = items.first(where: { isSame($0.order) && ($0.isBusy || $0.canResume) }) { return old.isBusy ? () : resume(old) }
        let item = Item()
        let clean = order.title.components(separatedBy: CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters).union(.newlines)).joined(separator: " ")
            .split(separator: " ").joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        item.name = (clean.isEmpty ? "Video" : String(clean.prefix(100))) + "." + (order.format.isEmpty ? order.video.ownFormat : order.format)
        item.order = order
        item.fetcher = fetcher
        items.insert(item, at: 0)
        pump()
        onStart((item.state == .queued ? "In der Warteschlange: " : Video.sounds.contains(order.format) ? "Ton wird gespeichert: " : "Video wird gespeichert: ") + item.name)
    }

    // MARK: Dateien von Seiten

    func start(_ download: WKDownload, from fetcher: MediaFetcher) {
        let item = Item()
        item.fetcher = fetcher
        item.link = download.originalRequest?.url
        items.insert(item, at: 0)
        attach(download, to: item)
        pump()
    }

    private func attach(_ download: WKDownload, to item: Item) {
        item.state = .running
        item.download = download
        download.delegate = self
    }

    /// Setzt einen Seitendownload fort oder beginnt ihn von vorn.
    private func reconnect(_ item: Item) async throws {
        let download: WKDownload
        if let data = item.resumeData { download = await item.fetcher.carrier.resumeDownload(fromResumeData: data) }
        else if let link = item.link, Sites.isWeb(link) {
            try? FileManager.default.removeItem(at: item.result)
            download = await item.fetcher.carrier.startDownload(using: URLRequest(url: link))
        } else { throw SaveFailure.expired }
        if Task.isCancelled { _ = await download.cancel() } else { attach(download, to: item) }
    }
}

extension Downloads: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        guard let item = items.first(where: { $0.download === download }) else { return nil }
        let isNew = item.name == "Download"
        item.name = suggestedFilename.replacingOccurrences(of: "/", with: "-")
        if isNew { onStart("Download gestartet: \(item.name)") }
        try? FileManager.default.createDirectory(at: item.folder, withIntermediateDirectories: true)
        // Liegt dort schon etwas, bricht WebKit ab.
        try? FileManager.default.removeItem(at: item.result)
        return item.result
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let item = items.first(where: { $0.download === download }) else { return }
        item.download = nil
        finish(item)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let item = items.first(where: { $0.download === download }) else { return }
        item.download = nil
        item.resumeData = resumeData
        if resumeData == nil { item.attempts = Self.patience }
        fail(item, .network)
    }
}
