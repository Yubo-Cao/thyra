import Foundation
import SessionKit

/// How a terminal looks. Settings decode this; missing fields keep defaults.
public struct TerminalAppearance: Equatable, Hashable, Sendable, Codable {
    public enum CursorStyle: String, Sendable, Codable { case block, bar, underline }

    public var fontName: String
    public var fontSize: Double
    /// A built-in theme name (see `TerminalTheme.builtIn`) or "auto" (follows light/dark).
    public var theme: String
    public var cursorStyle: CursorStyle
    public var cursorBlinks: Bool
    public var scrollbackLines: Int
    /// Option acts as Meta (sends ESC prefix).
    public var optionIsMeta: Bool

    public init(
        fontName: String = "SF Mono", fontSize: Double = 14, theme: String = "auto",
        cursorStyle: CursorStyle = .block, cursorBlinks: Bool = true, scrollbackLines: Int = 10_000,
        optionIsMeta: Bool = true
    ) {
        self.fontName = fontName
        self.fontSize = fontSize
        self.theme = theme
        self.cursorStyle = cursorStyle
        self.cursorBlinks = cursorBlinks
        self.scrollbackLines = scrollbackLines
        self.optionIsMeta = optionIsMeta
    }
}

#if canImport(UIKit)
import SwiftUI
import UIKit

/// Hosts one `TerminalSession`: starts it at the view's size, renders its output, sends keys and text.
/// TODO(TerminalKit agent): replace this placeholder with the SwiftTerm-backed implementation, keeping the API.
@MainActor
open class TerminalViewController: UIViewController {
    public let session: any TerminalSession
    public var appearance: TerminalAppearance { didSet { appearanceChanged() } }
    /// Chords the app keeps for itself (app prefix, Cmd+T/W/number...). Return true to let the app handle it.
    public var isAppShortcut: (TerminalKey) -> Bool = { _ in false }
    /// Title changes, bells, exit, status: the app updates tabs and the sidebar.
    public var onEvent: (SessionEvent) -> Void = { _ in }

    public init(session: any TerminalSession, appearance: TerminalAppearance = TerminalAppearance()) {
        self.session = session
        self.appearance = appearance
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }

    open func appearanceChanged() {}
    /// Paste with bracketed-paste handling.
    open func paste(_ text: String) {}
    open func copySelection() -> String? { nil }
}

/// SwiftUI wrapper.
public struct TerminalSurface: UIViewControllerRepresentable {
    public let session: any TerminalSession
    public var appearance: TerminalAppearance
    public var isAppShortcut: (TerminalKey) -> Bool
    public var onEvent: (SessionEvent) -> Void

    public init(
        session: any TerminalSession, appearance: TerminalAppearance = TerminalAppearance(),
        isAppShortcut: @escaping (TerminalKey) -> Bool = { _ in false }, onEvent: @escaping (SessionEvent) -> Void = { _ in }
    ) {
        self.session = session
        self.appearance = appearance
        self.isAppShortcut = isAppShortcut
        self.onEvent = onEvent
    }

    public func makeUIViewController(context: Context) -> TerminalViewController {
        let controller = TerminalViewController(session: session, appearance: appearance)
        controller.isAppShortcut = isAppShortcut
        controller.onEvent = onEvent
        return controller
    }

    public func updateUIViewController(_ controller: TerminalViewController, context: Context) {
        if controller.appearance != appearance { controller.appearance = appearance }
        controller.isAppShortcut = isAppShortcut
        controller.onEvent = onEvent
    }
}
#endif
