#if canImport(UIKit)
import SwiftTerm
import UIKit

/// A picture of some rows of one screen. It can only be in one place, so its
/// rows always move together.
@MainActor
final class TuiStrip: UIView {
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

struct TuiPicture {
    let strip: TuiStrip
    let index: Int
}

/// Covers the rows that a full-screen app scrolls, all drawn from their cells.
/// The engine draws on its own thread: its pixels reach the display some frames
/// after its cells change, so a snapshot of them can show rows where they were,
/// and even half of one screen with half of the next. The rest of the grid
/// stays uncovered, and the engine keeps drawing beneath.
@MainActor
final class TuiBandOverlay: UIView {
    struct Row {
        let picture: TuiPicture
        let y: CGFloat
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        accessibilityElementsHidden = true
        clipsToBounds = true
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    /// Lays out rows back to front. What no row covers is blank: rows a scroll
    /// will bring in are not drawn yet.
    func layout(_ rows: [Row], cell: CGFloat, background: UIColor) {
        backgroundColor = background
        var order: [TuiStrip] = []
        var placed: [ObjectIdentifier: (low: Int, high: Int, y: CGFloat)] = [:]
        for row in rows {
            let key = ObjectIdentifier(row.picture.strip), index = row.picture.index
            if let entry = placed[key] {
                placed[key] = (min(entry.low, index), max(entry.high, index), index < entry.low ? row.y : entry.y)
            } else {
                order.append(row.picture.strip)
                placed[key] = (index, index, row.y)
            }
        }
        for case let strip as TuiStrip in subviews where placed[ObjectIdentifier(strip)] == nil { strip.removeFromSuperview() }
        for (depth, strip) in order.enumerated() {
            guard let entry = placed[ObjectIdentifier(strip)] else { continue }
            if subviews.count <= depth || subviews[depth] !== strip { insertSubview(strip, at: depth) }
            strip.frame = CGRect(x: 0, y: entry.y, width: bounds.width, height: CGFloat(entry.high - entry.low + 1) * cell)
            strip.shot.frame = CGRect(x: 0, y: -CGFloat(entry.low) * cell,
                                      width: bounds.width, height: CGFloat(strip.rows) * cell)
        }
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
    /// Rows remembered around the app's screen, and how many of them have pictures.
    public static var seenRows = 0, drawnRows = 0
    /// Remembered rows shown with a floating label in them.
    public static var labelledRows = 0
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
    /// Rows to remember on each side, and how many of them keep their pictures.
    private static let keep = 2000, near = 100
    private var transcript: TuiTranscript?
    private var transcriptLook: (font: UIFont, size: CGSize)?
    private var frameDue = false
    private var steady = SteadyScreen()
    /// When the engine last drew. Its pixels are on the display `settled`
    /// seconds later, whatever that display's refresh rate.
    private var drew = 0.0
    private static let settled = 0.05
    /// When the scroll came to rest, if the cover only waits for those pixels.
    private var rested: Double?
    private var follower: ScrollFollower?
    /// The rows on the screen, by ID, then all of them with those around it.
    private var rows: [Int] = []
    private var seen: [Int: TuiSeenRow] = [:]
    /// The rows that have a picture.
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

    func frameChanged() {
        drew = CACurrentMediaTime()
        frameDue = overlay != nil
    }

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
        if let follower, let previous, let region, measured {
            let around = follower.rows()
            transcriptLook = (grid.font, grid.bounds.size)
            transcript = TuiTranscript(columns: previous.columns, band: region, rows: rows[region].compactMap { seen[$0] },
                                       above: around.above.compactMap { seen[$0] }, below: around.below.compactMap { seen[$0] })
        }
        follower = nil
        rows.removeAll()
        seen.removeAll()
        drawn.removeAll()
        nextID = 0
        previous = nil
        content = nil
        measured = false
        rested = nil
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
        var digest = TuiScreenDigest(rows: snapshot.rows, columns: snapshot.dimensions.cols)
        digest.pin(snapshot.rows)
        return (digest, snapshot)
    }

    private func begin() {
        guard let viewport = grid.host?.viewport, grid.window != nil, grid.bounds.width > 0, cellHeight > 0,
              let (digest, content) = screen() else { return }
        let overlay = TuiBandOverlay(frame: grid.frame)
        viewport.hostOverlay(overlay, above: grid)
        self.overlay = overlay
        #if DEBUG
        TerminalDiagnostics.bandCovers += 1
        #endif
        previous = digest
        self.content = content
        rows = content.rows.indices.map { remember(content, digest, row: $0) }
        // A recognized prompt gives the bottom edge even before the first reply.
        let box = PromptBoxDetector.detect(rows: content.rows.map(\.text), cursorRow: content.cursorRow - content.liveTopRow,
                                           cursorCol: content.cursorColumn, columns: digest.columns)
        if let box, box.boxTop > 0 { region = digest.clear(0...(box.boxTop - 1)) }
    }

    /// What was seen around the screen as it is now, by ID.
    private func recall() -> (above: [Int], below: [Int]) {
        defer { transcript = nil }
        guard let transcript, let previous, transcriptLook?.font == grid.font, transcriptLook?.size == grid.bounds.size,
              let around = transcript.around(previous) else { return ([], []) }
        region = previous.clear(transcript.band)
        measured = true
        return (around.above.map(remember), around.below.map(remember))
    }

    private func remember(_ row: TuiSeenRow) -> Int {
        nextID += 1
        seen[nextID] = row
        if row.picture != nil { drawn.insert(nextID) }
        return nextID
    }

    private func remember(_ content: TerminalContentSnapshot, _ digest: TuiScreenDigest, row: Int) -> Int {
        remember(TuiSeenRow(content.rows[row], hash: digest.hashes[row], nonBlank: digest.nonBlank[row]))
    }

    private func drop(_ ids: Set<Int>) {
        for id in ids { seen[id] = nil }
        drawn.subtract(ids)
    }

    /// Draws the rows that have no picture from their cells, runs of them at once.
    private func draw(_ ids: [Int]) {
        var batch: [Int] = []
        func flush() {
            guard !batch.isEmpty else { return }
            let strip = TuiStrip(shot: grid.rowsView(batch.map { seen[$0]?.runs ?? [] }, palette: content?.palette ?? []),
                                 rows: batch.count)
            for (index, id) in batch.enumerated() { seen[id]?.picture = TuiPicture(strip: strip, index: index) }
            drawn.formUnion(batch)
            batch.removeAll()
        }
        for id in ids {
            guard let row = seen[id] else { continue }
            if row.picture == nil { batch.append(id) } else { flush() }
        }
        flush()
    }

    /// Far rows are drawn from their cells again when they return.
    private func releaseFarPictures() {
        guard let follower else { return }
        let around = follower.rows(nearest: Self.near)
        let far = drawn.subtracting(around.above + around.below).subtracting(follower.showing).subtracting(rows)
        for id in far { seen[id]?.picture = nil }
        drawn.subtract(far)
    }

    func frame(now: Double) -> Int {
        if frameDue {
            let next = screen()
            if next == nil || steady.accepts(next?.digest, now: now) {
                frameDue = false
                process(next, now)
            }
        }
        guard let wheels = follower?.frame(now: now), let follower else { return 0 }
        rowsPerWheel = follower.rowsPerWheel
        end = follower.end
        rested = follower.active ? nil : rested ?? now
        // The engine takes over once its pixels show the same rows.
        if let rested, !frameDue && now - drew >= Self.settled || now - rested > 0.3 { finish() } else { layout() }
        return wheels
    }

    private func layout() {
        guard let overlay, let follower else { return }
        let cell = cellHeight, pixels = max(1, grid.traitCollection.displayScale)
        // Until the band is known, the screen stands still.
        let offset = region == nil ? 0 : (CGFloat(follower.offset) * cell * pixels).rounded() / pixels
        let region = region ?? 0...(rows.count - 1)
        let height = CGFloat(region.count) * cell
        overlay.frame = CGRect(x: grid.frame.minX, y: grid.frame.minY + CGFloat(region.lowerBound) * cell,
                               width: grid.frame.width, height: height)
        #if DEBUG
        let missing = Int(abs(follower.offset).rounded(.up)) - follower.skipped - follower.showing.count
        if missing > 0, follower.skipped < region.count { TerminalDiagnostics.blankFrames += 1 }
        TerminalDiagnostics.seenRows = seen.count
        TerminalDiagnostics.labelledRows += follower.showing.count { seen[$0]?.runs.contains { $0.text.contains("Jump to") } == true }
        TerminalDiagnostics.drawnRows = drawn.count
        #endif
        let first = offset > 0 ? -follower.skipped - follower.showing.count : region.count + follower.skipped
        let around = follower.showing.enumerated().map { (id: $1, y: CGFloat(first + $0) * cell + offset) }
        let own = region.enumerated().map { (id: rows[$1], y: CGFloat($0) * cell + offset) }
        let visible = (offset > 0 ? around + own : own + around).filter { $0.y + cell > 0 && $0.y < height }
        draw(visible.map(\.id))
        // A row that changed in place lies over the picture it was part of.
        overlay.layout(visible.sorted { $0.id < $1.id }.compactMap { item in
            seen[item.id]?.picture.map { TuiBandOverlay.Row(picture: $0, y: item.y) }
        }, cell: cell, background: grid.nativeBackgroundColor)
    }

    private func process(_ screen: (digest: TuiScreenDigest, content: TerminalContentSnapshot)?, _ now: Double) {
        guard overlay != nil, let previous, let content, let (current, next) = screen, let follower,
              current.rows == previous.rows, current.columns == previous.columns else { reset(); return }
        defer {
            self.previous = current
            self.content = next
        }
        let old = rows
        /// Rows that a label came over. They are remembered below the band.
        var covered: [Int] = []
        if let region {
            let clear = current.clear(region)
            // The text the label lies on is what stood there before it came.
            if clear != region, previous.floating == nil {
                covered = Array(old[region].suffix(region.count - clear.count))
                follower.cover(covered)
            }
            self.region = clear
        }
        /// The rows of the new screen: those of `band` came from `shift` rows away.
        func carry(_ shift: Int = 0, _ band: ClosedRange<Int>? = nil) {
            rows = old.indices.map { row in
                let from = band?.contains(row) == true ? row + shift : row
                // Rows shift within the band. What enters it is new.
                guard old.indices.contains(from), band?.contains(from) ?? true,
                      next.rows[row].looks(like: content.rows[from]) else { return remember(next, current, row: row) }
                return old[from]
            }
        }
        let change = follower.inFlight ? follower.change(previous, current, region: region) : .unchanged
        if case .shift(var band, let shift) = change {
            // Rows that happen to look the same before and after can hide an
            // edge. The band already measured stays if it moved the same way.
            if measured, let region {
                let moved = region.filter { region.contains($0 + shift) }
                let same = moved.count { previous.hashes[$0 + shift] == current.hashes[$0] }
                if !moved.isEmpty && same * 10 >= moved.count * 9
                    || abs(region.lowerBound - band.lowerBound) <= 2 && abs(region.upperBound - band.upperBound) <= 2 { band = region }
            }
            let count = abs(shift)
            let first = shift < 0 ? band.upperBound - count + 1 : band.lowerBound
            let exited = (first..<(first + count)).map { old[$0] }
            follower.redraw(-shift, exited: exited, height: band.count, now: now)
            region = band
            measured = true
            carry(shift, band)
            drop(Set(old).subtracting(rows).subtracting(exited).subtracting(covered))
            releaseFarPictures()
            #if DEBUG
            TerminalDiagnostics.bandShifts += 1
            #endif
            return
        }
        var lost = change == .lost
        if !follower.inFlight, measured, let region {
            let ink = region.filter { previous.nonBlank[$0] || current.nonBlank[$0] }
            // A line that changes in place leaves the rest where it was.
            lost = ink.count { previous.hashes[$0] == current.hashes[$0] } * 5 < ink.count * 4
        }
        if lost {
            follower.lostOverlap(now: now)
            region = nil
            measured = false
        }
        carry()
        drop(lost ? Set(seen.keys).subtracting(rows) : Set(old).subtracting(rows).subtracting(covered))
    }
}

private extension TerminalContentRowSnapshot {
    /// Whether both rows are drawn the same.
    func looks(like other: TerminalContentRowSnapshot) -> Bool {
        cells.elementsEqual(other.cells) { $0.width == $1.width && $0.attribute == $1.attribute && $0.text == $1.text }
    }
}
#endif
