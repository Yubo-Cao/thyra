import SwiftUI
import TerminalKit

@main
struct EchoApp: App {
    #if DEBUG
    @State private var session = (Bundle.main.url(forResource: "Render", withExtension: "vt")
        .flatMap { try? EchoSession(replaying: $0) }) ?? EchoSession()
    #endif

    var body: some Scene {
        WindowGroup {
            #if DEBUG
            TerminalSurface(session: session, appearance: TerminalAppearance(
                cursorBlinks: !ProcessInfo.processInfo.arguments.contains("-keyboard-test")))
            #else
            Text("Build the Echo example in Debug.")
            #endif
        }
    }
}
