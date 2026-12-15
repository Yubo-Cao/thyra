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

@Test func systemPalettesMatchWebDefaults() {
    let dark = TerminalTheme.resolve("auto", dark: true)
    #expect(dark.isDark)
    #expect(dark.foreground == 0xd4d8df && dark.background == 0x0e1014)
    #expect(dark.cursor == 0x6ea0ff && dark.selection == dark.cursor && dark.selectionOpacity == 0.3)
    #expect(dark.ansi == [
        0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf,
        0x555753, 0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
    ])
    let light = TerminalTheme.resolve("auto", dark: false)
    #expect(!light.isDark)
    #expect(light.foreground == 0x24292f && light.background == 0xffffff)
    #expect(light.cursor == 0x2f6fe0 && light.selection == light.cursor && light.selectionOpacity == 0.2)
    #expect(light.ansi == [
        0x24292f, 0xcf222e, 0x116329, 0x7d4e00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781,
        0x57606a, 0xa40e26, 0x1a7f37, 0x9a6700, 0x0550ae, 0x6639ba, 0x0a6b74, 0x8c959f,
    ])
}

@Test func recognizesPrintedPathsAndPreservesCompilerLines() throws {
    let text = "error: (Sources/App.swift:17:2), see https://example.org/docs."
    let token = try #require(TerminalPath.token(in: text, column: 13))
    #expect(token.value == "Sources/App.swift:17:2")
    let parsed = try #require(TerminalPath(token.value))
    #expect(parsed.path == "Sources/App.swift")
    #expect(parsed.line == 17)
    #expect(parsed.url(resolved: "/tmp/App.swift")?.fragment == "L17C2")
    #expect(TerminalLink.url("/tmp/hello world.swift:2:5")?.fragment == "L2C5")
    #expect(TerminalLink.url("file:///tmp/a%20b#L10")?.fragment == "L10")
    #expect(TerminalLink.url("file:///tmp/a#target") == nil)
    #expect(TerminalPath.token(in: text, column: 44)?.value == "https://example.org/docs")
    #expect(TerminalPath.token(in: text, column: 2) == nil)
    #expect(TerminalPath("javascript:evil/file") == nil)
    #expect(TerminalPath("//host/share") == nil)
    #expect(TerminalPath("src/item.ts#L44")?.line == 44)
    #expect(TerminalPath("bad\n.txt") == nil)
}

@Test func editorTargetsAndSourceRanges() {
    for scheme in ["vscode", "vscode-insiders", "cursor", "windsurf"] {
        #expect(TerminalLink.url("\(scheme)://file/a%20b.ts:42:5-44:10")?.absoluteString == "file:///a%20b.ts#L42C5-L44C10")
        #expect(TerminalLink.url("\(scheme)://extension/run") == nil)
    }
    #expect(TerminalPath("README.md:74")?.line == 74)
    #expect(TerminalPath("path:42-44")?.endLine == 44)
    #expect(TerminalPath("Makefile:42:5-44:10")?.endCol == 10)
    #expect(TerminalPath("~/a.ts:42\u{2013}44")?.endLine == 44)
    #expect(TerminalLink.url("file:///x#L12C3")?.fragment == "L12C3")
    #expect(TerminalPath("src/a.rs#L10-L15")?.endLine == 15)
}

@Test func accessoryShiftLatchesAndEncodesTerminalKeys() {
    var modifiers = AccessoryModifiers()
    modifiers.tap(.shift, at: 1)
    #expect(modifiers.hasModifiers)
    #expect(modifiers.state(of: .shift) == .once)
    let tab = modifiers.apply(to: .init(key: "Tab", code: "Tab"))
    #expect(KeyEncoder.xterm(tab) == "\u{1b}[Z")
    #expect(!modifiers.hasModifiers)

    modifiers.tap(.shift, at: 2)
    modifiers.tap(.shift, at: 2.1)
    #expect(modifiers.state(of: .shift) == .locked)
    #expect(KeyEncoder.xterm(modifiers.apply(to: .init(key: "ArrowUp"))) == "\u{1b}[1;2A")
    #expect(modifiers.apply(to: .init(key: "a")) == .init(key: "A", modifiers: .shift))
    #expect(KeyEncoder.xterm(modifiers.apply(to: .init(key: "1"))) == "!")
    #expect(modifiers.apply(to: .init(key: "1", modifiers: .shift)).key == "1")
    modifiers.tap(.shift, at: 3)
    #expect(!modifiers.hasModifiers)
    #expect(modifiers.apply(to: .init(key: "a")).key == "a")
}

@Test func phoneMenuKeysConsumeCurrentModifiers() throws {
    let keys = AccessoryKey.defaults + [
        .key(label: "\u{2190}", key: .init(key: "ArrowLeft")), .key(label: "colon", key: .init(key: ";")),
    ]
    let items = keys.compactMap(\.phoneMenuItem)
    #expect(items.map { $0.label } == ["|", "~", "/", "-", "colon"])
    let item = try #require(items.last)
    var modifiers = AccessoryModifiers()
    modifiers.tap(.option, at: 1)
    modifiers.tap(.shift, at: 2)
    #expect(KeyEncoder.xterm(modifiers.apply(to: item.key)) == "\u{1b}:")
    #expect(!modifiers.hasModifiers)
    #expect(modifiers.apply(to: item.key) == item.key)
}
