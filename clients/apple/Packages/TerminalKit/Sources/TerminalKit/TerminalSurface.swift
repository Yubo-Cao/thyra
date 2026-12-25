#if canImport(UIKit)
import SessionKit
import SwiftUI
import UIKit

public struct TerminalSurface: UIViewControllerRepresentable {
    public let session: any TerminalSession
    public var appearance: TerminalAppearance
    public var isAppShortcut: (TerminalKey) -> Bool
    public var onEvent: (SessionEvent) -> Void
    public var onOpenURL: (URL) -> Void = { UIApplication.shared.open($0) }
    public var onFontSizeChange: (Double) -> Void = { _ in }
    public var onScrollActivity: () -> Void = {}
    public var isFollowingPane = true
    public var hapticBell = false
    public var predictiveEchoMode: PredictiveEchoMode = .always
    public var measuredLinkRTTMs: Int? = nil
    public var accessoryKeys = AccessoryKey.defaults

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
        updateUIViewController(controller, context: context)
        return controller
    }

    public func updateUIViewController(_ controller: TerminalViewController, context: Context) {
        configure(controller)
    }

    /// Also used by hosts that retain a controller across SwiftUI navigation.
    public func configure(_ controller: TerminalViewController) {
        controller.isAppShortcut = isAppShortcut
        controller.onEvent = onEvent
        controller.onOpenURL = onOpenURL
        controller.onFontSizeChange = onFontSizeChange
        controller.onScrollActivity = onScrollActivity
        controller.hapticBell = hapticBell
        controller.predictiveEchoMode = predictiveEchoMode
        controller.measuredLinkRTTMs = measuredLinkRTTMs
        controller.accessoryKeys = accessoryKeys
        controller.replaceSession(session)
        controller.isFollowingPane = isFollowingPane
        controller.applySurfaceAppearance(appearance)
    }

    public static func dismantleUIViewController(_ controller: TerminalViewController, coordinator: ()) {
        controller.detach()
    }
}
#endif
