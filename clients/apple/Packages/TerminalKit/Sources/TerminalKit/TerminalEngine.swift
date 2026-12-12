import Foundation

/// The session's ordered, thread-safe output sink. UIKit never needs to parse VT
/// on its main actor. A replacement renderer can consume the same connection.
public protocol TerminalEngine: Sendable {
    func feed(byteArray: ArraySlice<UInt8>)
}

extension TerminalEngine {
    func resetScreen(repainting data: Data = Data()) {
        // CAN cancels a partial control string. RIS resets both buffers and
        // modes; ED 3 also clears saved lines in engines that retain them.
        // One parser transaction: a display tick must never see the blank buffer
        // between a reset and the replacement frame, even for large repaints.
        var bytes: [UInt8] = [0x18, 0x1b, 0x63, 0x1b, 0x5b, 0x33, 0x4a]
        bytes.append(contentsOf: data)
        feed(byteArray: bytes[...])
    }
}

#if canImport(UIKit)
import SwiftTerm

extension TerminalFeedSender: TerminalEngine {}
#endif
