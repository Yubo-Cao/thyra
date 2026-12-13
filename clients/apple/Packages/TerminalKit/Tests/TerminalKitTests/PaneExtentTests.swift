import Foundation
import Testing
@testable import TerminalKit

private let csi = "\u{1b}["
private let head = "\(csi)0m\(csi)H\(csi)2J\(csi)?7l"
private let tail = "\(csi)?7h\(csi)?25l"

@Test func measuresPaintedCellsAndCursorButNotStylesOrLinkTargets() {
    var extent = PaneExtent()
    let link = "\u{1b}]8;;https://example.org/path\u{1b}\\"
    let text = "\(link)\u{4e2d}\(csi)3G\u{1b}]8;;\u{1b}\\\(csi)1;38;5;234me\u{301}!"
    #expect(extent.update(Data((head + text + "\(csi)44;1H" + tail).utf8), reset: true) == true)
    #expect(extent.columns == 4)
    #expect(extent.rows == 44)
    let cursor = "\(csi)?7h\(csi)0m\(csi)12;108H\(csi)1 q\(csi)?25h"
    #expect(extent.update(Data((head + cursor).utf8), reset: true) == true)
    #expect(extent.columns == 108)
    #expect(extent.rows == 12)
}

@Test func deltasOnlyGrowAndFullFramesCanShrink() {
    var extent = PaneExtent()
    let delta = "\(csi)0m\(csi)?7l\(csi)5;1H\(csi)0m\(csi)2K"
    #expect(extent.update(Data((head + "abc\(csi)51;1H" + tail).utf8), reset: true) == true)
    #expect(extent.update(Data((delta + String(repeating: "-", count: 219) + tail).utf8), reset: false) == true)
    #expect(extent.columns == 219)
    #expect(extent.rows == 51)
    #expect(extent.update(Data((delta + "short" + tail).utf8), reset: false) == false)
    #expect(extent.update(Data((head + "a\u{4e2d}" + tail).utf8), reset: true) == true)
    #expect(extent.columns == 3)
    #expect(extent.rows == 1)
    for glyph in ["\u{2500}", "\u{e900}", "\u{f0001}", "\u{28ff}", "e\u{301}"] {
        _ = extent.update(Data((head + "a" + glyph + tail).utf8), reset: true)
        #expect(extent.columns == 2)
    }
}

@Test func malformedFramesDoNotResizeTheGrid() {
    var extent = PaneExtent()
    for invalid in ["plain text", head + "\u{1b}", head + "\(csi)9999999G", head + "\(csi)0;1H",
                    head + "\u{1b}]8;;unfinished", head + "\(csi)33", head + "\(csi)99999999;1H" + tail] {
        #expect(extent.update(Data(invalid.utf8), reset: true) == false)
    }
    #expect(extent == PaneExtent())
}

@Test func cursorTracksMovementInsideUnchangedRepaintAndCanHide() {
    var extent = PaneExtent()
    let edge = "\(csi)63;357H\(csi)1 q\(csi)?25h"
    #expect(extent.update(Data((head + edge).utf8), reset: true) == true)
    #expect(extent.cursor == .init(column: 357, row: 63))
    let delta = "\(csi)0m\(csi)?7l"
    #expect(extent.update(Data((delta + edge).utf8), reset: false) == false)
    #expect(extent.update(Data((delta + "\(csi)2;7H\(csi)?25h").utf8), reset: false) == true)
    #expect(extent.cursor == .init(column: 7, row: 2))
    #expect(extent.columns == 357 && extent.rows == 63)
    #expect(extent.update(Data((delta + tail).utf8), reset: false) == true)
    #expect(extent.cursor == nil)
}

@Test func authoritativeGridOnlyTracksCursorSuffix() {
    var extent = PaneExtent()
    _ = extent.update(Data((head + "abc" + tail).utf8), reset: true)
    let cursor = "\(csi)?7h\(csi)0m\(csi)12;18H\(csi)1 q\(csi)?25h"
    let data = Data((head + String(repeating: "large", count: 1000) + cursor).utf8)
    let shown = extent.update(data, reset: true, knownGrid: true)
    #expect(shown)
    #expect(extent.columns == 3 && extent.cursor == .init(column: 18, row: 12))
    let same = extent.update(data, reset: false, knownGrid: true)
    #expect(!same)
    let hidden = extent.update(Data((head + tail).utf8), reset: false, knownGrid: true)
    #expect(hidden)
    #expect(extent.cursor == nil)
}
