import SwiftUI
import TerminalKit

@main
struct EchoApp: App {
    #if DEBUG
    @State private var session = EchoSession(recording: Data(
        ("\u{1b}[1mTerminalKit\u{1b}[0m\r\n"
        + "\u{1b}[36mEcho session\u{1b}[0m  \u{2022}  UTF-8 / \u{771f}\u{5f69}\u{8272}\r\n\r\n"
        + (0..<8).map { "\u{1b}[4\($0)m    " }.joined() + "\u{1b}[0m\r\n\r\n"
        + "$ ").utf8))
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
