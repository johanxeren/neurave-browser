import Foundation
import Network

/// Kleiner Webserver nur für die Tests. Hört ausschließlich auf diesem Gerät.
final class Server: @unchecked Sendable {
    struct Answer { var status = 200; var type = "text/html; charset=utf-8"; var headers: [String: String] = [:]; var body = Data() }
    private let listener: NWListener
    private let queue = DispatchQueue(label: "testserver")
    var port: UInt16 { listener.port!.rawValue }

    init() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: queue)
            receive(connection, Data())
        }
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            var waiting = true
            listener.stateUpdateHandler = { state in
                if waiting, case .ready = state { waiting = false; done.resume() }
            }
            listener.start(queue: queue)
        }
    }

    private func receive(_ connection: NWConnection, _ buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
            guard let self, let data, error == nil else { return connection.cancel() }
            let all = buffer + data
            guard let end = all.range(of: Data("\r\n\r\n".utf8)) else { return complete ? connection.cancel() : receive(connection, all) }
            let lines = String(decoding: all[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
            let words = lines[0].split(separator: " ")
            var headers: [String: String] = [:]
            for line in lines.dropFirst() { if let colon = line.firstIndex(of: ":") { headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces) } }
            var answer = self.answer(path: String(words[1]), headers: headers)
            if let range = headers["range"]?.replacingOccurrences(of: "bytes=", with: "").split(separator: "-", omittingEmptySubsequences: false), answer.status == 200, let from = Int(range[0]), from < answer.body.count {
                let total = answer.body.count, to = min(Int(range.last ?? "") ?? total - 1, total - 1)
                answer.status = 206
                answer.headers["Content-Range"] = "bytes \(from)-\(to)/\(total)"
                answer.body = answer.body.subdata(in: from..<to + 1)
            }
            var head = "HTTP/1.1 \(answer.status) X\r\nContent-Type: \(answer.type)\r\nContent-Length: \(answer.body.count)\r\nAccept-Ranges: bytes\r\nConnection: close\r\n"
            for (name, value) in answer.headers { head += "\(name): \(value)\r\n" }
            connection.send(content: Data((head + "\r\n").utf8) + (words[0] == "HEAD" ? Data() : answer.body), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in connection.cancel() })
        }
    }

    private func answer(path: String, headers: [String: String]) -> Answer {
        func page(_ title: String, _ body: String) -> Answer {
            Answer(body: Data("<!doctype html><html lang=de><meta name=viewport content='width=device-width'><title>\(title)</title><style>body{font:17px -apple-system;margin:24px;line-height:1.5}video{width:100%;border-radius:12px}iframe{border:0;width:100%;height:230px}</style>\(body)</html>".utf8))
        }
        let name = String(path.dropFirst().prefix { $0 != "?" })
        switch name {
        case "":
            return page("Mein Testfilm", """
            <h1>Mein Testfilm</h1><div class="ad-slot">Werbung</div>
            <iframe src="http://127.0.0.1:\(port)/rahmen"></iframe>
            <p>Diese Seite prüft die Videoerkennung.</p><a id="nur" href="/nur-adresse.m3u8">Stream</a>
            <script>window.werbung = 'blockiert'; fetch('/getarnt.txt').then(r => r.text())</script>
            <script src="/x-ad-manager/a.js"></script>
            """)
        case "rahmen": return page("Rahmen", "<style>body{margin:0}</style><video src='/film.mp4' muted playsinline preload=metadata></video><script>fetch('/master.m3u8').then(r => r.text())</script>")
        case "leer": return page("Leer", "<p>Leer</p>")
        case "x-ad-manager/a.js": return Answer(type: "text/javascript", body: Data("window.werbung = 'geladen'".utf8))
        case "datei": return Answer(type: "application/octet-stream", headers: ["Content-Disposition": "attachment; filename=\"test datei.bin\""], body: Data(repeating: 7, count: 5000))
        case "getarnt.txt": return Answer(type: "text/plain", body: fixture("360.m3u8"))
        default:
            let file = name == "nur-adresse.m3u8" ? "master.m3u8" : name
            let body = fixture(file)
            // Wie viele Videoanbieter: ohne passende Herkunftsseite gibt es nichts.
            guard !body.isEmpty, headers["referer"]?.contains(":\(port)") == true else { return Answer(status: body.isEmpty ? 404 : 403) }
            let type = file.hasSuffix("m3u8") ? "application/vnd.apple.mpegurl" : file.hasSuffix("ts") ? "video/mp2t" : "video/mp4"
            return Answer(type: type, headers: ["Access-Control-Allow-Origin": "*"], body: body)
        }
    }

    private func fixture(_ name: String) -> Data {
        (try? Data(contentsOf: Bundle(for: Server.self).bundleURL.appending(path: "Fixtures/\(name)"))) ?? Data()
    }
}
