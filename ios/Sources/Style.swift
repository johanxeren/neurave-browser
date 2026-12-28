import SwiftUI

/// Zwei Graustufen und eine Akzentfarbe aus dem Neurave-Logo, dieselben Werte wie auf dem PC.
/// In privaten Tabs taucht alles in die Akzentfarbe, damit man es nie übersieht. Die Ansichten merken den Wechsel selbst, weil sie dabei den aktiven Tab lesen.
@MainActor
extension Color {
    static var strip: Color { isPrivate ? hidden.strip : plain.strip }
    static var surface: Color { isPrivate ? hidden.surface : plain.surface }
    static var raised: Color { isPrivate ? hidden.raised : plain.raised }
    static var line: Color { isPrivate ? hidden.line : plain.line }
    static var muted: Color { isPrivate ? hidden.muted : plain.muted }
    static let ink = dynamic(0x141519, 0xF1F1F4)
    static let brand = dynamic(0x5B3FD6, 0xB29CFF)
    static let onBrand = dynamic(0xFFFFFF, 0x160D33)

    private static var isPrivate: Bool { NeuraveApp.browser.active?.isPrivate == true }
    private typealias Tones = (strip: Color, surface: Color, raised: Color, line: Color, muted: Color)
    private static let plain: Tones = (dynamic(0xECEEF1, 0x0F1013), dynamic(0xFFFFFF, 0x17181C), dynamic(0xF3F4F6, 0x212329), dynamic(0xE3E5E9, 0x2B2D34), dynamic(0x666A73, 0x92959E))
    private static let hidden: Tones = (dynamic(0x393450, 0x393450), dynamic(0x252430, 0x252430), dynamic(0x38364B, 0x38364B), dynamic(0x4B4865, 0x4B4865), dynamic(0xA9A6B8, 0xA9A6B8))

    private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? color(dark) : color(light) })
    }
    private static func color(_ hex: UInt32) -> UIColor {
        UIColor(red: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
    }
}

/// Feste Maße aus DESIGN.md, dasselbe 4er-Raster wie auf dem PC. Bedienflächen sind nach den Apple-Richtlinien mindestens 44 Punkte hoch.
enum Space {
    static let xs: CGFloat = 4, s: CGFloat = 8, m: CGFloat = 12, l: CGFloat = 16, xl: CGFloat = 24, xxl: CGFloat = 32
    /// Rand zum Bildschirm.
    static let edge: CGFloat = 16
}
enum Radius {
    static let control: CGFloat = 12, surface: CGFloat = 16
}
enum Size {
    static let touch: CGFloat = 44, bar: CGFloat = 60
}

extension Animation {
    static let smoothMove = Animation.spring(duration: 0.38, bounce: 0.14)
    static let pop = Animation.spring(duration: 0.45, bounce: 0.38)
    static let flight = Animation.spring(duration: 0.46, bounce: 0.12)
}

/// Lässt Inhalte nacheinander von unten hereinkommen.
private struct Rise: ViewModifier {
    var index: Int
    @State private var isShown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .opacity(isShown ? 1 : 0)
            .offset(y: isShown || reduceMotion ? 0 : 22)
            .scaleEffect(isShown || reduceMotion ? 1 : 0.92)
            .onAppear {
                let animation = reduceMotion ? Animation.easeOut(duration: 0.2) : Animation.spring(duration: 0.5, bounce: 0.2).delay(Double(min(index, 12)) * 0.035)
                withAnimation(animation) { isShown = true }
            }
    }
}
extension View {
    func rise(_ index: Int) -> some View { modifier(Rise(index: index)) }
}

/// Eine Welle, die sich einmal vom Knopf löst, wenn ein Video gefunden wurde.
struct Ripple: View {
    var trigger: Int
    private struct Wave { var scale = 1.0; var opacity = 0.0 }

    var body: some View {
        RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
            .stroke(Color.brand, lineWidth: 2)
            .keyframeAnimator(initialValue: Wave(), trigger: trigger) { view, wave in
                view.scaleEffect(wave.scale).opacity(wave.opacity)
            } keyframes: { _ in
                KeyframeTrack(\.scale) {
                    LinearKeyframe(1, duration: 0.01)
                    CubicKeyframe(1.55, duration: 0.7)
                }
                KeyframeTrack(\.opacity) {
                    LinearKeyframe(0.9, duration: 0.01)
                    CubicKeyframe(0, duration: 0.7)
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// Gibt beim Drücken leicht nach.
struct Press: ButtonStyle {
    var scale = 0.92
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .scaleEffect(configuration.isPressed ? scale : 1)
            .opacity(configuration.isPressed ? 0.7 : 1)
            .animation(.spring(duration: 0.25, bounce: 0.3), value: configuration.isPressed)
    }
}

struct PillButton: View {
    var title: String
    var symbol: String
    var primary = false
    var action: () -> Void

    var body: some View {
        Button(action: action) { PillLabel(title: title, symbol: symbol, primary: primary) }.buttonStyle(Press(scale: 0.96))
    }
}

/// Auswahl aus wenigen Einträgen. Der Knopf zeigt, was gerade gilt.
struct Choice<Value: Hashable>: View {
    var title: String
    @Binding var selection: Value
    var entries: [(value: Value, name: String)]

    var body: some View {
        Menu {
            Picker(title, selection: $selection) { ForEach(entries, id: \.value) { Text(verbatim: $0.name).tag($0.value) } }
        } label: {
            HStack(spacing: Space.xs) {
                Text(verbatim: entries.first { $0.value == selection }?.name ?? "").lineLimit(1).contentTransition(.opacity)
                Image(systemName: "chevron.up.chevron.down").font(.caption2).foregroundStyle(Color.muted)
            }
            .font(.subheadline)
            .foregroundStyle(Color.ink)
            .padding(.horizontal, Space.m)
            .frame(minHeight: Size.touch)
            .background(Color.raised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        }
        .buttonStyle(Press(scale: 0.96))
        .accessibilityLabel(title)
        .accessibilityValue(entries.first { $0.value == selection }?.name ?? "")
    }
}

struct PillLabel: View {
    var title: String
    var symbol: String
    var primary = false

    var body: some View {
        Label(title, systemImage: symbol)
            .font(.subheadline.weight(primary ? .semibold : .regular))
            .lineLimit(1)
            .padding(.horizontal, Space.l)
            .frame(minHeight: Size.touch)
            .foregroundStyle(primary ? Color.onBrand : Color.ink)
            .background(primary ? Color.brand : Color.raised, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    }
}

/// Anfangsbuchstabe statt Seitensymbol, damit keine Anfrage an fremde Dienste nötig ist.
struct Letter: View {
    var url: String
    var size: CGFloat = 32

    var body: some View {
        Text(Sites.label(URL(string: url)).prefix(1).uppercased())
            .font(.system(size: size * 0.44, weight: .semibold))
            .foregroundStyle(Color.brand)
            .frame(width: size, height: size)
            .background(Color.brand.opacity(0.13), in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .accessibilityHidden(true)
    }
}

struct LinkRow: View {
    var link: Link
    var body: some View {
        HStack(spacing: Space.m) {
            Letter(url: link.url)
            VStack(alignment: .leading, spacing: 2) {
                Text(link.title.isEmpty ? Sites.label(URL(string: link.url)) : link.title).foregroundStyle(Color.ink)
                Text(link.url.replacingOccurrences(of: "https://", with: "")).font(.footnote).foregroundStyle(Color.muted)
            }
            .lineLimit(1)
            Spacer(minLength: 0)
            if link.isBookmark { Image(systemName: "star.fill").font(.footnote).foregroundStyle(Color.brand).accessibilityLabel("Lesezeichen") }
        }
        .frame(minHeight: Size.touch)
        .contentShape(Rectangle())
    }
}
