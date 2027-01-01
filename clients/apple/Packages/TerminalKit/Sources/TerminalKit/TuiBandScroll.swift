import Foundation
import SwiftTerm

/// Row identities of one drawn screen: equal hashes are equal rows.
struct TuiScreenDigest: Equatable, Sendable {
    var hashes: [Int]
    /// Whether a row shows any character.
    var nonBlank: [Bool]
    var columns: Int
    /// The row a label floats over (see `floatingRow` in termglide). It stays
    /// where it is, so the band ends above it.
    private(set) var floating: Int?
    var rows: Int { hashes.count }

    init(hashes: [Int], nonBlank: [Bool], columns: Int) {
        self.hashes = hashes
        self.nonBlank = nonBlank
        self.columns = columns
    }

    @MainActor mutating func pin(_ rows: [TerminalContentRowSnapshot]) {
        guard let row = TerminalCore.bridge?.call("floating", [rows.map(\.text)])?.toInt32(), hashes.indices.contains(Int(row))
        else { return }
        floating = Int(row)
        // `FLOATING_ROW`: the same whatever text the label lies on.
        hashes[Int(row)] = 2
    }

    /// `band` without a label near its end.
    func clear(_ band: ClosedRange<Int>) -> ClosedRange<Int> {
        guard let floating, floating > band.lowerBound, band.contains(floating), band.upperBound - floating <= 2 else { return band }
        return band.lowerBound...(floating - 1)
    }
}

extension TuiScreenDigest {
    /// Hashes each row's text, whatever its colors: programs restyle rows
    /// while they scroll, as Claude Code does under a pointer.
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
                shows = shows || !cell.isBlank && cell.text != " "
            }
            // Never 0, so a missing row cannot match a present one.
            let hash = hasher.finalize() & ((1 << 53) - 1)
            hashes.append(hash == 0 ? 1 : hash)
            nonBlank.append(shows)
        }
        self.init(hashes: hashes, nonBlank: nonBlank, columns: columns)
    }
}

/// A screen can be read while the app is still writing it: new rows above, old
/// ones below. That matches no scroll and would drop every remembered row, so a
/// screen counts once it has stayed the same for a while. That is a time and not
/// a number of display ticks, which are half as long at 120 Hz.
struct SteadyScreen {
    private static let still = 0.012
    /// Seconds to wait at most, for an app that never stops writing.
    private static let limit = 0.06
    private var last: TuiScreenDigest?
    private var start: Double?, since = 0.0

    mutating func accepts(_ screen: TuiScreenDigest?, now: Double) -> Bool {
        let first = start ?? now
        if start != nil, now - first >= Self.limit || screen == last && now - since >= Self.still {
            self = SteadyScreen()
            return true
        }
        if start == nil || screen != last { since = now }
        start = first
        last = screen
        return false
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
    private(set) var active = true, inFlight = false, acceptsRedraw = false
    private var failed = false
    /// The remembered rows that show, above the app's when the offset is
    /// positive, else below, with `skipped` more between them and the app's.
    private(set) var showing: [Int] = [], skipped = 0
    /// The way (1 older, -1 newer) the app has stopped answering, or 0.
    private(set) var end: Int
    /// Original monotonic timestamp (in seconds) when `end` was recorded, if any.
    private(set) var endAt: Double?

    init?(height: Int, rowHeight: Double, scale: Double, now: Double, roundTripMs: Int?, rowsPerWheel: Int,
          end: Int = 0, keep: Int = 0, above: [Int] = [], below: [Int] = [], endAt: Double? = nil) {
        let endAtArg: Any = endAt.map { $0 * 1000 } ?? NSNull()
        guard let core = TerminalCore.bridge,
              let follower = core.make("follower", [height, rowHeight, scale, now * 1000, roundTripMs ?? 60, rowsPerWheel, end,
                                                keep, above, below, endAtArg],
                methods: ["touch", "drag", "release", "redraw", "cover", "lostOverlap", "acceptsRedraw", "redrawWaitMs", "endAt", "frame", "rows"]) else { return nil }
        self.core = core
        self.follower = follower
        self.end = end
        self.endAt = end != 0 ? endAt : nil
    }

    func touch(now: Double) { follower.call("touch", [now * 1000]) }
    func drag(_ rows: Double, now: Double) { follower.call("drag", [rows, now * 1000]) }
    func release(velocity: Double, now: Double) { follower.call("release", [velocity, now * 1000]) }
    func redraw(_ rows: Int, exited: [Int], height: Int, now: Double) {
        follower.call("redraw", [rows, exited, height, now * 1000])
        syncEndState()
    }
    /// The app covered its last rows with a label.
    func cover(_ rows: [Int]) { follower.call("cover", [rows]) }
    /// Remembered rows, the nearest `count` on each side or all.
    func rows(nearest count: Int? = nil) -> (above: [Int], below: [Int]) {
        guard let a = follower.call("rows", count.map { [$0] } ?? [])?.toArray() as? [[Int]], a.count == 2 else { return ([], []) }
        return (a[0], a[1])
    }
    func lostOverlap(now: Double) { follower.call("lostOverlap", [now * 1000]) }
    func acceptsRedraw(now: Double) -> Bool {
        guard !failed else { return false }
        if let flag = follower.call("acceptsRedraw", [now * 1000])?.toInt32() {
            return flag == 1
        }
        return acceptsRedraw || inFlight
    }
    func redrawWaitMs(now: Double) -> Double {
        guard !failed else { return 0 }
        if let ms = (follower.call("redrawWaitMs", [now * 1000])?.toObject() as? NSNumber)?.doubleValue,
           ms.isFinite {
            return max(0, ms)
        }
        return acceptsRedraw(now: now) ? 5000 : 0
    }

    private func syncEndState() {
        guard !failed else { return }
        if let raw = (follower.call("endAt", [])?.toObject() as? NSNumber)?.doubleValue {
            if raw >= 0 {
                endAt = raw / 1000.0
            } else {
                end = 0
                endAt = nil
            }
        }
    }

    func change(_ previous: TuiScreenDigest, _ current: TuiScreenDigest, region: ClosedRange<Int>?) -> BandChange {
        let bounds = region.map { [$0.lowerBound, $0.upperBound] } ?? []
        guard let a = core.call("band", [[previous.hashes, previous.nonBlank] as [Any],
            [current.hashes, current.nonBlank] as [Any], sign, expected, bounds])?.toArray() as? [Int] else {
            failed = true
            return .lost
        }
        if a.count == 3, a[0] >= 0, a[0] <= a[1], a[1] < current.rows { return .shift(a[0]...a[1], a[2]) }
        return a.isEmpty ? .unchanged : .lost
    }

    func frame(now: Double, rttMs: Int? = nil, readAhead: Bool = false) -> Int {
        let link: Any = rttMs.map { $0 as Any } ?? NSNull()
        guard !failed, let a = follower.call("frame", [now * 1000, link, readAhead ? 1 : 0])?.toArray(), a.count >= 14,
              let wheels = a[0] as? Int, let offset = a[2] as? Double, let step = a[4] as? Int,
              let velocity = a[7] as? Double, let sign = a[8] as? Int, let expected = a[9] as? Int,
              let skipped = a[10] as? Int, let showing = a[11] as? [Int],
              let end = a[13] as? Int else { failed = true; active = false; return 0 }
        self.offset = offset
        rowsPerWheel = step
        active = a[5] as? Int == 1
        self.velocity = velocity
        self.sign = sign
        self.expected = expected
        self.skipped = skipped
        self.showing = showing
        self.end = end
        inFlight = a[12] as? Int == 1
        acceptsRedraw = a.count > 14 ? (a[14] as? Int == 1) : inFlight
        if a.count > 15, let rawEndAt = (a[15] as? NSNumber)?.doubleValue, rawEndAt >= 0 {
            self.endAt = rawEndAt / 1000.0
        } else {
            self.endAt = nil
        }
        return wheels
    }
}

/// One row of a full-screen app: what it takes to draw it, and the drawing.
struct TuiSeenRow {
    let hash: Int
    let nonBlank: Bool
    let runs: [TerminalEcho.Overlay.Run]
    #if canImport(UIKit)
    var picture: TuiPicture?
    #endif

    init(_ row: TerminalContentRowSnapshot, hash: Int, nonBlank: Bool) {
        self.hash = hash
        self.nonBlank = nonBlank
        // Preserve rows whose cells carry a visible background or inverse fill
        // even when they hold no text, while keeping `nonBlank` purely textual
        // so uniform colored spacer rows cannot false-match in band detection.
        let hasVisiblePaint = nonBlank || row.cells.contains {
            $0.attribute.bg != .defaultColor || $0.attribute.style.contains(.inverse)
        }
        runs = hasVisiblePaint ? TerminalEcho.Overlay.runs(copying: row.cells[...], row: 0) : []
    }

    private init(hash: Int, nonBlank: Bool, runs: [TerminalEcho.Overlay.Run]) {
        self.hash = hash
        self.nonBlank = nonBlank
        self.runs = runs
    }

    /// Immutable cell/run copy with any UIKit snapshot stripped so cross-pane
    /// caches never retain or share `UIView` instances across windows.
    var detached: TuiSeenRow {
        TuiSeenRow(hash: hash, nonBlank: nonBlank, runs: runs)
    }
}

/// A transcript as far as it has been seen: the app's rows when a gesture
/// ended, with those above and below. The next gesture starts from it.
@MainActor
struct TuiTranscript {
    let columns: Int
    let band: ClosedRange<Int>
    let rows: [TuiSeenRow], above: [TuiSeenRow], below: [TuiSeenRow]

    var rowCount: Int { rows.count + above.count + below.count }

    /// Copy with all live UIKit views stripped for safe cross-pane/window caching.
    var detached: TuiTranscript {
        TuiTranscript(
            columns: columns,
            band: band,
            rows: rows.map(\.detached),
            above: above.map(\.detached),
            below: below.map(\.detached)
        )
    }

    /// What lies around the band on `screen`, which new output or another
    /// viewer may have moved, or nil if it is not in what was seen.
    func around(_ screen: TuiScreenDigest) -> (above: [TuiSeenRow], below: [TuiSeenRow])? {
        guard columns == screen.columns, band.upperBound < screen.rows else { return nil }
        let shown = screen.clear(band)
        let hashes = Array(screen.hashes[shown])
        if hashes == rows.map(\.hash) { return (above, below) }
        let text = above + rows + below
        guard let at = (TerminalCore.bridge?.call("locate", [
            [text.map(\.hash), text.map(\.nonBlank)] as [Any],
            [hashes, Array(screen.nonBlank[shown])] as [Any], above.count,
        ])?.toArray() as? [Int])?.first else { return nil }
        return (Array(text.prefix(max(0, at))), Array(text.dropFirst(at + hashes.count)))
    }
}
