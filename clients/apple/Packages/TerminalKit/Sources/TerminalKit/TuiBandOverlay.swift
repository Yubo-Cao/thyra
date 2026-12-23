#if canImport(UIKit)
import SwiftTerm
import UIKit

/// Rows of an older screen that a full-screen app's scroll pushed out of its
/// band: a snapshot of just those rows. Each exiting row refers to one.
@MainActor
final class TuiExitStrip: UIView {
    let shot: UIView
    let rows: Int

    init(shot: UIView, rows: Int) {
        self.shot = shot
        self.rows = rows
        super.init(frame: .zero)
        clipsToBounds = true
        isUserInteractionEnabled = false
        addSubview(shot)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
}

struct TuiExitRow {
    let strip: TuiExitStrip
    let index: Int
}

/// Covers the grid during a full-screen app's scroll. The base is the last
/// screen the engine drew. The band is the same screen shifted, clipped to
/// the app's scrolling rows, with the rows that left it alongside. Every
/// piece is a snapshot of the engine's own pixels and the engine keeps
/// drawing beneath, so removing the cover never changes the picture.
@MainActor
final class TuiBandOverlay: UIView {
    private(set) var base: UIView?
    private let band = UIView()
    private(set) var bandShot: UIView?
    private var strips: [TuiExitStrip] = []
    private let gaps = [UIView(), UIView()]

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        accessibilityElementsHidden = true
        clipsToBounds = true
        band.clipsToBounds = true
        band.isHidden = true
        addSubview(band)
        for gap in gaps { band.addSubview(gap) }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Shows `shot` as the whole screen and returns the base it replaces.
    @discardableResult
    func replaceBase(_ shot: UIView) -> UIView? {
        let old = base
        old?.removeFromSuperview()
        shot.frame = bounds
        shot.isUserInteractionEnabled = false
        insertSubview(shot, belowSubview: band)
        base = shot
        return old
    }

    func replaceBand(_ shot: UIView) {
        bandShot?.removeFromSuperview()
        shot.isUserInteractionEnabled = false
        band.insertSubview(shot, at: 0)
        bandShot = shot
    }

    func hideBand() {
        band.isHidden = true
        strips.forEach { $0.removeFromSuperview() }
        strips.removeAll()
    }

    func clearBand() {
        hideBand()
        bandShot?.removeFromSuperview()
        bandShot = nil
    }

    /// Lays out the band's rows shifted by `offset` points (positive moves
    /// them down). `exiting` lie above the rows when `exitAbove`, else below,
    /// top to bottom, `skipped` rows away from them. Any other uncovered strip
    /// is blank: rows a scroll will bring in are not drawn yet.
    func layoutBand(top: Int, bottom: Int, cell: CGFloat, offset: CGFloat, exiting: [TuiExitRow], skipped: Int = 0,
                    exitAbove: Bool, background: UIColor) {
        base?.frame = bounds
        guard bottom >= top, cell > 0, let bandShot else { hideBand(); return }
        band.isHidden = false
        band.backgroundColor = background
        let height = CGFloat(bottom - top + 1) * cell
        band.frame = CGRect(x: 0, y: CGFloat(top) * cell, width: bounds.width, height: height)
        bandShot.frame = CGRect(x: 0, y: offset, width: bounds.width, height: height)
        var placed: [ObjectIdentifier: (strip: TuiExitStrip, low: Int, high: Int, y: CGFloat)] = [:]
        let count = exiting.count
        for (i, row) in exiting.enumerated() {
            let y = exitAbove ? offset - CGFloat(skipped + count - i) * cell
                : height + offset + CGFloat(skipped + i) * cell
            let key = ObjectIdentifier(row.strip)
            if let entry = placed[key] {
                placed[key] = (entry.strip, min(entry.low, row.index), max(entry.high, row.index),
                               row.index < entry.low ? y : entry.y)
            } else {
                placed[key] = (row.strip, row.index, row.index, y)
            }
        }
        for strip in strips where placed[ObjectIdentifier(strip)] == nil { strip.removeFromSuperview() }
        strips = placed.values.map(\.strip)
        for entry in placed.values {
            let strip = entry.strip
            if strip.superview !== band { band.insertSubview(strip, belowSubview: gaps[0]) }
            strip.frame = CGRect(x: 0, y: entry.y, width: bounds.width, height: CGFloat(entry.high - entry.low + 1) * cell)
            strip.shot.frame = CGRect(x: 0, y: -CGFloat(entry.low) * cell,
                                      width: bounds.width, height: CGFloat(strip.rows) * cell)
        }
        // Blank what neither the rows nor the leaving rows cover.
        let covered = CGFloat(skipped + count) * cell
        let topEdge = exitAbove ? offset - covered : offset
        let bottomEdge = exitAbove ? height + offset : height + offset + covered
        gaps[0].backgroundColor = background
        gaps[1].backgroundColor = background
        gaps[0].frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, topEdge))
        gaps[1].frame = CGRect(x: 0, y: min(height, bottomEdge), width: bounds.width, height: max(0, height - bottomEdge))
    }
}

#if DEBUG
/// Full-screen app scrolls observed by the UI tests.
@MainActor public enum TerminalDiagnostics {
    public static var bandShifts = 0
    /// Grids currently covered by a full-screen app's scroll.
    public static var bandCovers = 0
    /// Frames that showed a row nobody has drawn yet.
    public static var blankFrames = 0
    /// Rows remembered around the app's screen, and how many of them have pixels.
    public static var seenRows = 0, drawnRows = 0
}
#endif

/// Remembers the rows that leave the band, on both sides of it and from one
/// gesture to the next, so a scroll back over them needs no answer from the
/// app. The gesture clock owns both presentation and wheel dispatch.
@MainActor
final class TuiBandScroller {
    private unowned let grid: TerminalGridView
    private var overlay: TuiBandOverlay?
    private var previous: TuiScreenDigest?
    private var content: TerminalContentSnapshot?
    private var region: ClosedRange<Int>?
    /// A prompt box only suggests the band. The first shift measures it.
    private var measured = false
    /// Rows to remember on each side, and how many of them keep their pixels.
    private static let keep = 2000, near = 100
    private var transcript: TuiTranscript?
    private var transcriptLook: (font: UIFont, size: CGSize)?
    private var frameDue = false
    private var steady = SteadyScreen()
    /// Display ticks since the screen last changed. Its pixels can reach the
    /// display that much later than its cells, so only a settled screen's
    /// pixels are known to be of the rows the cells say.
    private var age = 0
    private static let settled = 2
    private var follower: ScrollFollower?
    private var seen: [Int: TuiSeenRow] = [:]
    /// The rows that have pixels.
    private var drawn: Set<Int> = []
    private var nextID = 0
    private var rowsPerWheel = 1
    /// Where the last gesture found no more rows. If wrong, it costs part of one.
    private var end = 0

    init(grid: TerminalGridView) { self.grid = grid }

    var active: Bool { follower != nil }
    var velocity: Double { follower?.velocity ?? 0 }
    func touch(now: Double) { follower?.touch(now: now) }
    func release(velocity: Double, now: Double) { follower?.release(velocity: velocity, now: now) }

    func drag(_ rows: Double, now: Double, rowHeight: CGFloat) -> Bool {
        if follower == nil {
            guard TerminalCore.bridge != nil else { return false }
            begin()
            let around = recall()
            // Rows known past an end mean that the text has grown there.
            if !(end < 0 ? around.below : around.above).isEmpty { end = 0 }
            follower = ScrollFollower(height: region?.count ?? grid.terminalDimensions.rows, rowHeight: rowHeight,
                scale: grid.traitCollection.displayScale, now: now, roundTripMs: grid.host?.measuredLinkRTTMs,
                rowsPerWheel: rowsPerWheel, end: end, keep: Self.keep, above: around.above, below: around.below)
            guard follower != nil else { finish(); return false }
        }
        follower?.drag(rows, now: now)
        return true
    }

    func frameChanged() { frameDue = overlay != nil }

    func reset() {
        rowsPerWheel = 1
        finish()
    }

    /// The pane, its size or its look changed: nothing seen applies any more.
    func forget() {
        reset()
        transcript = nil
        end = 0
    }

    private func finish() {
        if let follower, let previous, let content, let region, measured {
            let rows = follower.rows()
            transcriptLook = (grid.font, grid.bounds.size)
            transcript = TuiTranscript(columns: previous.columns, band: region,
                                       rows: region.map { TuiSeenRow(content.rows[$0], hash: previous.hashes[$0], nonBlank: previous.nonBlank[$0]) },
                                       above: rows.above.compactMap { seen[$0] }, below: rows.below.compactMap { seen[$0] })
        }
        follower = nil
        seen.removeAll()
        drawn.removeAll()
        nextID = 0
        previous = nil
        content = nil
        measured = false
        age = 0
        frameDue = false
        steady = SteadyScreen()
        region = nil
        #if DEBUG
        if overlay != nil { TerminalDiagnostics.bandCovers -= 1 }
        #endif
        overlay?.removeFromSuperview()
        overlay = nil
    }

    private var cellHeight: CGFloat {
        let rows = grid.terminalDimensions.rows
        return rows > 0 ? grid.bounds.height / CGFloat(rows) : 0
    }

    private func screen() -> (digest: TuiScreenDigest, content: TerminalContentSnapshot)? {
        guard let snapshot = grid.terminalContentSnapshot(region: .viewport),
              snapshot.rows.count == snapshot.dimensions.rows else { return nil }
        return (TuiScreenDigest(rows: snapshot.rows, columns: snapshot.dimensions.cols), snapshot)
    }

    private func snapshotBand(_ band: ClosedRange<Int>) -> UIView? {
        grid.resizableSnapshotView(from: rect(band.lowerBound, band.count), afterScreenUpdates: false, withCapInsets: .zero)
    }

    private func rect(_ start: Int, _ length: Int) -> CGRect {
        let cell = cellHeight
        return CGRect(x: 0, y: CGFloat(start) * cell, width: grid.bounds.width, height: CGFloat(length) * cell)
    }

    private func begin() {
        guard let viewport = grid.host?.viewport, grid.window != nil, grid.bounds.width > 0, cellHeight > 0,
              let (digest, content) = screen(), let shot = grid.snapshotView(afterScreenUpdates: false) else { return }
        let overlay = TuiBandOverlay(frame: grid.frame)
        overlay.replaceBase(shot)
        viewport.hostOverlay(overlay, above: grid)
        self.overlay = overlay
        #if DEBUG
        TerminalDiagnostics.bandCovers += 1
        #endif
        previous = digest
        self.content = content
        // A recognized prompt gives the bottom edge even before the first reply.
        let box = PromptBoxDetector.detect(rows: content.rows.map(\.text), cursorRow: content.cursorRow - content.liveTopRow,
                                           cursorCol: content.cursorColumn, columns: digest.columns)
        if let box, box.boxTop > 0 { region = 0...(box.boxTop - 1) }
    }

    /// What was seen around the screen as it is now, by ID.
    private func recall() -> (above: [Int], below: [Int]) {
        defer { transcript = nil }
        if let transcript, let previous, transcriptLook?.font == grid.font, transcriptLook?.size == grid.bounds.size,
           let around = transcript.around(previous) {
            region = transcript.band
            measured = true
            if let shot = snapshotBand(transcript.band) { overlay?.replaceBand(shot) }
            return (around.above.map(remember), around.below.map(remember))
        }
        if let region, let shot = snapshotBand(region) { overlay?.replaceBand(shot) }
        return ([], [])
    }

    private func remember(_ row: TuiSeenRow) -> Int {
        nextID += 1
        seen[nextID] = row
        if row.pixels != nil { drawn.insert(nextID) }
        return nextID
    }

    /// The engine's pixels of a remembered row, or its cells drawn again.
    private func drawnRow(_ id: Int) -> TuiExitRow? {
        guard let row = seen[id] else { return nil }
        if let pixels = row.pixels { return pixels }
        let pixels = TuiExitRow(strip: TuiExitStrip(shot: grid.rowView(row.runs, palette: content?.palette ?? []), rows: 1), index: 0)
        seen[id]?.pixels = pixels
        drawn.insert(id)
        return pixels
    }

    /// Far rows are drawn from their cells again when they return.
    private func releaseFarPixels() {
        guard let follower else { return }
        let rows = follower.rows(nearest: Self.near)
        let far = drawn.subtracting(rows.above + rows.below).subtracting(follower.showing)
        for id in far { seen[id]?.pixels = nil }
        drawn.subtract(far)
    }

    func frame(now: Double) -> Int {
        if frameDue {
            let next = screen()
            if next == nil || steady.accepts(next?.digest) {
                frameDue = false
                process(next, now)
            }
        } else if let overlay {
            age += 1
            if age == Self.settled, let shot = grid.snapshotView(afterScreenUpdates: false) {
                overlay.replaceBase(shot)
                if let region, overlay.bandShot != nil, let shot = snapshotBand(region) { overlay.replaceBand(shot) }
            }
        }
        guard let wheels = follower?.frame(now: now), let follower else { return 0 }
        rowsPerWheel = follower.rowsPerWheel
        end = follower.end
        if !follower.active { finish() }
        else if let overlay, let region, follower.offset != 0 {
            if overlay.frame != grid.frame { overlay.frame = grid.frame }
            let pixels = max(1, grid.traitCollection.displayScale)
            let offset = (CGFloat(follower.offset) * cellHeight * pixels).rounded() / pixels
            let above = offset > 0
            #if DEBUG
            let missing = Int(abs(follower.offset).rounded(.up)) - follower.skipped - follower.showing.count
            if missing > 0, follower.skipped < region.count { TerminalDiagnostics.blankFrames += 1 }
            TerminalDiagnostics.seenRows = seen.count
            TerminalDiagnostics.drawnRows = drawn.count
            #endif
            overlay.layoutBand(top: region.lowerBound, bottom: region.upperBound, cell: cellHeight, offset: offset,
                               exiting: follower.showing.compactMap(drawnRow), skipped: follower.skipped,
                               exitAbove: above,
                               background: grid.nativeBackgroundColor)
        } else { overlay?.hideBand() }
        return wheels
    }

    private func process(_ screen: (digest: TuiScreenDigest, content: TerminalContentSnapshot)?, _ now: Double) {
        guard let overlay, let previous, let content, let (current, next) = screen, let follower,
              current.rows == previous.rows, current.columns == previous.columns,
              let shot = grid.snapshotView(afterScreenUpdates: false) else { reset(); return }
        let settled = age >= Self.settled
        defer {
            age = 0
            self.previous = current
            self.content = next
            overlay.replaceBase(shot)
        }
        guard previous != current else { return }
        let change = follower.inFlight ? follower.change(previous, current, region: region) : .unchanged
        if case .shift(var band, let shift) = change {
            // A paragraph gap can hide an edge for one frame.
            if measured, let region, abs(region.lowerBound - band.lowerBound) <= 2,
               abs(region.upperBound - band.upperBound) <= 2 { band = region }
            let count = abs(shift)
            let first = shift < 0 ? band.upperBound - count + 1 : band.lowerBound
            if let bandShot = snapshotBand(band) {
                let piece = settled ? overlay.base?.resizableSnapshotView(from: rect(first, count),
                                                                          afterScreenUpdates: false, withCapInsets: .zero) : nil
                let strip = piece.map { TuiExitStrip(shot: $0, rows: count) }
                let exited = (0..<count).map { index in
                    let row = first + index
                    var left = TuiSeenRow(content.rows[row], hash: previous.hashes[row], nonBlank: previous.nonBlank[row])
                    left.pixels = strip.map { TuiExitRow(strip: $0, index: index) }
                    return remember(left)
                }
                follower.redraw(-shift, exited: exited, height: band.count, now: now)
                region = band
                measured = true
                releaseFarPixels()
                overlay.replaceBand(bandShot)
                #if DEBUG
                TerminalDiagnostics.bandShifts += 1
                #endif
                return
            }
        } else {
            if follower.inFlight {
                guard change == .lost else { return }
            } else {
                guard measured, let region else { return }
                let ink = region.filter { previous.nonBlank[$0] || current.nonBlank[$0] }
                let same = ink.count { previous.hashes[$0] == current.hashes[$0] }
                guard same < ink.count else { return }
                // A line that changes in place leaves the rest where it was.
                if same * 5 >= ink.count * 4 {
                    if let shot = snapshotBand(region) { overlay.replaceBand(shot) }
                    return
                }
            }
        }
        follower.lostOverlap(now: now)
        seen.removeAll()
        drawn.removeAll()
        region = nil
        measured = false
        overlay.clearBand()
    }
}
#endif
