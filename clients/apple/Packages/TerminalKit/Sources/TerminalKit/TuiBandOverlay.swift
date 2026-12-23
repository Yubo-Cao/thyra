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
    /// them down). `exiting` lie just above the rows when `exitAbove`, else
    /// just below, top to bottom. Any other uncovered strip is blank: rows a
    /// scroll will bring in are not drawn yet.
    func layoutBand(top: Int, bottom: Int, cell: CGFloat, offset: CGFloat, exiting: [TuiExitRow], exitAbove: Bool,
                    background: UIColor) {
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
            let y = exitAbove ? offset - CGFloat(count - i) * cell : height + offset + CGFloat(i) * cell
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
        let covered = CGFloat(count) * cell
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
}
#endif

/// Snapshot only the rows that leave the band. The gesture clock owns
/// both presentation and wheel dispatch.
@MainActor
final class TuiBandScroller {
    private unowned let grid: TerminalGridView
    private var overlay: TuiBandOverlay?
    private var previous: TuiScreenDigest?
    private var region: ClosedRange<Int>?
    private var frameDue = false
    private var follower: ScrollFollower?
    private var exits: [Int: TuiExitRow] = [:]
    private var nextID = 0
    private var exitsChanged = false
    private var rowsPerWheel = 1

    init(grid: TerminalGridView) { self.grid = grid }

    var active: Bool { follower != nil }
    var velocity: Double { follower?.velocity ?? 0 }
    func touch(now: Double) { follower?.touch(now: now) }
    func release(velocity: Double, now: Double) { follower?.release(velocity: velocity, now: now) }

    func drag(_ rows: Double, now: Double, rowHeight: CGFloat) -> Bool {
        if follower == nil {
            follower = ScrollFollower(height: grid.terminalDimensions.rows, rowHeight: rowHeight,
                scale: grid.traitCollection.displayScale, now: now, roundTripMs: grid.host?.measuredLinkRTTMs,
                rowsPerWheel: rowsPerWheel)
            guard follower != nil else { return false }
            begin()
        }
        follower?.drag(rows, now: now)
        return true
    }

    func frameChanged() { frameDue = overlay != nil }

    func reset() {
        rowsPerWheel = 1
        finish()
    }

    private func finish() {
        follower = nil
        exits.removeAll()
        exitsChanged = false
        nextID = 0
        previous = nil
        frameDue = false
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

    private func digest() -> TuiScreenDigest? {
        guard let snapshot = grid.terminalContentSnapshot(region: .viewport),
              snapshot.rows.count == snapshot.dimensions.rows else { return nil }
        return TuiScreenDigest(rows: snapshot.rows, columns: snapshot.dimensions.cols)
    }

    private func begin() {
        guard let viewport = grid.host?.viewport, grid.window != nil, grid.bounds.width > 0, cellHeight > 0,
              let digest = digest(), let shot = grid.snapshotView(afterScreenUpdates: false) else { return }
        let overlay = TuiBandOverlay(frame: grid.frame)
        overlay.replaceBase(shot)
        viewport.hostOverlay(overlay, above: grid)
        self.overlay = overlay
        #if DEBUG
        TerminalDiagnostics.bandCovers += 1
        #endif
        previous = digest
    }

    func frame(now: Double) -> Int {
        if frameDue {
            frameDue = false
            process(now)
        }
        guard let wheels = follower?.frame(now: now), let follower else { return 0 }
        if exitsChanged {
            let retained = Set(follower.above + follower.below)
            exits = exits.filter { retained.contains($0.key) }
            exitsChanged = false
        }
        rowsPerWheel = follower.rowsPerWheel
        if !follower.active { finish() }
        else if let overlay, let region, follower.offset != 0 {
            if overlay.frame != grid.frame { overlay.frame = grid.frame }
            let pixels = max(1, grid.traitCollection.displayScale)
            let offset = (CGFloat(follower.offset) * cellHeight * pixels).rounded() / pixels
            let above = offset > 0
            overlay.layoutBand(top: region.lowerBound, bottom: region.upperBound, cell: cellHeight, offset: offset,
                               exiting: (above ? follower.above : follower.below).compactMap { exits[$0] },
                               exitAbove: above,
                               background: grid.nativeBackgroundColor)
        } else { overlay?.hideBand() }
        return wheels
    }

    private func process(_ now: Double) {
        guard let overlay, let previous, let current = digest(), let follower,
              current.rows == previous.rows, current.columns == previous.columns,
              let shot = grid.snapshotView(afterScreenUpdates: false) else { reset(); return }
        defer {
            self.previous = current
            overlay.replaceBase(shot)
        }
        guard previous != current else { return }
        let change = follower.inFlight ? follower.change(previous, current, region: region) : .unchanged
        if case .shift(var band, let shift) = change {
            // A paragraph gap can hide an edge for one frame.
            if let region, abs(region.lowerBound - band.lowerBound) <= 2,
               abs(region.upperBound - band.upperBound) <= 2 { band = region }
            let count = abs(shift)
            let first = shift < 0 ? band.upperBound - count + 1 : band.lowerBound
            let cell = cellHeight
            func rect(_ start: Int, _ length: Int) -> CGRect {
                CGRect(x: 0, y: CGFloat(start) * cell, width: grid.bounds.width, height: CGFloat(length) * cell)
            }
            if let bandShot = grid.resizableSnapshotView(from: rect(band.lowerBound, band.count),
                                                         afterScreenUpdates: false, withCapInsets: .zero),
               let piece = overlay.base?.resizableSnapshotView(from: rect(first, count),
                                                               afterScreenUpdates: false, withCapInsets: .zero) {
                let strip = TuiExitStrip(shot: piece, rows: count)
                let exited = (0..<count).map { index in
                    nextID += 1
                    exits[nextID] = TuiExitRow(strip: strip, index: index)
                    return nextID
                }
                exitsChanged = true
                self.follower?.redraw(-shift, exited: exited, height: band.count, now: now)
                region = band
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
                guard let region, region.contains(where: { previous.hashes[$0] != current.hashes[$0] }) else { return }
            }
        }
        exitsChanged = true
        self.follower?.lostOverlap(now: now)
        region = nil
        overlay.clearBand()
    }
}
#endif
