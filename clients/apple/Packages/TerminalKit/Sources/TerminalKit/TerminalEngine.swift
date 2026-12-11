/// The session's ordered, thread-safe output sink. UIKit never needs to parse VT
/// on its main actor. A replacement renderer can consume the same connection.
public protocol TerminalEngine: Sendable {
    func feed(byteArray: ArraySlice<UInt8>)
}

extension TerminalEngine {
    func resetScreen() {
        // CAN cancels a partial control string. RIS resets both buffers and
        // modes; ED 3 also clears saved lines in engines that retain them.
        feed(byteArray: [0x18, 0x1b, 0x63, 0x1b, 0x5b, 0x33, 0x4a][...])
    }
}

#if canImport(UIKit)
import SwiftTerm

extension TerminalFeedSender: TerminalEngine {}
#endif
