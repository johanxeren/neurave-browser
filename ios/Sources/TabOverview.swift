import SwiftUI

struct TabOverview: View {
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 158, maximum: 240), spacing: 14)], spacing: 18) {
                        ForEach(browser.tabs) { tab in
                            TabCard(tab: tab, isActive: tab.id == browser.activeID) {
                                browser.activate(tab)
                                ui.showsTabs = false
                            } close: {
                                withAnimation(.smoothMove) { browser.close(tab) }
                            }
                            .transition(.scale(scale: 0.8).combined(with: .opacity))
                        }
                    }
                    .padding(16)
                }
                .onAppear { if let id = browser.activeID { scroll.scrollTo(id) } }
            }
            HStack {
                Button("Alle schließen") {
                    withAnimation(.smoothMove) { browser.closeAll() }
                    ui.showsTabs = false
                }
                .foregroundStyle(Color.muted)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                Button {
                    browser.newTab()
                    ui.showsTabs = false
                } label: {
                    Image(systemName: "plus").font(.system(size: 19, weight: .semibold)).foregroundStyle(Color.onBrand)
                        .frame(width: 58, height: 44).background(Color.brand, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                }
                .buttonStyle(Press())
                .accessibilityLabel("Neuer Tab")
                Button("Fertig") { ui.showsTabs = false }
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.brand)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .trailing)
            }
            .font(.subheadline)
            .padding(.horizontal, 20)
            .frame(height: 58)
        }
        .background(Color.strip.ignoresSafeArea())
    }
}

struct TabCard: View {
    var tab: BrowserTab
    var isActive: Bool
    var open: () -> Void
    var close: () -> Void
    @GestureState(resetTransaction: Transaction(animation: .pop)) private var offset: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { if offset == 0 { open() } } label: {
                Color.surface
                    .overlay(alignment: .top) {
                        if let snapshot = tab.snapshot { Image(uiImage: snapshot).resizable().scaledToFill() } else { Letter(url: tab.url?.absoluteString ?? "", size: 48).padding(.top, 76) }
                    }
                    .frame(height: 200)
                    .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(isActive ? Color.brand : Color.line, lineWidth: isActive ? 2 : 1))
            }
            .buttonStyle(Press(scale: 0.96))
            .accessibilityLabel(tab.name)
            HStack(spacing: 0) {
                Text(tab.name).font(.footnote).foregroundStyle(isActive ? Color.ink : Color.muted).lineLimit(1).padding(.leading, 6).accessibilityHidden(true)
                Spacer(minLength: 0)
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Color.muted).frame(width: 44, height: 32) }
                    .buttonStyle(Press())
                    .accessibilityLabel("\(tab.name) schließen")
            }
        }
        .offset(x: offset)
        .opacity(1 - min(abs(offset) / 220, 0.7))
        // Zur Seite wischen schließt den Tab. Senkrechtes Wischen gehört der Liste.
        .simultaneousGesture(DragGesture(minimumDistance: 24)
            .updating($offset) { value, offset, _ in if isSideways(value) || offset != 0 { offset = value.translation.width } }
            .onEnded { if isSideways($0), abs($0.translation.width) > 90 { close() } })
    }

    private func isSideways(_ value: DragGesture.Value) -> Bool { abs(value.translation.width) > abs(value.translation.height) * 1.5 }
}
