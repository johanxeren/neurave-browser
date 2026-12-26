import SwiftUI

struct VideosSheet: View {
    @Environment(Browser.self) private var browser

    var body: some View {
        let videos = browser.active?.videos ?? []
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Videos").font(.title2.weight(.semibold)).padding(.top, Space.xxl).padding(.bottom, Space.s).accessibilityAddTraits(.isHeader)
                if videos.isEmpty {
                    Text("Auf dieser Seite wurde noch kein Video erkannt. Starte das Video auf der Seite, viele Seiten laden es erst dann.")
                        .foregroundStyle(Color.muted).padding(.vertical, Space.s)
                }
                ForEach(Array(videos.enumerated()), id: \.element.id) { index, video in
                    if index > 0 { Rectangle().fill(Color.line).frame(height: 1 / 3) }
                    if let tab = browser.active { VideoRow(video: video, tab: tab, isFirst: index == 0).rise(index) }
                }
                if browser.active?.hasProtectedVideo == true {
                    Text("Ein Video auf dieser Seite ist mit DRM geschützt. Es läuft nur auf der Seite selbst.").font(.footnote).foregroundStyle(Color.muted).padding(.top, Space.l)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Space.edge)
            .padding(.bottom, Space.xl)
            .animation(.smoothMove, value: videos)
        }
        .presentationDetents([.medium, .large])
    }
}

struct VideoRow: View {
    var video: Video
    var tab: BrowserTab
    var isFirst: Bool
    @Environment(Browser.self) private var browser
    @State private var height: Int?
    @State private var copied = false

    /// Das wichtigste Video trägt den Titel der Seite, weitere ihren Dateinamen.
    private var name: String {
        let file = URL(string: video.url)?.lastPathComponent ?? ""
        return isFirst && !tab.title.isEmpty ? tab.title : file.isEmpty || file == "/" ? video.host : file
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(name).font(.body.weight(.semibold)).foregroundStyle(Color.ink).lineLimit(2)
            Text((video.facts + [video.host]).joined(separator: " · ")).font(.footnote.monospacedDigit()).foregroundStyle(Color.muted)
            HStack(spacing: Space.s) {
                if video.isPlayable {
                    PillButton(title: "Abspielen", symbol: "play.fill", primary: isFirst) {
                        Task { await Player.shared.play(video, height: height, in: tab) { browser.notify("Dieses Video lässt sich nur auf der Seite abspielen.") } }
                    }
                }
                if video.isPlayable || video.isSavable, video.heights.count > 1 {
                    Menu {
                        Picker("Qualität", selection: $height) {
                            Text("Automatisch").tag(Int?.none)
                            ForEach(video.heights, id: \.self) { Text(verbatim: "\($0)p").tag(Int?.some($0)) }
                        }
                    } label: { PillLabel(title: height.map { "\($0)p" } ?? "Auto", symbol: "slider.horizontal.3") }
                }
                if video.isSavable {
                    SaveButton(progress: browser.downloads.running(video)?.progress, isSaved: browser.downloads.isSaved(video), hasTitle: !video.isPlayable) {
                        Task { browser.downloads.save(video, title: name, height: height, agent: await tab.agent()) }
                    }
                }
                Button {
                    UIPasteboard.general.string = video.url
                    copied = true
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .contentTransition(.symbolEffect(.replace))
                        .foregroundStyle(copied ? Color.brand : Color.ink)
                        .frame(width: Size.touch, height: Size.touch)
                        .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                }
                .buttonStyle(Press(scale: 0.96))
                .accessibilityLabel(copied ? "Link kopiert" : "Link kopieren")
                .sensoryFeedback(.success, trigger: copied) { $1 }
                .task(id: copied) {
                    guard copied, (try? await Task.sleep(for: .seconds(1.6))) != nil else { return }
                    copied = false
                }
            }
            .padding(.top, Space.s)
            if !video.isPlayable, !video.drm {
                Text(video.type == "dash" ? "iOS spielt dieses Format nur auf der Seite ab. Gespeichert wird es als MP4." : "iOS spielt dieses Format nur auf der Seite ab.").font(.footnote).foregroundStyle(Color.muted).padding(.top, Space.xs)
            }
        }
        .padding(.vertical, Space.l)
    }
}

/// Pfeil nach unten, beim Speichern ein Ring mit dem Fortschritt, danach ein Haken.
struct SaveButton: View {
    var progress: Double?
    var isSaved: Bool
    var hasTitle: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.s) {
                ZStack {
                    if let progress {
                        Circle().stroke(Color.line, lineWidth: 2.5)
                        Circle().trim(from: 0, to: max(0.03, progress)).stroke(Color.brand, style: StrokeStyle(lineWidth: 2.5, lineCap: .round)).rotationEffect(.degrees(-90))
                    } else {
                        Image(systemName: isSaved ? "checkmark" : "arrow.down.to.line")
                            .foregroundStyle(isSaved ? Color.brand : Color.ink)
                            .contentTransition(.symbolEffect(.replace))
                            .symbolEffect(.bounce, value: isSaved)
                            .transition(.scale(scale: 0.3).combined(with: .opacity))
                    }
                }
                .frame(width: 18, height: 18)
                if hasTitle { Text("Speichern").font(.subheadline).foregroundStyle(Color.ink) }
            }
            .padding(.horizontal, Space.l)
            .frame(minHeight: Size.touch)
            .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .animation(.smoothMove, value: progress)
            .animation(.pop, value: progress == nil)
        }
        .buttonStyle(Press(scale: 0.96))
        .disabled(progress != nil)
        .sensoryFeedback(.impact(weight: .light), trigger: progress != nil) { !$0 && $1 }
        .sensoryFeedback(.success, trigger: isSaved) { !$0 && $1 }
        .accessibilityLabel(progress.map { "Wird gespeichert, \(Int($0 * 100)) Prozent" } ?? "Video speichern")
    }
}
