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
        var placed: [ObjectIdentifier: (low: Int, high: Int, y: CGFloat, baseline: CGFloat)] = [:]
        for row in rows {
            let key = ObjectIdentifier(row.picture.strip), index = row.picture.index
            let baseline = row.y - CGFloat(index) * cell
            if let entry = placed[key] {
                // Only merge rows that share the strip's exact coordinate baseline.
                guard abs(entry.baseline - baseline) <= 0.5 else { continue }
                placed[key] = (
                    min(entry.low, index),
                    max(entry.high, index),
                    index < entry.low ? row.y : entry.y,
                    entry.baseline
                )
            } else {
                order.append(row.picture.strip)
                placed[key] = (index, index, row.y, baseline)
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

/// Public cache management entry points so hosts can purge remembered scroll
/// transcripts on connection retirement, tab closure, or account switches.
@MainActor
public enum TerminalScrollCache {
    public static func purgeAll() {
        TuiTranscriptCache.shared.removeAll()
    }

    public static func purge(forKey key: String) {
        TuiTranscriptCache.shared.remove(for: key)
    }

    public static func purge(forPrefix prefix: String) {
        TuiTranscriptCache.shared.remove(matchingPrefix: prefix)
    }
}

/// Process-wide LRU cache of remembered TUI transcripts across panes so
/// switching panes and coming back recalls cached scrollback immediately.
/// Only immutable row cell/run data is retained here — never live UIKit views.
@MainActor
final class TuiTranscriptCache {
    @MainActor
    struct Entry {
        let cacheKey: String
        let transcript: TuiTranscript
        let font: UIFont
        let size: CGSize
        let rowsPerWheel: Int
        let end: Int
        let endAt: Double?

        var detached: Entry {
            Entry(cacheKey: cacheKey, transcript: transcript.detached, font: font, size: size,
                  rowsPerWheel: rowsPerWheel, end: end, endAt: endAt)
        }
    }

    static let shared = TuiTranscriptCache()
    private static let maxEntries = 12
    private static let maxTotalRows = 12_000
    private var entries: [String: Entry] = [:]
    private var order: [String] = []
    private var totalRows = 0
    private var memoryObserver: NSObjectProtocol?

    init(observeMemoryWarnings: Bool = true) {
        if observeMemoryWarnings {
            memoryObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didReceiveMemoryWarningNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor in self?.removeAll() }
            }
        }
    }

    func save(_ entry: Entry, for key: String) {
        // Strip UIKit snapshot views so two windows can never share/reparent a TuiStrip.
        let clean = entry.detached
        if let existing = entries[key] {
            totalRows = max(0, totalRows - existing.transcript.rowCount)
        }
        entries[key] = clean
        totalRows += clean.transcript.rowCount
        order.removeAll { $0 == key }
        order.append(key)
        while order.count > Self.maxEntries || (totalRows > Self.maxTotalRows && order.count > 1) {
            let oldest = order.removeFirst()
            if let removed = entries.removeValue(forKey: oldest) {
                totalRows = max(0, totalRows - removed.transcript.rowCount)
            }
        }
    }

    func peek(for key: String) -> Entry? {
        guard let entry = entries[key] else { return nil }
        order.removeAll { $0 == key }
        order.append(key)
        return entry
    }

    func remove(for key: String) {
        if let removed = entries.removeValue(forKey: key) {
            totalRows = max(0, totalRows - removed.transcript.rowCount)
        }
        order.removeAll { $0 == key }
    }

    func remove(matchingPrefix prefix: String) {
        guard !prefix.isEmpty else { return }
        let doomed = order.filter { $0.hasPrefix(prefix) }
        for key in doomed { remove(for: key) }
    }

    func removeAll() {
        entries.removeAll()
        order.removeAll()
        totalRows = 0
    }
}

/// Materializes actual offscreen scrollback rows adjacent to the main-screen
/// viewport before translating the canvas, enforcing strict zero-blank coverage
/// during sub-row local scrolling and momentum flings.
@MainActor
final class LocalScrollOverscan {
    private struct CacheKey: Equatable {
        let absStart: Int
        let count: Int
        let cols: Int
        let width: CGFloat
        let font: UIFont
    }

    private unowned let grid: TerminalGridView
    private var container: UIView?
    private var cachedKey: CacheKey?
    private var cachedView: UIView?

    init(grid: TerminalGridView) { self.grid = grid }

    /// Marks cached row contents stale so the next `cover(...)` repaints fresh
    /// cells while retaining the currently presented strip until synchronously
    /// swapped or hidden (never leaving a translated viewport uncovered).
    func markDirty() {
        cachedKey = nil
    }

    func invalidate() {
        cachedKey = nil
        cachedView?.removeFromSuperview()
        cachedView = nil
    }

    func hide() {
        container?.isHidden = true
    }

    func clear() {
        invalidate()
        container?.removeFromSuperview()
        container = nil
    }

    /// Materializes adjacent row pixels for `offsetRows` and returns the
    /// strictly covered offset (0 when no adjacent pixels are available).
    func cover(offsetRows: Double, commitTop: Int, rows: Int, linesTop: Int, total: Int,
               in viewport: PaneViewport) -> Double {
        guard offsetRows.isFinite, abs(offsetRows) > 1e-4, rows > 0, grid.bounds.width > 0 else {
            hide()
            return 0
        }
        let cell = grid.bounds.height / CGFloat(rows)
        guard cell > 0 else { hide(); return 0 }
        let needed = max(1, Int(ceil(abs(offsetRows))))
        let absStart: Int
        let count: Int
        let above: Bool
        if offsetRows > 0 {
            let available = max(0, commitTop)
            count = min(needed, available)
            guard count > 0 else { hide(); return 0 }
            absStart = linesTop + commitTop - count
            above = true
        } else {
            let available = max(0, total - (commitTop + rows))
            count = min(needed, available)
            guard count > 0 else { hide(); return 0 }
            absStart = linesTop + commitTop + rows
            above = false
        }
        let key = CacheKey(absStart: absStart, count: count, cols: grid.terminalDimensions.cols,
                           width: grid.bounds.width, font: grid.font)
        let strip: UIView
        let actualCount: Int
        if key == cachedKey, let existing = cachedView {
            strip = existing
            actualCount = count
        } else {
            guard let snapshot = grid.terminalContentSnapshot(region: .rows(absStart ..< (absStart + count))),
                  !snapshot.rows.isEmpty else {
                hide()
                return 0
            }
            actualCount = snapshot.rows.count
            let renderedRuns: [[TerminalEcho.Overlay.Run]] = snapshot.rows.map { row in
                let hasPaint = row.cells.contains {
                    !$0.isBlank || $0.attribute.bg != .defaultColor || $0.attribute.style.contains(.inverse)
                }
                return hasPaint ? TerminalEcho.Overlay.runs(copying: row.cells[...], row: 0) : []
            }
            strip = grid.rowsView(renderedRuns, palette: snapshot.palette)
            cachedView?.removeFromSuperview()
            cachedView = strip
            cachedKey = actualCount == count ? key : nil
        }
        let host: UIView
        if let existing = container, existing.superview != nil {
            host = existing
        } else {
            let created = UIView(frame: .zero)
            created.isUserInteractionEnabled = false
            created.isAccessibilityElement = false
            created.accessibilityElementsHidden = true
            created.clipsToBounds = true
            viewport.hostOverlay(created, above: grid)
            container = created
            host = created
        }
        if strip.superview !== host {
            host.subviews.forEach { $0.removeFromSuperview() }
            host.addSubview(strip)
        }
        let stripHeight = CGFloat(actualCount) * cell
        let originY = above ? grid.frame.minY - stripHeight : grid.frame.maxY
        host.frame = CGRect(x: grid.frame.minX, y: originY, width: grid.frame.width, height: stripHeight)
        strip.frame = host.bounds
        host.isHidden = false
        let limit = Double(actualCount)
        return offsetRows > 0 ? min(offsetRows, limit) : max(offsetRows, -limit)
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
    private var transcriptKey: String?
    private var activeCacheKey: String?
    private var frameDue = false
    private var steady = SteadyScreen()
    /// When the engine last drew. Its pixels are on the display `settled`
    /// seconds later, whatever that display's refresh rate.
    private var drew = 0.0
    private static let settled = 0.05
    /// When the scroll came to rest, if the cover only waits for those pixels.
    private var rested: Double?
    private var follower: ScrollFollower?
    /// True after animation settles while the follower quietly waits for a
    /// delayed redraw after a transient RTT spike (without running the clock).
    private var observingLateRedraw = false
    /// Finite timer that releases passive late-redraw observation once the
    /// follower's `MAX_LATENCY_MS` window expires, even if no redraws arrive.
    private var lateRedrawExpiry: Task<Void, Never>?
    /// The rows on the screen, by ID, then all of them with those around it.
    private var rows: [Int] = []
    private var seen: [Int: TuiSeenRow] = [:]
    /// The rows that have a picture.
    private var drawn: Set<Int> = []
    private var nextID = 0
    private var rowsPerWheel = 1
    /// Where the last gesture found no more rows. If wrong, it costs part of one.
    private var end = 0
    /// Monotonic timestamp (seconds) when `end` was recorded.
    private var endAt: Double?
    /// True once the overlay actually shifted past offset 0 during this gesture,
    /// so we never cover the live grid at offset 0 before the band is known.
    private var overlayShown = false
    /// Called when a late post-timeout redraw wakes the follower so the host
    /// schedules a display tick.
    var onWakeClock: (() -> Void)?

    init(grid: TerminalGridView) { self.grid = grid }

    deinit {
        lateRedrawExpiry?.cancel()
    }

    private func cancelLateRedrawExpiry() {
        lateRedrawExpiry?.cancel()
        lateRedrawExpiry = nil
    }

    private func scheduleLateRedrawExpiry() {
        cancelLateRedrawExpiry()
        lateRedrawExpiry = Task { @MainActor [weak self] in
            while let self, self.observingLateRedraw, let f = self.follower, !f.active {
                let checkAt = CACurrentMediaTime()
                if !f.acceptsRedraw(now: checkAt) {
                    self.lateRedrawExpiry = nil
                    self.rowsPerWheel = max(1, f.rowsPerWheel)
                    self.end = f.end
                    self.endAt = f.endAt
                    self.finish(persist: true, cacheKey: self.activeCacheKey)
                    return
                }
                let delayMs = max(50, Int(ceil(f.redrawWaitMs(now: checkAt))) + 50)
                do { try await Task.sleep(for: .milliseconds(delayMs)) } catch { return }
            }
            self?.lateRedrawExpiry = nil
        }
    }

    private var paneKey: String? {
        grid.host?.session.scrollCacheKey
    }

    var active: Bool { follower != nil && !observingLateRedraw }
    var velocity: Double { active ? (follower?.velocity ?? 0) : 0 }
    func touch(now: Double) {
        if observingLateRedraw {
            cancelLateRedrawExpiry()
            if paneKey != activeCacheKey {
                finish(persist: false)
                return
            }
            if let existing = follower, !existing.acceptsRedraw(now: now) {
                finish(persist: true, cacheKey: activeCacheKey)
                return
            }
            observingLateRedraw = false
            rested = nil
        }
        follower?.touch(now: now)
    }
    func release(velocity: Double, now: Double) { follower?.release(velocity: velocity, now: now) }

    func drag(_ rows: Double, now: Double, rowHeight: CGFloat) -> Bool {
        let liveKey = paneKey
        if follower != nil, activeCacheKey != liveKey {
            // Terminal identity changed in place: discard stale follower without saving under new key.
            finish(persist: false)
            transcript = nil
            transcriptLook = nil
            transcriptKey = nil
            rowsPerWheel = 1
            end = 0
            endAt = nil
        }
        if observingLateRedraw, let existing = follower {
            cancelLateRedrawExpiry()
            if existing.acceptsRedraw(now: now), activeCacheKey == liveKey {
                observingLateRedraw = false
                rested = nil
                overlayShown = false
                existing.drag(rows, now: now)
                return true
            }
            finish(persist: true, cacheKey: activeCacheKey)
        }
        if follower == nil {
            guard TerminalCore.bridge != nil else { return false }
            begin(cacheKey: liveKey)
            let around = recall(for: liveKey)
            // Rows known past an end mean that the text has grown there.
            if !(end < 0 ? around.below : around.above).isEmpty {
                end = 0
                endAt = nil
            }
            follower = ScrollFollower(height: region?.count ?? grid.terminalDimensions.rows, rowHeight: rowHeight,
                scale: grid.traitCollection.displayScale, now: now, roundTripMs: grid.host?.measuredLinkRTTMs,
                rowsPerWheel: rowsPerWheel, end: end, keep: Self.keep, above: around.above, below: around.below,
                endAt: end != 0 ? endAt : nil)
            guard follower != nil else { finish(persist: false); return false }
        }
        follower?.drag(rows, now: now)
        return true
    }

    func frameChanged() {
        let now = CACurrentMediaTime()
        drew = now
        if observingLateRedraw {
            guard let follower, activeCacheKey == paneKey else {
                finish(persist: false)
                return
            }
            if !follower.acceptsRedraw(now: now) {
                finish(persist: true, cacheKey: activeCacheKey)
                return
            }
            // Observe late redraws synchronously while display link is idle so
            // delayed responses after a latency spike clear `end` and adapt RTT.
            let shifted = process(screen(), now)
            if let f = self.follower {
                rowsPerWheel = max(1, f.rowsPerWheel)
                end = f.end
                endAt = f.endAt
                persistSnapshot(for: activeCacheKey)
                if shifted {
                    cancelLateRedrawExpiry()
                    observingLateRedraw = false
                    rested = nil
                    onWakeClock?()
                } else if !f.acceptsRedraw(now: now) {
                    finish(persist: true, cacheKey: activeCacheKey)
                }
            }
            return
        }
        frameDue = overlay != nil
    }

    /// The underlying terminal reset or was replaced in place: drop any active
    /// follower overlay and clear remembered transcripts if identity changed.
    func terminalReset() {
        let liveKey = paneKey
        if follower != nil {
            finish(persist: false)
        }
        if let transcriptKey, transcriptKey != liveKey {
            transcript = nil
            transcriptLook = nil
            self.transcriptKey = nil
            rowsPerWheel = 1
            end = 0
            endAt = nil
        }
    }

    func reset() {
        finish(persist: true, cacheKey: activeCacheKey)
    }

    /// Leaving the current pane: capture active follower gain/end BEFORE teardown
    /// and persist the remembered transcript once under its immutable original key.
    func leavePane() {
        let hadFollower = follower != nil
        let targetKey = activeCacheKey ?? transcriptKey ?? paneKey
        finish(persist: true, cacheKey: targetKey)
        if !hadFollower, let key = transcriptKey, let transcript, let look = transcriptLook {
            TuiTranscriptCache.shared.save(
                .init(cacheKey: key, transcript: transcript, font: look.font, size: look.size,
                      rowsPerWheel: rowsPerWheel, end: end, endAt: endAt),
                for: key
            )
        }
        transcript = nil
        transcriptLook = nil
        transcriptKey = nil
        activeCacheKey = nil
        rowsPerWheel = 1
        end = 0
        endAt = nil
    }

    /// The grid's size, font or look changed: tear down without persisting stale
    /// geometry and purge any cached rows for this pane.
    func forget() {
        let key = activeCacheKey ?? transcriptKey ?? paneKey
        rowsPerWheel = 1
        finish(persist: false)
        transcript = nil
        transcriptLook = nil
        transcriptKey = nil
        activeCacheKey = nil
        end = 0
        endAt = nil
        if let key { TuiTranscriptCache.shared.remove(for: key) }
    }

    private func persistSnapshot(for cacheKey: String?) {
        guard let follower, let previous, let region, measured else { return }
        rowsPerWheel = max(1, follower.rowsPerWheel)
        end = follower.end
        endAt = follower.endAt
        let around = follower.rows()
        let look = (font: grid.font, size: grid.bounds.size)
        let saved = TuiTranscript(columns: previous.columns, band: region, rows: rows[region].compactMap { seen[$0] },
                                  above: around.above.compactMap { seen[$0] }, below: around.below.compactMap { seen[$0] })
        transcriptLook = look
        transcript = saved
        if let key = cacheKey {
            transcriptKey = key
            TuiTranscriptCache.shared.save(
                .init(cacheKey: key, transcript: saved, font: look.font, size: look.size,
                      rowsPerWheel: rowsPerWheel, end: end, endAt: endAt),
                for: key
            )
        }
    }

    private func finish(persist: Bool = true, cacheKey: String? = nil) {
        cancelLateRedrawExpiry()
        if persist {
            persistSnapshot(for: cacheKey ?? activeCacheKey)
        }
        follower = nil
        observingLateRedraw = false
        activeCacheKey = nil
        rows.removeAll()
        seen.removeAll()
        drawn.removeAll()
        nextID = 0
        previous = nil
        content = nil
        measured = false
        rested = nil
        frameDue = false
        overlayShown = false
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

    private func begin(cacheKey: String?) {
        guard let viewport = grid.host?.viewport, grid.window != nil, grid.bounds.width > 0, cellHeight > 0,
              let (digest, content) = screen() else { return }
        activeCacheKey = cacheKey
        observingLateRedraw = false
        let overlay = TuiBandOverlay(frame: grid.frame)
        overlay.isHidden = true
        viewport.hostOverlay(overlay, above: grid)
        self.overlay = overlay
        self.overlayShown = false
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
    private func recall(for key: String?) -> (above: [Int], below: [Int]) {
        defer { transcript = nil }
        guard let previous else {
            end = 0
            endAt = nil
            return ([], [])
        }
        let candidate: TuiTranscript
        let cachedStep: Int?
        let cachedEnd: Int?
        let cachedEndAt: Double?
        if let transcript, transcriptKey == key,
           transcriptLook?.font == grid.font, transcriptLook?.size == grid.bounds.size {
            candidate = transcript
            cachedStep = nil
            cachedEnd = nil
            cachedEndAt = nil
        } else if let key, let cached = TuiTranscriptCache.shared.peek(for: key),
                  cached.cacheKey == key,
                  cached.font == grid.font, cached.size == grid.bounds.size {
            candidate = cached.transcript
            cachedStep = cached.rowsPerWheel
            cachedEnd = cached.end
            cachedEndAt = cached.endAt
        } else {
            end = 0
            endAt = nil
            return ([], [])
        }
        // Validate screen alignment BEFORE importing cached wheel gain or boundary state.
        guard let around = candidate.around(previous) else {
            end = 0
            endAt = nil
            return ([], [])
        }
        if let cachedStep { rowsPerWheel = max(1, cachedStep) }
        if let cachedEnd {
            end = cachedEnd
            endAt = cachedEndAt
        }
        region = previous.clear(candidate.band)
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
        let rtt = grid.host?.measuredLinkRTTMs
        let readAhead = measured && (rtt ?? 0) >= 400 && grid.host?.ownsPane == true
            && grid.host?.active == true && grid.host?.isCodingAgent == true
        guard let wheels = follower?.frame(now: now, rttMs: rtt, readAhead: readAhead), let follower else { return 0 }
        rowsPerWheel = follower.rowsPerWheel
        end = follower.end
        endAt = follower.endAt
        rested = follower.active ? nil : rested ?? now
        // The engine takes over once its pixels show the same rows.
        if let rested, !frameDue && now - drew >= Self.settled || now - rested > PaneScroll.replyWindow(rttMs: rtt) {
            if follower.acceptsRedraw(now: now) {
                // Keep observing late post-timeout redraws without spinning the
                // display link so a transient latency spike clears `end` and adapts RTT.
                persistSnapshot(for: activeCacheKey)
                overlay?.isHidden = true
                overlayShown = false
                observingLateRedraw = true
                scheduleLateRedrawExpiry()
            } else {
                finish(persist: true, cacheKey: activeCacheKey)
            }
        } else {
            layout()
        }
        return wheels
    }

    private func layout() {
        guard let overlay, let follower else { return }
        let cell = cellHeight, pixels = max(1, grid.traitCollection.displayScale)
        // Until the band is known and a real offset exists, never cover the
        // live engine grid at offset 0.
        guard let region else {
            overlay.isHidden = true
            return
        }
        let offset = (CGFloat(follower.offset) * cell * pixels).rounded() / pixels
        if !overlayShown && offset == 0 && follower.showing.isEmpty {
            overlay.isHidden = true
            return
        }
        overlayShown = true
        overlay.isHidden = false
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
        // Split any rows that previously shared one TuiStrip but now land on
        // different coordinate baselines so a strip is never stretched or displaced.
        var baselines: [ObjectIdentifier: CGFloat] = [:]
        for item in visible {
            guard let picture = seen[item.id]?.picture else { continue }
            let key = ObjectIdentifier(picture.strip)
            let base = item.y - CGFloat(picture.index) * cell
            if let existing = baselines[key], abs(existing - base) > 0.5 {
                seen[item.id]?.picture = nil
                drawn.remove(item.id)
            } else {
                baselines[key] = base
            }
        }
        draw(visible.map(\.id))
        // A row that changed in place lies over the picture it was part of.
        overlay.layout(visible.sorted { $0.id < $1.id }.compactMap { item in
            seen[item.id]?.picture.map { TuiBandOverlay.Row(picture: $0, y: item.y) }
        }, cell: cell, background: grid.nativeBackgroundColor)
    }

    @discardableResult
    private func process(_ screen: (digest: TuiScreenDigest, content: TerminalContentSnapshot)?, _ now: Double) -> Bool {
        guard overlay != nil, let previous, let content, let (current, next) = screen, let follower,
              current.rows == previous.rows, current.columns == previous.columns else { forget(); return false }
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
        let expectingRedraw = follower.acceptsRedraw(now: now)
        let change = expectingRedraw ? follower.change(previous, current, region: region) : .unchanged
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
            // Reclaim rows evicted from ScrollFollower's ring during long gestures.
            if seen.count > Self.keep + rows.count + 200 {
                let kept = follower.rows()
                let retained = Set(rows).union(kept.above).union(kept.below).union(follower.showing)
                drop(Set(seen.keys).subtracting(retained))
            }
            releaseFarPictures()
            #if DEBUG
            TerminalDiagnostics.bandShifts += 1
            #endif
            return true
        }
        var lost = change == .lost
        if !expectingRedraw, measured, let region {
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
        return false
    }
}

private extension TerminalContentRowSnapshot {
    /// Whether both rows are drawn the same.
    func looks(like other: TerminalContentRowSnapshot) -> Bool {
        cells.elementsEqual(other.cells) { $0.width == $1.width && $0.attribute == $1.attribute && $0.text == $1.text }
    }
}
#else
@MainActor
public enum TerminalScrollCache {
    public static func purgeAll() {}
    public static func purge(forKey _: String) {}
    public static func purge(forPrefix _: String) {}
}
#endif
