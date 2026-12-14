import CoreGraphics
import Foundation
import SessionKit

/// The tab's unit-square geometry, independent of the device that last sized it.
/// Keys are stable pane IDs. Keep this projection for mini-maps and transitions,
/// even when the local presentation has to rearrange or hide tiles.
public struct StageLayout: Sendable {
    public struct Divider: Sendable, Equatable {
        public let id: String
        public let start: CGPoint
        public let end: CGPoint
    }

    public enum Mode: Sendable, Equatable { case split, stacked, single(String) }
    public enum Device: Sendable { case phone, pad }
    public enum Width: Sendable { case compact, regular }

    public struct Presentation: Sendable, Equatable {
        public let mode: Mode
        public let showsMiniMap: Bool
        /// Only the visible tiles, in normalized local coordinates.
        public let rects: [String: CGRect]
        public let dividers: [Divider]
        /// Commit this surface on the lead. Single mode uses ordinary pane sizing.
        public let surface: TerminalSize?
        /// Initial requests. Once streaming, activate a tile at its actual frame size.
        public let requests: [String: TerminalSize]
    }

    public let rects: [String: CGRect]
    public let dividers: [Divider]
    public let zoomed: Bool
    private let focused: String
    private let complete: Bool
    private static let unit = CGRect(x: 0, y: 0, width: 1, height: 1)

    /// Port of web browserSplitLayout. Only use integer cells to identify
    /// ancestors and sides of a split, never to choose a projected split ratio.
    public init(_ layout: ThyraRPC.PaneLayout) {
        zoomed = layout.zoomed
        focused = layout.focused_pane_id
        let area = layout.area
        let splits = layout.splits
        let projectable = !layout.zoomed && !splits.isEmpty && splits.count == layout.panes.count - 1 &&
            splits.allSatisfy { ($0.direction == .right || $0.direction == .down) &&
                $0.ratio > 0 && $0.ratio < 1 && $0.rect.width > 0 && $0.rect.height > 0 }

        func project(_ rect: ThyraRPC.Rect, ancestors: Int) -> CGRect {
            guard projectable else {
                guard area.width > 0, area.height > 0 else { return .zero }
                return CGRect(x: (rect.x - area.x) / area.width, y: (rect.y - area.y) / area.height,
                              width: rect.width / area.width, height: rect.height / area.height)
            }
            let x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
            var result = Self.unit
            for split in splits.prefix(ancestors) {
                let parent = split.rect
                guard x >= parent.x, x < parent.x + parent.width,
                      y >= parent.y, y < parent.y + parent.height else { continue }
                let right = split.direction == .right
                let offset = right ? x - parent.x : y - parent.y
                let extent = right ? parent.width : parent.height
                let first = offset < (extent * split.ratio).rounded()
                let parts = result.divided(atDistance: (right ? result.width : result.height) * split.ratio,
                                           from: right ? .minXEdge : .minYEdge)
                result = first ? parts.slice : parts.remainder
            }
            return result
        }

        rects = Dictionary(layout.panes.map { ($0.pane_id, project($0.rect, ancestors: splits.count)) },
                           uniquingKeysWith: { first, _ in first })
        complete = projectable && rects.count == layout.panes.count && Set(rects.values).count == rects.count
        dividers = complete ? splits.enumerated().map { index, split in
            let parent = project(split.rect, ancestors: index)
            if split.direction == .right {
                let x = parent.minX + parent.width * split.ratio
                return Divider(id: split.id, start: CGPoint(x: x, y: parent.minY), end: CGPoint(x: x, y: parent.maxY))
            }
            let y = parent.minY + parent.height * split.ratio
            return Divider(id: split.id, start: CGPoint(x: parent.minX, y: y), end: CGPoint(x: parent.maxX, y: y))
        } : []
    }

    /// Both measurements are in points. Device controls the tile cap, width
    /// class controls readability. Pass the selected pane even on a stale tree.
    public func presentation(active: String, container: CGSize, cell: CGSize,
                             device: Device, width: Width) -> Presentation {
        func cells(_ extent: CGFloat, _ unit: CGFloat) -> Int {
            guard extent.isFinite, unit.isFinite, unit > 0 else { return 1 }
            return Int(max(1, min(1000, extent / unit)))
        }
        let grid = TerminalSize(columns: cells(container.width, cell.width), rows: cells(container.height, cell.height))
        func single() -> Presentation {
            let id = zoomed && !focused.isEmpty ? focused : active
            return Presentation(mode: .single(id), showsMiniMap: !zoomed && rects.count > 1,
                                rects: [id: Self.unit], dividers: [], surface: nil, requests: [id: grid])
        }
        guard complete, rects[active] != nil, rects.count > 1, rects.count <= (device == .phone ? 4 : 6)
        else { return single() }

        // Herdr reserves three columns and two rows of split chrome per tile.
        func requests(in surface: TerminalSize) -> [String: TerminalSize] {
            rects.mapValues { rect in
                TerminalSize(columns: max(1, Int((Double(surface.columns) * rect.width).rounded(.down)) - 3),
                             rows: max(1, Int((Double(surface.rows) * rect.height).rounded(.down)) - 2))
            }
        }
        let sizes = requests(in: grid)
        // Keep a simple horizontal pair side by side on a landscape phone
        // or a full-width tablet, including the 667pt phone at 14pt type.
        // A narrow multitasking window and nested trees keep the usual floor.
        let rightPair = rects.count == 2 && dividers.first?.start.x == dividers.first?.end.x
        let widePair = rightPair && container.width >= 600 &&
            (device == .pad || container.width > container.height)
        let minCols = widePair ? (width == .compact ? 30 : 40) : (width == .compact ? 40 : 60)
        let minRows = width == .compact ? 6 : 8
        if sizes.values.allSatisfy({ $0.columns >= minCols && $0.rows >= minRows }) {
            return Presentation(mode: .split, showsMiniMap: false, rects: rects, dividers: dividers,
                                surface: grid, requests: sizes)
        }
        guard device == .phone, container.height > container.width, rects.count == 2,
              let divider = dividers.first, divider.start.x == divider.end.x,
              sizes.values.contains(where: { $0.columns < 40 }), grid.rows / 2 - 2 >= minRows,
              let widest = rects.values.map(\.width).max(), widest > 0 else { return single() }
        let surface = TerminalSize(columns: cells(CGFloat(grid.columns), widest), rows: grid.rows / 2)
        let stacked = rects.mapValues { CGRect(x: 0, y: $0.minX == 0 ? 0 : 0.5, width: 1, height: 0.5) }
        let line = Divider(id: divider.id, start: CGPoint(x: 0, y: 0.5), end: CGPoint(x: 1, y: 0.5))
        return Presentation(mode: .stacked, showsMiniMap: false, rects: stacked, dividers: [line],
                            surface: surface, requests: requests(in: surface))
    }
}
