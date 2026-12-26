import SwiftUI

struct TabOverview: View {
    var space: Namespace.ID
    @Environment(Browser.self) private var browser
    @Environment(Interface.self) private var ui

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 156, maximum: 240), spacing: Space.m)], spacing: Space.l) {
                        ForEach(browser.tabs) { tab in
                            TabCard(tab: tab, isActive: tab.id == browser.activeID, space: space) {
                                browser.activate(tab)
                                ui.setTabs(false, from: tab.url == nil ? nil : tab.snapshot)
                            } close: {
                                withAnimation(.smoothMove) { browser.close(tab) }
                            }
                            .transition(.scale(scale: 0.8).combined(with: .opacity))
                        }
                    }
                    .padding(Space.edge)
                }
                .onAppear { if let id = browser.activeID { scroll.scrollTo(id) } }
            }
            HStack {
                Button("Alle schließen") {
                    withAnimation(.smoothMove) { browser.closeAll() }
                    ui.setTabs(false, from: nil)
                }
                .foregroundStyle(Color.muted)
                .frame(maxWidth: .infinity, minHeight: Size.touch, alignment: .leading)
                Button {
                    browser.newTab()
                    ui.setTabs(false, from: nil)
                } label: {
                    Image(systemName: "plus").font(.system(size: 19, weight: .semibold)).foregroundStyle(Color.onBrand)
                        .frame(width: 56, height: Size.touch).background(Color.brand, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                }
                .buttonStyle(Press())
                .accessibilityLabel("Neuer Tab")
                Button("Fertig") { ui.setTabs(false, from: browser.active?.url == nil ? nil : browser.active?.snapshot) }
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.brand)
                    .frame(maxWidth: .infinity, minHeight: Size.touch, alignment: .trailing)
            }
            .font(.subheadline)
            .padding(.horizontal, Space.edge)
            .frame(height: Size.bar)
        }
        .background(Color.strip.ignoresSafeArea())
    }
}

struct TabCard: View {
    var tab: BrowserTab
    var isActive: Bool
    var space: Namespace.ID
    @Environment(Interface.self) private var ui
    var open: () -> Void
    var close: () -> Void
    @GestureState(resetTransaction: Transaction(animation: .pop)) private var offset: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            Button { if offset == 0 { open() } } label: {
                Color.surface
                    .overlay(alignment: .top) {
                        if let snapshot = tab.snapshot { Image(uiImage: snapshot).resizable().scaledToFill() } else { Letter(url: tab.url?.absoluteString ?? "", size: 48).padding(.top, 76) }
                    }
                    .frame(height: 200)
                    .clipShape(RoundedRectangle(cornerRadius: Radius.surface, style: .continuous))
                    // Während das Bild der Seite hierher fliegt, bleibt der Platz leer.
                    .opacity(isActive && ui.flight != nil ? 0 : 1)
                    .background { if isActive { Color.clear.matchedGeometryEffect(id: "seite", in: space, isSource: ui.showsTabs) } }
                    .overlay(RoundedRectangle(cornerRadius: Radius.surface, style: .continuous).strokeBorder(isActive ? Color.brand : Color.line, lineWidth: isActive ? 2 : 1))
            }
            .buttonStyle(Press(scale: 0.96))
            .accessibilityLabel(tab.name)
            HStack(spacing: 0) {
                Text(tab.name).font(.footnote).foregroundStyle(isActive ? Color.ink : Color.muted).lineLimit(1).padding(.leading, Space.s).accessibilityHidden(true)
                Spacer(minLength: 0)
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Color.muted).frame(width: Size.touch, height: Size.touch) }
                    .buttonStyle(Press())
                    .accessibilityLabel("\(tab.name) schließen")
            }
        }
        .offset(x: offset)
        .opacity(1 - min(Double(abs(offset)) / 220, 0.7))
        // Zur Seite wischen schließt den Tab. Senkrechtes Wischen gehört der Liste.
        .simultaneousGesture(DragGesture(minimumDistance: 24)
            .updating($offset) { value, offset, _ in if isSideways(value) || offset != 0 { offset = value.translation.width } }
            .onEnded { if isSideways($0), abs($0.translation.width) > 90 { close() } })
    }

    private func isSideways(_ value: DragGesture.Value) -> Bool { abs(value.translation.width) > abs(value.translation.height) * 1.5 }
}
