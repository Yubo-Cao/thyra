import Foundation
import SessionKit
import Testing
@testable import TerminalKit

@Test func mapsPhysicalKeysWithoutAssumingUSCharacters() {
    func key(_ usage: Int, _ chars: String = "", _ base: String = "", _ mods: TerminalKey.Modifiers = [],
             meta: Bool = true) -> TerminalKey? {
        KeyboardLayout.key(usage: usage, characters: chars, base: base, modifiers: mods, optionIsMeta: meta)
    }
    #expect(key(4, "q", "q") == .init(key: "q", code: "KeyA"))
    #expect(key(4, "Q", "q", .shift) == .init(key: "Q", code: "KeyA", modifiers: .shift))
    #expect(key(56, "\u{1f}", "/", .control) == .init(key: "/", code: "Slash", modifiers: .control))
    #expect(key(47, "\u{1b}", "[", .control)?.key == "[")
    #expect(key(44, "\0", " ", .control) == .init(key: " ", code: "Space", modifiers: .control))
    #expect(key(8, "\u{e9}", "e", .option, meta: false) == .init(key: "\u{e9}", code: "KeyE"))
    #expect(key(5, "\u{222b}", "b", .option) == .init(key: "b", code: "KeyB", modifiers: .option))
    #expect(key(5, "\u{131}", "b", [.option, .shift])?.key == "B")
    for n in 1...12 {
        #expect(key(n + 57, "", "", [.command, .shift]) == .init(key: "F\(n)", code: "F\(n)", modifiers: [.command, .shift]))
    }
    for (usage, name) in [40: "Enter", 41: "Escape", 42: "Backspace", 43: "Tab", 73: "Insert", 74: "Home",
                          75: "PageUp", 76: "Delete", 77: "End", 78: "PageDown", 79: "ArrowRight", 80: "ArrowLeft",
                          81: "ArrowDown", 82: "ArrowUp"] {
        #expect(key(usage) == .init(key: name, code: name))
    }
    for usage in 30...39 { #expect(key(usage, "!", "1", .shift)?.code == "Digit\((usage - 29) % 10)") }
    for usage in 89...98 { #expect(key(usage, "0", "0")?.code == "Numpad\((usage - 88) % 10)") }
    #expect(key(88) == .init(key: "Enter", code: "NumpadEnter"))
    #expect(key(98) == .init(key: "0", code: "Numpad0"))
    #expect(key(85) == .init(key: "*", code: "NumpadMultiply"))
    #expect(key(44, "\u{a0}", " ", .option, meta: false) == .init(key: "\u{a0}", code: "Space"))
    #expect(key(224) == .init(key: "Control", code: "ControlLeft"))
    #expect(key(231, "", "", .command) == .init(key: "Meta", code: "MetaRight", modifiers: .command))
    #expect(key(70) == .init(key: "PrintScreen", code: "PrintScreen"))
    #expect(key(0) == nil)
}

@Test func oneShotAndLockedModifiers() {
    var latch = ModifierLatch()
    latch.tap(at: 1)
    #expect(latch.state == .once)
    latch.consume()
    #expect(latch.state == .off)
    latch.tap(at: 2)
    latch.tap(at: 2.2)
    #expect(latch.state == .locked)
    latch.consume()
    #expect(latch.state == .locked)
    latch.tap(at: 3)
    #expect(latch.state == .off)
    latch.tap(at: 4)
    latch.tap(at: 5)
    #expect(latch.state == .off)
}

@Test func appearanceDecodesPartialSettings() throws {
    let appearance = try JSONDecoder().decode(TerminalAppearance.self, from: Data(#"{"fontSize":18,"theme":"nord"}"#.utf8))
    #expect(appearance == TerminalAppearance(fontSize: 18, theme: "nord"))
    #expect(try JSONDecoder().decode(TerminalAppearance.self, from: JSONEncoder().encode(appearance)) == appearance)
    #expect(TerminalTheme.resolve("auto", dark: true).id == "dark")
    #expect(TerminalTheme.resolve("unknown", dark: false).id == "light")
    #expect(TerminalTheme.resolve("NORD", dark: false).id == "nord")
    #expect(Set(TerminalTheme.builtIn.map(\.id)).count == 8)
    #expect(TerminalTheme.builtIn.allSatisfy { $0.ansi.count == 16 && $0.foreground != $0.background })
}

@Test func terminalLinksValidateTargetsAndPreserveRoutes() throws {
    for unsafe in ["javascript:alert(1)", "data:text/plain,hello", "file://server/a", "file:////server",
                   "file:///x%00", "file:///foo?x", "https://a@b", "http://", "http://a:65536", "https://a\n"] {
        #expect(TerminalLink.url(unsafe) == nil, "Unexpected URL \(unsafe)")
    }
    #expect(TerminalLink.url("file:///tmp/a%20b")?.path == "/tmp/a b")
    #expect(TerminalLink.url("/src/main.swift:123:4")?.path == "/src/main.swift")
    #expect(TerminalLink.url("/docs/note%20.txt:9")?.path == "/docs/note%20.txt")
    #expect(TerminalLink.url("//host/path") == nil)
    #expect(TerminalLink.url("relative/file.swift") == nil)
    #expect(TerminalLink.url("www.example.org")?.scheme == "https")
    let local = try #require(TerminalLink.url("http://127.0.0.1:8123/p%20a?q=one%26two#part"))
    #expect(TerminalLink.loopbackPort(local) == 8123)
    #expect(TerminalLink.via(local, host: "example.org")?.absoluteString == "http://example.org:8123/p%20a?q=one%26two#part")
    #expect(TerminalLink.via(local, host: "127.0.0.1", port: 5050)?.port == 5050)
    #expect(TerminalLink.loopbackPort(URL(string: "https://localhost")!) == 443)
    #expect(TerminalLink.loopbackPort(URL(string: "http://localhost.example")!) == nil)
}

@Test func momentumIsBoundedAndRefreshIndependent() {
    func distance(_ velocity: Double, _ rate: Double) -> Int {
        var motion = ScrollMomentum(linesPerSecond: velocity)
        var total = 0
        while motion.moving { total += motion.advance(seconds: 1 / rate) }
        return total
    }
    #expect(distance(4, 60) == 0)
    #expect(distance(100, 60) == -distance(-100, 120))
    #expect(distance(10_000, 60) <= 30)
    var motion = ScrollMomentum(linesPerSecond: 100)
    #expect(motion.advance(seconds: 1) == 0)
    #expect(!motion.moving)
}

@Test func onlyRepeatTextEditingAndNavigationPresses() {
    for name in ["Enter", "Escape", "Tab", "F12"] {
        #expect(!KeyboardLayout.repeats(.init(key: name)))
    }
    for name in ["d", "c", "ArrowUp", "Backspace", "PageDown"] {
        #expect(KeyboardLayout.repeats(.init(key: name)))
        #expect(!KeyboardLayout.repeats(.init(key: name, modifiers: .control)))
        #expect(!KeyboardLayout.repeats(.init(key: name, modifiers: [.shift, .command])))
    }
}
