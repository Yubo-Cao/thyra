import CoreText
import Foundation
import Testing
@testable import TerminalKit

@Test func registeredFacesCoverTerminalSymbolsAtOneAdvance() throws {
    TerminalFonts.register()
    TerminalFonts.register()
    #expect(TerminalAppearance().fontName == "Maple Mono NF")
    for name in TerminalFonts.faces + [TerminalFonts.symbols] {
        let font = CTFontCreateWithName(name as CFString, 20, nil)
        #expect(CTFontCopyPostScriptName(font) as String == name)
        let symbols: [UniChar] = name == TerminalFonts.symbols ? [0xe900, 0xe901]
            : [0x4d, 0xe0b0, 0xf120, 0xf07c] + Array(0x2800...0x28ff)
        var glyphs = [CGGlyph](repeating: 0, count: symbols.count)
        _ = CTFontGetGlyphsForCharacters(font, symbols, &glyphs, symbols.count)
        let missing = zip(symbols, glyphs).filter { $0.1 == 0 }.map { String($0.0, radix: 16) }
        #expect(missing.isEmpty, "\(name)")
        var advances = [CGSize](repeating: .zero, count: symbols.count)
        CTFontGetAdvancesForGlyphs(font, .horizontal, glyphs, &advances, symbols.count)
        #expect(advances.allSatisfy { abs($0.width - 12) < 0.01 })
        if name != TerminalFonts.symbols {
            // Each dot spans the same slot, including across adjacent lines.
            var dot = glyphs.last!
            let bounds = CTFontGetBoundingRectsForGlyphs(font, .horizontal, &dot, nil, 1)
            #expect(bounds.height > 23)
            #expect(abs(bounds.midX - 6) < 0.01)
        }
    }
}

@Test func codingOperatorsShapeAsIndividualCharacters() {
    TerminalFonts.register()
    let text = "!== === => -> >= <= && || ++"
    for name in TerminalFonts.faces {
        let font = TerminalFonts.unligated(CTFontCreateWithName(name as CFString, 14, nil))
        let line = CTLineCreateWithAttributedString(NSAttributedString(
            string: text, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font]))
        var actual: [CGGlyph] = []
        for run in CTLineGetGlyphRuns(line) as! [CTRun] {
            var glyphs = [CGGlyph](repeating: 0, count: CTRunGetGlyphCount(run))
            CTRunGetGlyphs(run, CFRange(), &glyphs)
            actual += glyphs
        }
        var expected = [CGGlyph](repeating: 0, count: text.utf16.count)
        #expect(CTFontGetGlyphsForCharacters(font, Array(text.utf16), &expected, text.utf16.count))
        #expect(actual == expected)
    }
}

@Test func followFloorIsDeviceSpecificAndDoesNotAffectTheOwnedGrid() throws {
    var appearance = try JSONDecoder().decode(TerminalAppearance.self, from: Data(#"{"fontSize":9}"#.utf8))
    #expect(appearance.paneFontSize(following: true, phone: false) == 13)
    #expect(appearance.paneFontSize(following: true, phone: true) == 12)
    #expect(appearance.paneFontSize(following: false, phone: false) == 9)
    appearance.minimumFollowFontSize = 16
    #expect(appearance.paneFontSize(following: true, phone: true) == 16)
    appearance.fontSize = 22
    #expect(appearance.paneFontSize(following: true, phone: true) == 22)
    #expect(try JSONDecoder().decode(TerminalAppearance.self, from: JSONEncoder().encode(appearance)) == appearance)
}
