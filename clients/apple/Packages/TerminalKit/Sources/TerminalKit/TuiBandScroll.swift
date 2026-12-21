import Foundation
import SwiftTerm

// A port of the web client's full-screen app glide (web/src/terminalSmoothScroll.ts:
// detectTuiScrollRegionShift and TuiRegionSmoothScroll). A full-screen app such
// as Claude Code scrolls its own band of rows between pinned chrome (the prompt
// box and footer) and redraws only after a round trip. Each redraw that moved
// the band by whole lines glides there from where the band was, instead of
// jumping, and a stream of redraws glides at the speed it arrives.

/// One scroll of a full-screen app's own scrolling band.
struct TuiScrollRegionShift: Equatable, Sendable {
    /// Inclusive first scrolling row.
    var regionTop: Int
    /// Inclusive last scrolling row.
    var regionBottom: Int
    /// Negative: scrolled into older history (the band's lines moved down and
    /// new lines entered at `regionTop`). Positive: scrolled toward newer
    /// content (lines moved up and entered at the bottom).
    var shiftLines: Int
}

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
            let hash = hasher.finalize()
            hashes.append(hash == 0 ? 1 : hash)
            nonBlank.append(shows)
        }
        self.init(hashes: hashes, nonBlank: nonBlank, columns: columns)
    }
}

enum TuiBand {
    static let minimumRegionRows = 6
    static let maximumShift = 18
    static let minimumNonBlankMatches = 3
    static let minimumNonBlankRatio = 0.55
    static let minimumTotalRatio = 0.5

    /// Finds a whole-line scroll inside the band of rows that changed between
    /// two screens while the rows above and below it stayed put. A nonzero
    /// `preferredSign` (the wheel's way: -1 into history, +1 toward newer
    /// content) accepts only shifts that way, so streaming output never
    /// reads as the scroll.
    static func detect(_ previous: TuiScreenDigest, _ current: TuiScreenDigest,
                       preferredSign: Int = 0) -> TuiScrollRegionShift? {
        detect(prevHashes: previous.hashes, currHashes: current.hashes, prevNonBlank: previous.nonBlank,
               currNonBlank: current.nonBlank, preferredSign: preferredSign)
    }

    static func detect(prevHashes: [Int], currHashes: [Int], prevNonBlank: [Bool], currNonBlank: [Bool],
                       preferredSign: Int = 0) -> TuiScrollRegionShift? {
        let rows = prevHashes.count
        guard rows >= 8, currHashes.count == rows, prevNonBlank.count == rows, currNonBlank.count == rows else { return nil }
        var regionBottom = rows - 1
        while regionBottom >= 0, currHashes[regionBottom] == prevHashes[regionBottom] { regionBottom -= 1 }
        guard regionBottom >= 0 else { return nil }
        var regionTop = 0
        while currHashes[regionTop] == prevHashes[regionTop] { regionTop += 1 }
        // A blank line that sits still is no evidence of pinned chrome:
        // paragraph gaps land on the band's edge rows in both frames of many
        // scrolls. Only nonblank rows pin, so the band keeps its bounds.
        func blank(_ row: Int) -> Bool { !currNonBlank[row] && !prevNonBlank[row] }
        while regionTop > 0, blank(regionTop - 1) { regionTop -= 1 }
        while regionBottom < rows - 1, blank(regionBottom + 1) { regionBottom += 1 }
        let height = regionBottom - regionTop + 1
        guard height >= minimumRegionRows else { return nil }

        let limit = min(maximumShift, height / 2)
        let sign = preferredSign.signum()
        var best: (shift: Int, nonBlank: Int)?
        if limit >= 1 {
            for k in 1...limit {
                for shift in [-k, k] {
                    if sign != 0, shift.signum() != sign { continue }
                    let score = scoreShift(prevHashes: prevHashes, currHashes: currHashes, prevNonBlank: prevNonBlank,
                                           currNonBlank: currNonBlank, regionTop: regionTop,
                                           regionBottom: regionBottom, shift: shift)
                    // Ascending |shift|: a tie keeps the smaller one.
                    if score > (best?.nonBlank ?? 0) { best = (shift, score) }
                }
            }
        }
        guard let best else { return nil }

        // Check both ends of the overlap. A spinner can change above or below
        // the transcript in either direction. The incoming edge has no match
        // in the new frame, so check its corresponding row in the old frame.
        let k = abs(best.shift)
        let up = best.shift < 0
        func moved(_ row: Int) -> Bool {
            up ? prevHashes[row] == currHashes[row + k] : currHashes[row] == prevHashes[row + k]
        }
        while regionTop + k <= regionBottom, !moved(regionTop), !(up && blank(regionTop)) { regionTop += 1 }
        while regionBottom - k >= regionTop, !moved(regionBottom - k), !(!up && blank(regionBottom)) { regionBottom -= 1 }
        guard regionBottom - regionTop + 1 >= minimumRegionRows, regionTop + k <= regionBottom else { return nil }
        return TuiScrollRegionShift(regionTop: regionTop, regionBottom: regionBottom, shiftLines: best.shift)
    }

    /// Nonblank rows `shift` explains, or 0 when the match is not convincing.
    private static func scoreShift(prevHashes: [Int], currHashes: [Int], prevNonBlank: [Bool], currNonBlank: [Bool],
                                   regionTop: Int, regionBottom: Int, shift: Int) -> Int {
        let k = abs(shift)
        // Scrolled up, curr[r] shows prev[r - k]; scrolled down, prev[r + k].
        let first = shift < 0 ? regionTop + k : regionTop
        let last = shift < 0 ? regionBottom : regionBottom - k
        let overlap = last - first + 1
        guard overlap > 0 else { return 0 }
        var totalMatches = 0, nonBlankOverlap = 0, nonBlankMatches = 0
        var distinct = Set<Int>()
        for row in first...last {
            let source = row + (shift < 0 ? -k : k)
            let same = currHashes[row] == prevHashes[source]
            if same { totalMatches += 1 }
            if !currNonBlank[row] && !prevNonBlank[source] { continue }
            nonBlankOverlap += 1
            if same && currNonBlank[row] && prevNonBlank[source] {
                nonBlankMatches += 1
                if distinct.count < 2 { distinct.insert(currHashes[row]) }
            }
        }
        // Repeated identical rows (a box border) alone never make a scroll.
        guard nonBlankMatches >= minimumNonBlankMatches, distinct.count >= 2,
              Double(nonBlankMatches) >= Double(nonBlankOverlap) * minimumNonBlankRatio,
              Double(totalMatches) >= Double(overlap) * minimumTotalRatio else { return 0 }
        return nonBlankMatches
    }
}

/// The cadence-locked glide the web client shares between the wheel and
/// full-screen app scrolls. Redraws 12–260 ms apart form one stream: it
/// cruises at their arrival rate, nudged by how far behind it is.
enum GlideMotion {
    static let cadenceMinimumMs = 12.0
    static let cadenceMaximumMs = 260.0
    static let cadenceAlpha = 0.35
    /// A stream ends once nothing arrived for this many average intervals.
    static let cadenceStopFactor = 1.45
    static let velocityTauMs = 18.0
    static let singleTauMs = 55.0
    static let stopTauMs = 48.0
    static let brakeIntervals = 0.35
    static let minimumSpeed = 0.06
    static let substepMs = 1000.0 / 240
    static let minimumStepMs = 1.0
    static let maximumStepMs = 50.0

    struct Stream {
        /// Whether redraws keep coming (one landed within the stop window).
        var live: Bool
        /// Whether a stream ran and stopped; else the scroll was isolated.
        var stopped: Bool
        var rate: Double
        var intervalMs: Double
        var minimumBuffer: Double
    }

    /// The next speed (px/ms) with `remaining` px left after `dt` ms at
    /// `speed`. A live stream cruises at its arrival rate; a stream that
    /// stopped eases into its target; an isolated scroll eases out. Never
    /// faster than the speed it could stop from in time.
    static func nextSpeed(_ speed: Double, remaining: Double, dt: Double, stream: Stream, startFactor: Double) -> Double {
        let brake = stream.live ? brakeIntervals * stream.intervalMs : stream.stopped ? stopTauMs : singleTauMs
        let cap = max(minimumSpeed, remaining / brake)
        var desired = cap
        if stream.live {
            let expected = max(stream.minimumBuffer, stream.rate * stream.intervalMs)
            let ratio = min(2, max(0.7, remaining / expected))
            desired = stream.rate * (0.85 + 0.15 * ratio)
        } else if stream.stopped {
            desired = min(max(speed, minimumSpeed), cap)
        }
        let next = speed == 0 ? desired * startFactor : speed + (desired - speed) * (1 - exp(-dt / velocityTauMs))
        return min(next, cap)
    }

    /// Splits `dt` into equal slices no longer than a 240 Hz frame.
    static func slices(_ dt: Double) -> (count: Int, sliceMs: Double) {
        let count = max(1, Int((dt / substepMs - 1e-9).rounded(.up)))
        return (count, dt / Double(count))
    }

    static func blend(_ average: Double, _ sample: Double) -> Double {
        average == 0 ? sample : average + (sample - average) * cadenceAlpha
    }
}

/// Combines high-frequency arrivals into one rate sample.
struct ScrollCadence {
    private var start = -Double.infinity
    private var distance = 0.0

    enum Sample: Equatable { case restarted, pending, rate(elapsed: Double, pxPerMs: Double) }

    mutating func sample(_ now: Double, pixels: Double, restart: Bool) -> Sample {
        let elapsed = now - start
        if restart || elapsed > GlideMotion.cadenceMaximumMs || elapsed < 0 {
            start = now
            distance = 0
            return .restarted
        }
        distance += pixels
        guard elapsed >= GlideMotion.cadenceMinimumMs else { return .pending }
        let rate = distance / elapsed
        start = now
        distance = 0
        return .rate(elapsed: elapsed, pxPerMs: rate)
    }
}

/// Glides a full-screen app's scrolled band to its new rows. The band is
/// drawn shifted by `offset` px (positive moves it down), starting where the
/// previous frame showed its lines and gliding to 0. `exiting` are the lines
/// the scroll pushed out, drawn just above the band (positive offset) or just
/// below it (negative), top to bottom, so the band never shows a gap.
struct TuiRegionGlide<Row> {
    static var snapEpsilon: Double { 0.35 }
    static var maximumGlideLines: Int { 12 }
    static var defaultIntervalMs: Double { 80 }
    static var minimumIntervalMs: Double { 24 }
    static var maximumIntervalMs: Double { 180 }
    static var minimumRate: Double { 0.12 }
    static var maximumRate: Double { 8 }
    static var minimumBuffer: Double { 18 }
    static var startSpeedFactor: Double { 0.7 }
    /// How far a continuing scroll's band edges may move and still glide on.
    static var bandSlackRows: Int { 2 }

    private(set) var regionTop = 0
    private(set) var regionBottom = -1
    private(set) var offset = 0.0
    private(set) var active = false
    private(set) var lastTime = 0.0
    private(set) var exiting: [Row] = []
    private var speed = 0.0
    private var arrivalRate = 0.0
    private var averageInterval = defaultIntervalMs
    private var hasStream = false
    private var lastShift = -Double.infinity
    private var cadence = ScrollCadence()

    init() {}

    /// The band a shift glides: while a same-way glide goes on, its
    /// established band, so an edge row that matched by chance in one frame
    /// never restarts it. Exited rows are taken at these bounds.
    func band(for shift: TuiScrollRegionShift) -> TuiScrollRegionShift {
        continues(shift) ? TuiScrollRegionShift(regionTop: regionTop, regionBottom: regionBottom,
                                                shiftLines: shift.shiftLines) : shift
    }

    private func continues(_ shift: TuiScrollRegionShift) -> Bool {
        active && offset != 0 && (offset < 0) == (shift.shiftLines < 0)
            && abs(regionTop - shift.regionTop) <= Self.bandSlackRows
            && abs(regionBottom - shift.regionBottom) <= Self.bandSlackRows
    }

    /// Absorbs a scroll the app just drew. `exited` are the previous frame's
    /// rows that left the band `band(for: detected)`, top to bottom.
    mutating func shifted(_ detected: TuiScrollRegionShift, cellHeight: Double, exited: [Row], now: Double) {
        let shift = band(for: detected)
        let k = abs(shift.shiftLines)
        let height = shift.regionBottom - shift.regionTop + 1
        guard k != 0, height > 0, cellHeight.isFinite, cellHeight > 0 else { return }
        let continuing = continues(detected)
        if continuing {
            // Glide up to this frame first, so the scroll never pauses for it.
            let elapsed = now - lastTime
            if elapsed.isFinite, elapsed > 0 { glide(from: lastTime, dt: min(elapsed, GlideMotion.maximumStepMs)) }
        } else {
            offset = 0
            exiting = []
            speed = 0
        }
        switch cadence.sample(now, pixels: Double(k) * cellHeight, restart: !continuing) {
        case .restarted:
            hasStream = false
            arrivalRate = 0
            averageInterval = Self.defaultIntervalMs
        case .pending: break
        case .rate(let elapsed, let rate):
            averageInterval = min(Self.maximumIntervalMs, max(Self.minimumIntervalMs,
                averageInterval + (elapsed - averageInterval) * GlideMotion.cadenceAlpha))
            arrivalRate = min(Self.maximumRate, max(Self.minimumRate, GlideMotion.blend(arrivalRate, rate)))
            hasStream = true
        }
        lastShift = now
        regionTop = shift.regionTop
        regionBottom = shift.regionBottom
        let maximum = Double(min(height, Self.maximumGlideLines)) * cellHeight
        offset = min(maximum, max(-maximum, offset + Double(shift.shiftLines) * cellHeight))
        // Lines that left earlier lie farther out than the ones leaving now.
        exiting = shift.shiftLines > 0 ? exiting + exited : exited + exiting
        let keep = Int((abs(offset) / cellHeight).rounded(.up))
        if exiting.count > keep {
            exiting = shift.shiftLines > 0 ? Array(exiting.suffix(keep)) : Array(exiting.prefix(keep))
        }
        lastTime = now
        active = offset != 0
        if !active { reset() }
    }

    /// Moves the band by `px` without a new scroll: rows a speculative
    /// translation already showed before the redraw landed.
    mutating func absorb(_ px: Double) {
        guard active, px.isFinite else { return }
        let next = offset + px
        // Never past the redraw: the leaving rows lie on one side only.
        if abs(next) < Self.snapEpsilon || (next < 0) != (offset < 0) { reset() } else { offset = next }
    }

    /// Glides the offset toward 0; returns whether the glide goes on.
    mutating func tick(_ now: Double) -> Bool {
        guard active else { return false }
        let elapsed = now - lastTime
        let from = lastTime
        lastTime = now
        let dt = min(GlideMotion.maximumStepMs, max(GlideMotion.minimumStepMs, elapsed.isFinite ? elapsed : 0))
        glide(from: from, dt: dt)
        if abs(offset) < Self.snapEpsilon {
            reset()
            return false
        }
        return true
    }

    mutating func reset() {
        regionTop = 0
        regionBottom = -1
        offset = 0
        active = false
        exiting = []
        speed = 0
        arrivalRate = 0
        averageInterval = Self.defaultIntervalMs
        hasStream = false
        lastShift = -.infinity
    }

    /// Moves the offset `dt` ms from `from` toward 0, never past it.
    private mutating func glide(from: Double, dt: Double) {
        let (count, sliceMs) = GlideMotion.slices(dt)
        for slice in 1...count {
            let remaining = abs(offset)
            if remaining < Self.snapEpsilon { return }
            let sinceShift = from + Double(slice) * sliceMs - lastShift
            let live = hasStream && sinceShift <= averageInterval * GlideMotion.cadenceStopFactor
            speed = GlideMotion.nextSpeed(speed, remaining: remaining, dt: sliceMs,
                stream: .init(live: live, stopped: hasStream && !live, rate: arrivalRate,
                              intervalMs: averageInterval, minimumBuffer: Self.minimumBuffer),
                startFactor: Self.startSpeedFactor)
            offset -= (offset < 0 ? -1 : 1) * min(remaining, speed * sliceMs)
        }
    }
}
