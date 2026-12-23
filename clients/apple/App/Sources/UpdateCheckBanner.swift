import SwiftUI

struct UpdateCheckBanner: ViewModifier {
    let model: AppEnvironment
    @Environment(\.windowLayout) private var layout
    @Environment(\.scenePhase) private var phase
    @Environment(\.openURL) private var openURL
    @AppStorage(UpdateCheck.preference) private var enabled = true
    @State private var notice: String?

    func body(content: Content) -> some View {
        let active = phase == .active && !model.fake && NSClassFromString("XCTestCase") == nil
        let ready = !Distribution.testFlight && active && enabled && model.panel == nil
        content
            .onChange(of: phase, initial: true) {
                if !model.fake && NSClassFromString("XCTestCase") == nil {
                    DebugSettings.shared.sceneChanged(phase)
                }
            }
            .task(id: ready) {
                guard ready else {
                    if !enabled { notice = nil }
                    return
                }
                guard let running = Bundle.main.infoDictionary?["CFBundleVersion"] as? String,
                    let bundleID = Bundle.main.bundleIdentifier
                else { return }
                await UpdateCheck.shared.refresh(running: running, bundleID: bundleID)
                if let build = UpdateCheck.shared.takeNotice() { notice = build }
            }
            .overlay(alignment: .bottom) {
                if let notice, enabled, layout.regular || !model.showTerminal {
                    HStack(spacing: 0) {
                        Button {
                            self.notice = nil
                            openURL(UpdateCheck.manifest)
                        } label: {
                            Label("Update to build \(notice)", systemImage: "arrow.down.circle")
                                .font(.subheadline.weight(.semibold))
                                .padding(.leading, 16).frame(minHeight: 44)
                        }
                        Button("Dismiss", systemImage: "xmark") { self.notice = nil }
                            .labelStyle(.iconOnly).frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .glassEffect().frame(maxWidth: 420).padding(8)
                    .task(id: notice) {
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                        self.notice = nil
                    }
                }
            }
    }
}
