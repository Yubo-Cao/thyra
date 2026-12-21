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
/// Observable only in tests: full-screen app scrolls that glided.
@MainActor public enum TerminalDiagnostics {
    public static var bandShifts = 0
    /// Grids currently covered by a full-screen app's scroll.
    public static var bandCovers = 0
}
#endif

/// Drives a full-screen app's band glide for one grid. Shortly after a wheel
/// that went to the app, each drawn screen is compared with the one before.
/// A band that moved by whole lines glides there from where it was. Once a
/// band has scrolled in this gesture, the finger's own travel moves it at
/// once, up to one row ahead of the app's redraws.
@MainActor
final class TuiBandScroller {
    /// How long after a wheel an app's redraw may still be its scroll.
    static let wheelWindow = 0.7
    /// The finger may lead the app's redraws by at most this many rows.
    static let maximumLead = 1.0

    private unowned let grid: TerminalGridView
    private let clock = FrameClock()
    private var overlay: TuiBandOverlay?
    private var previous: TuiScreenDigest?
    private var glide = TuiRegionGlide<TuiExitRow>()
    private var wheelAt = -Double.infinity
    private var wheelSign = 0
    private var window = TuiBandScroller.wheelWindow
    private var frameDue = false
    private var lastFrame = 0.0
    // The speculative lead, in rows; positive reveals older history.
    private var leadBand: (top: Int, bottom: Int)?
    private var pendingRows = 0.0
    private var fraction = 0.0
    private var lead = 0.0
    private var rowsPerWheel = 1.0
    private var sentSinceShift = 0

    var active: Bool { overlay != nil }
    var gliding: Bool { glide.active }

    init(grid: TerminalGridView) {
        self.grid = grid
        clock.tick = { [weak self] in self?.frame() }
    }

    isolated deinit { clock.invalidate() }

    /// Whole wheel lines went to the app. Positive lines reveal older history.
    func noteWheel(_ lines: Int, roundTripMs: Int?) {
        guard lines != 0 else { return }
        if overlay == nil, !begin() { return }
        if (lines > 0) != (wheelSign < 0) { sentSinceShift = 0 }
        wheelSign = lines > 0 ? -1 : 1
        wheelAt = CACurrentMediaTime()
        // Allow for the return trip and a coalesced redraw.
        window = max(Self.wheelWindow, min(2, Double(roundTripMs ?? 0) * 2 / 1000 + 0.1))
        pendingRows += Double(lines) * rowsPerWheel
        sentSinceShift += lines
        clock.schedule()
    }

    /// Finger travel past the last whole wheel line, in lines.
    func track(fraction: Double) {
        guard fraction.isFinite, fraction != self.fraction else { return }
        self.fraction = fraction
        if overlay != nil { clock.schedule() }
    }

    /// The engine drew new content. Compare it on the next display frame,
    /// once its pixels are on screen.
    func frameChanged() {
        guard overlay != nil else { return }
        frameDue = true
        clock.schedule()
    }

    /// Returns to the live screen (input, resize, leaving the pane).
    func reset() {
        glide.reset()
        previous = nil
        frameDue = false
        wheelAt = -.infinity
        leadBand = nil
        pendingRows = 0
        fraction = 0
        lead = 0
        sentSinceShift = 0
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

    private func begin() -> Bool {
        guard let viewport = grid.host?.viewport, grid.window != nil, grid.bounds.width > 0, cellHeight > 0,
              let digest = digest(), let shot = grid.snapshotView(afterScreenUpdates: false) else { return false }
        let overlay = TuiBandOverlay(frame: grid.frame)
        overlay.replaceBase(shot)
        viewport.hostOverlay(overlay, above: grid)
        self.overlay = overlay
        #if DEBUG
        TerminalDiagnostics.bandCovers += 1
        #endif
        previous = digest
        lastFrame = CACurrentMediaTime()
        return true
    }

    private var targetLead: Double {
        guard leadBand != nil else { return 0 }
        return min(Self.maximumLead, max(-Self.maximumLead, pendingRows + fraction * rowsPerWheel))
    }

    private func frame() {
        guard overlay != nil else { return }
        let now = CACurrentMediaTime()
        let seconds = max(0, now - lastFrame)
        lastFrame = now
        if frameDue {
            frameDue = false
            process(now)
        }
        guard overlay != nil else { return }
        // Lines the app never drew (a boundary, a lost redraw) stop leading.
        if now - wheelAt > window { pendingRows = 0 }
        let target = targetLead
        lead = target + (lead - target) * exp(-seconds / 0.036)
        if abs(lead - target) < 0.003 { lead = target }
        let moving = glide.tick(now * 1000)
        render()
        if moving || frameDue || lead != 0 || fraction != 0 || now - wheelAt <= window { clock.schedule() } else { reset() }
    }

    private func process(_ now: Double) {
        guard let overlay, let previous, let current = digest(),
              current.rows == previous.rows, current.columns == previous.columns,
              let shot = grid.snapshotView(afterScreenUpdates: false) else { reset(); return }
        defer { self.previous = current }
        let cell = Double(cellHeight)
        let wheeling = now - wheelAt <= window
        if wheeling, current != previous, let detected = TuiBand.detect(previous, current, preferredSign: wheelSign) {
            let band = glide.band(for: detected)
            let k = abs(band.shiftLines)
            let first = band.shiftLines < 0 ? band.regionBottom - k + 1 : band.regionTop
            let width = grid.bounds.width
            // Only the band's rows and the rows that left it are kept, not
            // whole screens, while a stream of redraws glides.
            let rows = CGRect(x: 0, y: CGFloat(band.regionTop) * CGFloat(cell), width: width,
                              height: CGFloat(band.regionBottom - band.regionTop + 1) * CGFloat(cell))
            guard let bandShot = grid.resizableSnapshotView(from: rows, afterScreenUpdates: false, withCapInsets: .zero)
            else { overlay.replaceBase(shot); return }
            let leaving = CGRect(x: 0, y: CGFloat(first) * CGFloat(cell), width: width, height: CGFloat(k) * CGFloat(cell))
            var exited: [TuiExitRow] = []
            if let piece = overlay.base?.resizableSnapshotView(from: leaving, afterScreenUpdates: false, withCapInsets: .zero) {
                let strip = TuiExitStrip(shot: piece, rows: k)
                exited = (0..<k).map { TuiExitRow(strip: strip, index: $0) }
                overlay.replaceBase(shot)
            } else if let old = overlay.replaceBase(shot) {
                // Keep the whole old screen, scrolled to the leaving rows.
                let holder = UIView(frame: CGRect(x: 0, y: 0, width: width, height: CGFloat(k) * CGFloat(cell)))
                holder.clipsToBounds = true
                old.frame = CGRect(x: 0, y: -leaving.minY, width: overlay.bounds.width, height: overlay.bounds.height)
                holder.addSubview(old)
                let strip = TuiExitStrip(shot: holder, rows: k)
                exited = (0..<k).map { TuiExitRow(strip: strip, index: $0) }
            }
            // Rows the finger already showed are not glided again.
            let sign = band.shiftLines < 0 ? 1.0 : -1.0
            let accepted = pendingRows * sign > 0 ? min(abs(pendingRows), Double(k)) : 0
            pendingRows -= sign * accepted
            if sentSinceShift != 0, (sentSinceShift > 0) == (sign > 0) {
                let sample = Double(k) / Double(abs(sentSinceShift))
                rowsPerWheel = min(6, max(1, rowsPerWheel * 0.5 + sample * 0.5))
            }
            sentSinceShift = 0
            let before = lead
            lead -= sign * accepted
            glide.shifted(detected, cellHeight: cell, exited: exited, now: now * 1000)
            glide.absorb((before - lead) * cell)
            leadBand = (glide.active ? glide.regionTop : band.regionTop, glide.active ? glide.regionBottom : band.regionBottom)
            overlay.replaceBand(bandShot)
            #if DEBUG
            TerminalDiagnostics.bandShifts += 1
            #endif
            return
        }
        overlay.replaceBase(shot)
        guard let bounds = glide.active ? (glide.regionTop, glide.regionBottom) : leadBand else { return }
        // The base shows pinned rows (a spinner, the prompt) as they change.
        // Any other change inside the band ends the glide on this screen.
        let unchanged = (bounds.0...bounds.1).allSatisfy {
            current.hashes.indices.contains($0) && current.hashes[$0] == previous.hashes[$0]
        }
        if !unchanged {
            glide.reset()
            leadBand = nil
            pendingRows = 0
            lead = 0
            overlay.clearBand()
        }
    }

    private func render() {
        guard let overlay else { return }
        if overlay.frame != grid.frame { overlay.frame = grid.frame }
        let cell = cellHeight
        guard let bounds = glide.active ? (glide.regionTop, glide.regionBottom) : leadBand,
              glide.active || lead != 0 else { overlay.hideBand(); return }
        let pixels = max(1, grid.traitCollection.displayScale)
        let offset = ((CGFloat(glide.offset) + CGFloat(lead) * cell) * pixels).rounded() / pixels
        overlay.layoutBand(top: bounds.0, bottom: bounds.1, cell: cell, offset: offset,
                           exiting: glide.active ? glide.exiting : [], exitAbove: glide.offset > 0,
                           background: grid.nativeBackgroundColor)
    }
}
#endif
