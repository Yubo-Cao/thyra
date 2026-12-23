import Foundation
import SwiftTerm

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
    static let minimumNonBlankMatches = 3
    static let minimumNonBlankRatio = 0.55
    static let minimumTotalRatio = 0.5

    /// Finds a whole-line scroll inside the band of rows that changed between
    /// two screens while the rows above and below it stayed put. A nonzero
    /// `preferredSign` (the wheel's way: -1 into history, +1 toward newer
    /// content) accepts only shifts that way, so streaming output never
    /// reads as the scroll.
    static func detect(_ previous: TuiScreenDigest, _ current: TuiScreenDigest,
                       preferredSign: Int = 0, expectedShift: Int = 0) -> TuiScrollRegionShift? {
        detect(prevHashes: previous.hashes, currHashes: current.hashes, prevNonBlank: previous.nonBlank,
               currNonBlank: current.nonBlank, preferredSign: preferredSign, expectedShift: expectedShift)
    }

    static func detect(prevHashes: [Int], currHashes: [Int], prevNonBlank: [Bool], currNonBlank: [Bool],
                       preferredSign: Int = 0, expectedShift: Int = 0) -> TuiScrollRegionShift? {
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

        let limit = height - minimumRegionRows
        let sign = preferredSign.signum()
        var best: (shift: Int, nonBlank: Int)?
        if limit >= 1 {
            for k in 1...limit {
                for shift in [-k, k] {
                    if sign != 0, shift.signum() != sign { continue }
                    let score = scoreShift(prevHashes: prevHashes, currHashes: currHashes, prevNonBlank: prevNonBlank,
                                           currNonBlank: currNonBlank, regionTop: regionTop,
                                           regionBottom: regionBottom, shift: shift)
                    guard score > 0 else { continue }
                    if let best, score < best.nonBlank || (score == best.nonBlank &&
                        abs(shift - expectedShift) >= abs(best.shift - expectedShift)) { continue }
                    best = (shift, score)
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

    /// A large replacement can lose all overlap. Ignore isolated edits,
    /// text filling blank rows and output moving against the wheel.
    static func lostOverlap(_ previous: TuiScreenDigest, _ current: TuiScreenDigest,
                            region: ClosedRange<Int>?, preferredSign: Int) -> Bool {
        let rows = region ?? 0...(current.rows - 1)
        let changed = rows.filter { previous.nonBlank[$0] && previous.hashes[$0] != current.hashes[$0] }
        guard changed.count >= minimumNonBlankMatches,
              rows.filter({ previous.hashes[$0] != current.hashes[$0] }).count >= minimumRegionRows
        else { return false }
        return preferredSign == 0 || detect(previous, current, preferredSign: -preferredSign) == nil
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
