import CoreText
import Foundation
import OSLog

public enum TerminalFonts {
    public static let defaultName = "Maple Mono NF"
    static let maple = "MapleMono-NF-Regular"
    static let symbols = "HerdrAgentSymbols-Regular"
    static let bold = "MapleMono-NF-Bold"
    static let italic = "MapleMono-NF-Italic"
    static let boldItalic = "MapleMono-NF-BoldItalic"
    static let faces = [maple, bold, italic, boldItalic]

    /// Idempotent across windows, including clients that embed TerminalSurface directly.
    public static func register() { _ = registration }

    private static let registration: Void = {
        for name in faces + [symbols] {
            var error: Unmanaged<CFError>?
            if let url = Bundle.module.url(forResource: name, withExtension: "ttf"),
               CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) { continue }
            let code = error.map { CFErrorGetCode($0.takeRetainedValue()) } ?? -1
            if code != CTFontManagerError.alreadyRegistered.rawValue {
                Logger(subsystem: "fun.yubo.thyra", category: "fonts")
                    .error("Could not register \(name, privacy: .public) (\(code))")
            }
        }
    }()

    // Maple implements coding ligatures through contextual alternates (calt).
    // Suppress these as well as standard/discretionary ligatures in custom faces.
    static func unligated(_ font: CTFont) -> CTFont {
        let settings = ["calt", "liga", "dlig", "clig"].map {
            [kCTFontOpenTypeFeatureTag: $0, kCTFontOpenTypeFeatureValue: 0] as CFDictionary
        }
        let descriptor = CTFontDescriptorCreateWithAttributes([
            kCTFontFeatureSettingsAttribute: settings
        ] as CFDictionary)
        return CTFontCreateCopyWithAttributes(font, 0, nil, descriptor)
    }
}

#if canImport(UIKit)
import SwiftTerm
import UIKit

@MainActor
struct TerminalFontSet {
    let normal: UIFont
    private let size: CGFloat

    init(_ appearance: TerminalAppearance) {
        TerminalFonts.register()
        let size = CGFloat(min(48, max(8, appearance.fontSize)))
        self.size = size
        let name = appearance.fontName == "Courier New" ? "CourierNewPSMT" : appearance.fontName
        let base: UIFont
        // Maple has double-width symbols and need not advertise traitMonoSpace.
        if [TerminalFonts.defaultName, TerminalFonts.maple, "Maple Mono NF CN"].contains(name),
           let maple = UIFont(name: TerminalFonts.maple, size: size) {
            base = maple
        } else if name != "SF Mono", let custom = UIFont(name: name, size: size),
                  custom.fontDescriptor.symbolicTraits.contains(.traitMonoSpace) {
            base = custom
        } else {
            base = .monospacedSystemFont(ofSize: size, weight: .regular)
        }
        normal = TerminalFonts.unligated(base) as UIFont
    }

    init(resizing font: UIFont, to size: CGFloat) {
        normal = font.withSize(size)
        self.size = size
    }

    func apply(to grid: TerminalView) {
        let maple = normal.fontName == TerminalFonts.maple
        func style(_ traits: UIFontDescriptor.SymbolicTraits, _ name: String) -> UIFont {
            if maple, let face = UIFont(name: name, size: size) {
                return TerminalFonts.unligated(face) as UIFont
            }
            guard let descriptor = normal.fontDescriptor.withSymbolicTraits(traits) else { return normal }
            return TerminalFonts.unligated(UIFont(descriptor: descriptor, size: size)) as UIFont
        }
        var fallbacks = [TerminalFonts.symbols, "PingFangSC-Regular", "AppleColorEmoji"]
        if !maple { fallbacks.insert(TerminalFonts.maple, at: 0) }
        grid.fallbackFonts = fallbacks.compactMap { UIFont(name: $0, size: size) }
        grid.setFonts(normal: normal, bold: style(.traitBold, TerminalFonts.bold),
                      italic: style(.traitItalic, TerminalFonts.italic),
                      boldItalic: style([.traitBold, .traitItalic], TerminalFonts.boldItalic))
    }
}
#endif
