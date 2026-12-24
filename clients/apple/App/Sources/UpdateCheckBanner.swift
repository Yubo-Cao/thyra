import SwiftUI

struct UpdateCheckBanner: ViewModifier {
    let model: AppEnvironment
    @Environment(\.windowLayout) private var layout
    @Environment(\.scenePhase) private var phase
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
                await UpdateCheck.shared.refresh(asked: false)
                if let build = UpdateCheck.shared.takeNotice() { notice = build }
            }
            .overlay(alignment: .bottom) {
                if let notice, enabled, layout.regular || !model.showTerminal {
                    HStack(spacing: 0) {
                        Button {
                            self.notice = nil
                            UpdateCheck.shared.install()
                        } label: {
                            Label("Update to build \(notice)", systemImage: "arrow.down.circle")
                                .font(.subheadline.weight(.semibold))
                                .padding(.leading, 16).frame(minHeight: 44)
                        }
                        Button("Dismiss", systemImage: "xmark") { self.notice = nil }
                            .labelStyle(.iconOnly).frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .glassEffect().frame(maxWidth: 420).padding(8)
                }
            }
    }
}

/// The first line of Settings: the newer build, or a way to look for one.
struct UpdateSection: View {
    private let check = UpdateCheck.shared
    @State private var checked = false

    var body: some View {
        if !Distribution.testFlight {
            Section {
                if let build = check.available?.description {
                    Button { check.install() } label: {
                        Label("Update to Build \(build)", systemImage: "arrow.down.circle.fill").font(.body.weight(.semibold))
                    }.accessibilityIdentifier("update.install")
                } else {
                    Button {
                        Task { await check.refresh(asked: true); checked = true }
                    } label: {
                        HStack {
                            Label("Check for Updates", systemImage: "arrow.clockwise")
                            Spacer()
                            if check.inFlight { ProgressView() }
                        }
                    }.disabled(check.inFlight).accessibilityIdentifier("update.check")
                }
            } footer: {
                let running = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "-"
                if checked, let failure = check.failure { Text("Could not check: " + failure) }
                else if check.available == nil && checked { Text("Build \(running) is the newest.") }
                else { Text("This is build \(running).") }
            }
        }
    }
}
