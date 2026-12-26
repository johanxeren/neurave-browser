import Foundation
import JavaScriptCore

/// Führt shared/media.js aus, denselben Code wie die Windows-Version.
@MainActor
final class MediaCore {
    static let shared = MediaCore()
    private let context = JSContext()!
    private let encode: JSValue

    private init() {
        // JavaScriptCore kennt außerhalb von WebKit kein URL-Objekt.
        let resolve: @convention(block) (String, String) -> String = { text, base in
            URL(string: text, relativeTo: URL(string: base))?.absoluteURL.absoluteString ?? ""
        }
        context.setObject(resolve, forKeyedSubscript: "__resolve" as NSString)
        context.evaluateScript("globalThis.URL = class { constructor(url, base) { this.href = __resolve(String(url), String(base ?? '')); if (!this.href) throw new TypeError('URL'); } };")
        context.evaluateScript(MediaCore.resource("media.js"))
        encode = context.evaluateScript("(collector => JSON.stringify(collector.list()))")
    }

    static func resource(_ name: String) -> String {
        guard let text = try? String(contentsOf: Bundle.main.bundleURL.appending(path: name), encoding: .utf8) else { fatalError("\(name) fehlt im Programm.") }
        return text
    }

    func collector() -> Collector { Collector(value: context.evaluateScript("new NeuraveMedia.Collector()"), encode: encode) }

    @MainActor
    struct Collector {
        fileprivate let value: JSValue
        fileprivate let encode: JSValue

        func add(_ report: [String: Any]) -> Bool { value.invokeMethod("add", withArguments: [report])?.toBool() ?? false }
        func needsManifest(_ url: String) -> Bool { value.invokeMethod("needsManifest", withArguments: [url])?.toBool() ?? false }
        func list() -> [Video] {
            guard let json = encode.call(withArguments: [value])?.toString() else { return [] }
            return (try? JSONDecoder().decode([Video].self, from: Data(json.utf8))) ?? []
        }
    }
}
