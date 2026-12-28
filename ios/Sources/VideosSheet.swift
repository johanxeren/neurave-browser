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
    @State private var copied = false

    /// Das wichtigste Video trägt den Titel der Seite, weitere ihren Dateinamen.
    private var name: String {
        let file = URL(string: video.url)?.lastPathComponent ?? ""
        return isFirst && !tab.title.isEmpty ? tab.title : file.isEmpty || file == "/" ? video.host : file
    }

    private var wish: Binding<Wish> { Binding { browser.wishes[video.url] ?? Wish() } set: { browser.wishes[video.url] = $0 } }
    private var format: String { wish.wrappedValue.format ?? video.ownFormat }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(name).font(.body.weight(.semibold)).foregroundStyle(Color.ink).lineLimit(2)
            Text((video.facts + [video.host]).joined(separator: " · ")).font(.footnote.monospacedDigit()).foregroundStyle(Color.muted)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Space.s) { buttons }
                VStack(alignment: .leading, spacing: Space.s) { buttons }
            }
            .padding(.top, Space.s)
            if video.isSavable {
                ScrollView(.horizontal) { HStack(spacing: Space.s) { choices } }
                    .scrollIndicators(.hidden)
                    .scrollClipDisabled()
                    .padding(.top, Space.xs)
            }
            if !video.isPlayable, !video.drm {
                Text(video.type == "dash" ? "iOS spielt dieses Format nur auf der Seite ab. Speichern geht." : "iOS spielt dieses Format nur auf der Seite ab. Als MP4 gespeichert läuft es meistens.").font(.footnote).foregroundStyle(Color.muted).padding(.top, Space.xs)
            }
        }
        .padding(.vertical, Space.l)
    }

    @ViewBuilder private var buttons: some View {
        if video.isPlayable {
            PillButton(title: "Abspielen", symbol: "play.fill", primary: isFirst) {
                Task { await Player.shared.play(video, height: wish.wrappedValue.height, in: tab) { browser.notify("Dieses Video lässt sich nur auf der Seite abspielen.") } }
            }
        }
        if video.isSavable {
            SaveButton(progress: browser.downloads.busy(video)?.progress, isSaved: browser.downloads.isSaved(video)) {
                Task {
                    let order = Downloads.Order(video: video, height: wish.wrappedValue.height ?? 0, format: format, audio: wish.wrappedValue.audio, title: name, agent: await tab.agent())
                    browser.downloads.save(order, with: tab.fetcher)
                }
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

    /// Was es nur einmal gibt, steht nicht zur Wahl.
    @ViewBuilder private var choices: some View {
        if video.heights.count > 1, !Video.sounds.contains(format) {
            Choice(title: "Qualität", selection: wish.height, entries: [(nil, "Beste Qualität")] + video.heights.map { ($0, "\($0)p") })
        }
        Choice(title: "Format zum Speichern", selection: Binding { format } set: { wish.wrappedValue.format = $0 }, entries: video.formats.map { ($0.id, $0.name) })
        if video.tracks.count > 1 {
            Choice(title: "Tonspur zum Speichern", selection: wish.audio, entries: [("", "Standard-Tonspur")] + video.tracks.map { ($0, "Ton: " + Video.language($0)) })
        }
    }
}

/// Pfeil nach unten, beim Speichern ein Ring mit dem Fortschritt, danach ein Haken.
struct SaveButton: View {
    var progress: Double?
    var isSaved: Bool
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
                Text(progress == nil ? isSaved ? "Gespeichert" : "Speichern" : "\(Int((progress ?? 0) * 100)) %").font(.subheadline.monospacedDigit()).foregroundStyle(Color.ink).lineLimit(1).contentTransition(.numericText())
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
