import SwiftUI

struct WindowLayout: Equatable {
    var width: CGFloat = 0
    var height: CGFloat = 0
    var horizontal: UserInterfaceSizeClass?
    var vertical: UserInterfaceSizeClass?
    var phone = false

    var regular: Bool { horizontal == .regular && vertical == .regular }
    var cards: Bool { regular && width >= 600 }
    var margin: CGFloat { width >= 1000 ? 28 : 20 }
    var chromeExtras: Bool { regular }
    var canPinSidebar: Bool { regular && width >= 1100 }
    var singleFingerSwipe: Bool { phone || horizontal == .compact }

    func columns(minimum: CGFloat, spacing: CGFloat = 20) -> Int {
        max(1, Int((width - 2 * margin + spacing) / (minimum + spacing)))
    }
}

extension EnvironmentValues {
    @Entry var windowLayout = WindowLayout()
}

enum PaneBar {
    static let height: CGFloat = 54
    static let tabsHeight: CGFloat = 34
}

enum CardMetrics {
    static func aspect(pane: CGSize) -> CGFloat {
        guard pane.width > 0, pane.height > 0 else { return 1.12 }
        return min(1.6, max(0.75, pane.width / pane.height))
    }
}
