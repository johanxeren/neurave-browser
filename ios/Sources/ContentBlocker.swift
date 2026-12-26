import Foundation
import Observation
import WebKit

/// Lädt die mitgelieferten Filter in WebKit. Das Übersetzen dauert nur beim ersten Start einer neuen Version.
@MainActor @Observable
final class ContentBlocker {
    enum Status { case loading, ready, failed }
    static let shared = ContentBlocker()

    private(set) var status = Status.loading
    @ObservationIgnored private(set) var lists: [WKContentRuleList] = []
    @ObservationIgnored private lazy var adHosts: Set<Substring> = Set(MediaCore.resource("blocklist/hosts.txt").split(separator: "\n"))
    @ObservationIgnored private var task: Task<Void, Never>?

    /// Gilt für reine Werbedomains samt Unterdomains.
    func isAd(_ url: URL) -> Bool {
        var parts = Sites.host(url).split(separator: ".")
        while parts.count > 1 {
            if adHosts.contains(Substring(parts.joined(separator: "."))) { return true }
            parts.removeFirst()
        }
        return false
    }

    func load() async {
        if task == nil { task = Task { await compile() } }
        await task?.value
    }

    /// Wartet kurz, damit schon die erste Seite geschützt ist. Nur beim allerersten Start dauert das Übersetzen länger.
    func prepare(atMost seconds: Double) async {
        let end = Date.now.addingTimeInterval(seconds)
        while status == .loading, Date.now < end { try? await Task.sleep(for: .milliseconds(30)) }
    }

    private func compile() async {
        guard let store = WKContentRuleListStore.default() else { status = .failed; return }
        var keep: Set<String> = []
        for name in ["werbung", "tracking"] {
            let file = Bundle.main.bundleURL.appending(path: "blocklist/\(name).json")
            guard let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize else { continue }
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
            let id = "\(name)-\(version)-\(size)"
            keep.insert(id)
            var list = await lookUp(id, in: store)
            if list == nil, let json = await Task.detached(operation: { try? String(contentsOf: file, encoding: .utf8) }).value {
                list = await withCheckedContinuation { done in
                    store.compileContentRuleList(forIdentifier: id, encodedContentRuleList: json) { list, error in
                        if let error { print("Filter \(name):", error) }
                        done.resume(returning: list)
                    }
                }
            }
            if let list { lists.append(list) }
        }
        status = lists.count == 2 ? .ready : .failed
        let known: [String] = await withCheckedContinuation { done in store.getAvailableContentRuleListIdentifiers { done.resume(returning: $0 ?? []) } }
        for old in known where !keep.contains(old) { store.removeContentRuleList(forIdentifier: old) { _ in } }
    }

    private func lookUp(_ id: String, in store: WKContentRuleListStore) async -> WKContentRuleList? {
        await withCheckedContinuation { done in store.lookUpContentRuleList(forIdentifier: id) { list, _ in done.resume(returning: list) } }
    }
}
