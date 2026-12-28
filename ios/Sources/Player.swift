import AVKit
import Combine
import UIKit

/// Spielt erkannte Videos im Player von iOS, mit Bild im Bild, AirPlay und Steuerung auf dem Sperrbildschirm.
@MainActor
final class Player: NSObject {
    static let shared = Player()
    private(set) var controller: AVPlayerViewController?
    private var watcher: AnyCancellable?
    private var inPictureInPicture = false

    func play(_ video: Video, height: Int?, in tab: BrowserTab, onFailure: @escaping () -> Void) async {
        guard let url = URL(string: video.url), video.isPlayable else { return }
        await tab.webView?.pauseAllMediaPlayback()
        let headers = MediaFetcher.headers(frame: video.frame, media: url)

        // Viele Anbieter liefern nur aus, wenn die Anfrage aussieht wie die der Seite.
        var options: [String: Any] = [
            "AVURLAssetHTTPHeaderFieldsKey": headers,
            AVURLAssetHTTPCookiesKey: await tab.fetcher.cookies()
        ]
        let agent = await tab.agent()
        if !agent.isEmpty { options[AVURLAssetHTTPUserAgentKey] = agent }
        // Manche Manifeste tarnen sich als Text oder Bild.
        if video.type == "hls", video.fileExtension != "m3u8" { options[AVURLAssetOverrideMIMETypeKey] = "application/vnd.apple.mpegurl" }

        let item = AVPlayerItem(asset: AVURLAsset(url: url, options: options))
        if let height { item.preferredMaximumResolution = CGSize(width: CGFloat(height) * 4, height: CGFloat(height)) }
        show(item, title: tab.name, onFailure: onFailure)
    }

    /// Eine gespeicherte Datei.
    func open(_ file: URL, onFailure: @escaping () -> Void) {
        show(AVPlayerItem(asset: AVURLAsset(url: file)), title: file.deletingPathExtension().lastPathComponent, onFailure: onFailure)
    }

    private func show(_ item: AVPlayerItem, title name: String, onFailure: @escaping () -> Void) {
        let title = AVMutableMetadataItem()
        title.identifier = .commonIdentifierTitle
        title.value = name as NSString
        title.extendedLanguageTag = "und"
        item.externalMetadata = [title]

        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        try? AVAudioSession.sharedInstance().setActive(true)

        stop()
        let controller = AVPlayerViewController()
        controller.player = AVPlayer(playerItem: item)
        controller.delegate = self
        controller.canStartPictureInPictureAutomaticallyFromInline = true
        self.controller = controller
        watcher = item.publisher(for: \.status).receive(on: DispatchQueue.main).sink { [weak self] status in
            guard status == .failed else { return }
            print("Player:", item.error ?? "unbekannt")
            self?.controller?.dismiss(animated: true)
            self?.stop()
            onFailure()
        }
        Dialog.top?.present(controller, animated: true) { controller.player?.play() }
    }

    func stop() {
        watcher = nil
        controller?.player?.pause()
        controller?.player = nil
        controller = nil
        inPictureInPicture = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

extension Player: @preconcurrency AVPlayerViewControllerDelegate {
    func playerViewController(_ controller: AVPlayerViewController, willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator) {
        coordinator.animate(alongsideTransition: nil) { context in
            if !context.isCancelled, !self.inPictureInPicture { self.stop() }
        }
    }
    func playerViewControllerWillStartPictureInPicture(_ controller: AVPlayerViewController) { inPictureInPicture = true }
    func playerViewController(_ controller: AVPlayerViewController, failedToStartPictureInPictureWithError error: Error) { inPictureInPicture = false }
    func playerViewControllerDidStopPictureInPicture(_ controller: AVPlayerViewController) {
        inPictureInPicture = false
        if controller.presentingViewController == nil { stop() }
    }
    func playerViewController(_ controller: AVPlayerViewController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler done: @escaping (Bool) -> Void) {
        guard let top = Dialog.top else { return done(false) }
        top.present(controller, animated: true) { done(true) }
    }
}
