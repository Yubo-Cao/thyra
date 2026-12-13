import SwiftUI
import TerminalKit

@main
struct EchoApp: App {
    #if DEBUG
    @State private var session: EchoSession = {
        if ProcessInfo.processInfo.arguments.contains("-scroll-pane") {
            let csi = "\u{1b}["
            let frame = "\(csi)0m\(csi)H\(csi)2J\(csi)?7l\(csi)150;50H!\(csi)Hready\(csi)?1006h\(csi)?1002h"
            return EchoSession(recording: Data(frame.utf8), kind: .thyra)
        }
        if ProcessInfo.processInfo.arguments.contains("-shared-pane") {
            let csi = "\u{1b}["
            let row = String(repeating: "0123456789", count: 35)
            let frame = "\(csi)0m\(csi)H\(csi)2J\(csi)?7l\(row)\(csi)51;1H\(row)\(csi)?7h\(csi)1;2H\(csi)?25h"
            return EchoSession(recording: Data(frame.utf8), kind: .thyra)
        }
        return (Bundle.main.url(forResource: "Render", withExtension: "vt")
            .flatMap { try? EchoSession(replaying: $0) }) ?? EchoSession()
    }()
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
