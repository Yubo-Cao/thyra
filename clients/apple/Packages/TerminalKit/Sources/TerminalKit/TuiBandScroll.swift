import Foundation
import SwiftTerm

/// Row identities of one drawn screen: equal hashes are equal rows.
struct TuiScreenDigest: Equatable, Sendable {
    var hashes: [Int]
    /// Whether a row shows anything: a character, a background or inverse.
    var nonBlank: [Bool]
    var columns: Int
    var rows: Int { hashes.count }
}

extension TuiScreenDigest {
    /// Hashes each row's text and attributes. A row is nonblank when it
    /// shows a character, a background or an inverse cell.
    init(rows snapshot: [TerminalContentRowSnapshot], columns: Int) {
        var hashes = [Int]()
        var nonBlank = [Bool]()
        hashes.reserveCapacity(snapshot.count)
        nonBlank.reserveCapacity(snapshot.count)
        for row in snapshot {
            var hasher = Hasher()
            var shows = false
            for cell in row.cells {
                hasher.combine(cell.text)
                hasher.combine(cell.width)
                hasher.combine(cell.attribute)
                if !shows {
                    let text = !cell.isBlank && cell.text != " "
                    let background = cell.attribute.bg != .defaultColor && cell.attribute.bg != .defaultInvertedColor
                    shows = text || background || cell.attribute.style.contains(.inverse)
                }
            }
            // Never 0, so a missing row cannot match a present one.
            let hash = hasher.finalize() & ((1 << 53) - 1)
            hashes.append(hash == 0 ? 1 : hash)
            nonBlank.append(shows)
        }
        self.init(hashes: hashes, nonBlank: nonBlank, columns: columns)
    }
}

enum BandChange: Equatable {
    case shift(ClosedRange<Int>, Int), lost, unchanged
}

@MainActor
final class ScrollFollower {
    private let core: CoreFunctions
    private let follower: CoreFunctions
    private var sign = 0, expected = 0
    private(set) var offset = 0.0, velocity = 0.0
    private(set) var rowsPerWheel = 1
    private(set) var active = true, inFlight = false
    private(set) var above: [Int] = [], below: [Int] = []

    init?(height: Int, rowHeight: Double, scale: Double, now: Double, roundTripMs: Int?, rowsPerWheel: Int) {
        guard let core = TerminalCore.bridge,
              let follower = core.make("follower", [height, rowHeight, scale, now * 1000, roundTripMs ?? 60, rowsPerWheel],
                methods: ["touch", "drag", "release", "redraw", "lostOverlap", "frame"]) else { return nil }
        self.core = core
        self.follower = follower
    }

    func touch(now: Double) { follower.call("touch", [now * 1000]) }
    func drag(_ rows: Double, now: Double) { follower.call("drag", [rows, now * 1000]) }
    func release(velocity: Double, now: Double) { follower.call("release", [velocity, now * 1000]) }
    func redraw(_ rows: Int, exited: [Int], height: Int, now: Double) {
        follower.call("redraw", [rows, exited, height, now * 1000])
    }
    func lostOverlap(now: Double) { follower.call("lostOverlap", [now * 1000]) }

    func change(_ previous: TuiScreenDigest, _ current: TuiScreenDigest, region: ClosedRange<Int>?) -> BandChange {
        let bounds = region.map { [$0.lowerBound, $0.upperBound] } ?? []
        guard let a = core.call("band", [[previous.hashes, previous.nonBlank] as [Any],
            [current.hashes, current.nonBlank] as [Any], sign, expected, bounds])?.toArray() as? [Int] else {
            active = false
            return .lost
        }
        if a.count == 3, a[0] >= 0, a[0] <= a[1], a[1] < current.rows { return .shift(a[0]...a[1], a[2]) }
        return a.isEmpty ? .unchanged : .lost
    }

    func frame(now: Double) -> Int {
        guard active, let a = follower.call("frame", [now * 1000])?.toArray(), a.count == 13,
              let wheels = a[0] as? Int, let offset = a[2] as? Double, let step = a[4] as? Int,
              let velocity = a[7] as? Double, let sign = a[8] as? Int, let expected = a[9] as? Int,
              let above = a[10] as? [Int], let below = a[11] as? [Int] else { active = false; return 0 }
        self.offset = offset
        rowsPerWheel = step
        active = a[5] as? Int == 1
        self.velocity = velocity
        self.sign = sign
        self.expected = expected
        self.above = above
        self.below = below
        inFlight = a[12] as? Int == 1
        return wheels
    }
}
