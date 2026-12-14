import CoreGraphics
import Foundation
import SessionKit
import Testing
@testable import ThyraKit

func splitLayout(_ direction: ThyraRPC.LayoutSplitDirection = .right, ratio: Double = 0.5,
                 zoomed: Bool = false, focused: String = "a") -> ThyraRPC.PaneLayout {
    let area = ThyraRPC.Rect(x: 0, y: 0, width: 100, height: 100)
    let edge = ratio * 100
    let horizontal = direction == .right
    return .init(workspace_id: "w", tab_id: "tab", zoomed: zoomed, area: area, focused_pane_id: focused, panes: [
        .init(pane_id: "a", focused: focused == "a",
              rect: .init(x: 0, y: 0, width: horizontal ? edge : 100, height: horizontal ? 100 : edge)),
        .init(pane_id: "b", focused: focused == "b",
              rect: .init(x: horizontal ? edge : 0, y: horizontal ? 0 : edge,
                          width: horizontal ? 100 - edge : 100, height: horizontal ? 100 : 100 - edge))
    ], splits: [.init(id: "a-b", direction: direction, ratio: ratio, rect: area)])
}

struct StageLayoutTests {
    private func show(_ layout: ThyraRPC.PaneLayout, _ columns: Int, _ rows: Int,
                      _ width: StageLayout.Width = .compact, _ device: StageLayout.Device = .phone) -> StageLayout.Presentation {
        StageLayout(layout).presentation(active: "a", container: CGSize(width: columns * 5, height: rows * 10),
                                          cell: CGSize(width: 5, height: 10), device: device, width: width)
    }

    // paneLayoutSizing.test.ts uses an offset area, odd widths and a one-cell gutter.
    @Test(arguments: [200, 201, 202, 199, 101])
    func browserSplitLayout(width: Double) {
        for ratio in [0.5, 0.3] {
            let left = (width * ratio).rounded()
            let area = ThyraRPC.Rect(x: 1, y: 2, width: width, height: 81)
            let layout = ThyraRPC.PaneLayout(workspace_id: "w", tab_id: "tab", zoomed: false, area: area,
                focused_pane_id: "a", panes: [
                    .init(pane_id: "a", focused: true, rect: .init(x: 1, y: 2, width: left - 1, height: 20)),
                    .init(pane_id: "b", focused: false, rect: .init(x: 1, y: 22, width: left - 1, height: 61)),
                    .init(pane_id: "c", focused: false, rect: .init(x: 1 + left, y: 2, width: width - left, height: 81))
                ], splits: [
                    .init(id: "ab-c", direction: .right, ratio: ratio, rect: area),
                    .init(id: "a-b", direction: .down, ratio: 0.25, rect: .init(x: 1, y: 2, width: left, height: 81))
                ])
            let stage = StageLayout(layout)
            #expect(stage.rects["a"] == CGRect(x: 0, y: 0, width: ratio, height: 0.25))
            #expect(stage.rects["b"] == CGRect(x: 0, y: 0.25, width: ratio, height: 0.75))
            #expect(stage.rects["c"] == CGRect(x: ratio, y: 0, width: 1 - ratio, height: 1))
            #expect(stage.dividers[1].end == CGPoint(x: ratio, y: 0.25))
            let narrow = show(layout, 82, 64)
            #expect(narrow.mode == .single("a") && narrow.showsMiniMap)
        }
    }

    @Test func stacksOnlyNarrowPortraitPairInReadingOrder() {
        let pair = splitLayout()
        let stacked = show(pair, 82, 64)
        #expect(stacked.mode == .stacked)
        #expect(stacked.surface == TerminalSize(columns: 164, rows: 32))
        #expect(stacked.requests["b"] == TerminalSize(columns: 79, rows: 30))
        #expect(stacked.rects["b"] == CGRect(x: 0, y: 0.5, width: 1, height: 0.5))
        #expect(show(pair, 120, 32).mode == .split)
        #expect(show(pair, 82, 64, .compact, .pad).mode == .single("a"))
        #expect(show(splitLayout(ratio: 0.3), 84, 64).surface?.columns == 120)
    }

    @Test func checksUsableGridsAtBothThresholds() {
        let right = splitLayout(), down = splitLayout(.down)
        #expect(show(right, 86, 8).mode == .split)
        #expect(show(right, 85, 8).mode == .single("a"))
        #expect(show(down, 43, 16).requests["a"] == TerminalSize(columns: 40, rows: 6))
        #expect(show(down, 43, 15).mode == .single("a"))
        #expect(show(down, 63, 20, .regular).mode == .split)
        #expect(show(down, 62, 20, .regular).mode == .single("a"))
        #expect(show(down, 63, 19, .regular).mode == .single("a"))
    }

    @Test func staleAndZoomedTreesDoNotMountHiddenMembers() {
        let zoom = show(splitLayout(zoomed: true, focused: "b"), 200, 100)
        #expect(zoom.mode == .single("b") && !zoom.showsMiniMap && zoom.requests["a"] == nil)
        let pair = splitLayout()
        let stale = ThyraRPC.PaneLayout(workspace_id: "w", tab_id: "tab", zoomed: false, area: pair.area,
            focused_pane_id: "a", panes: [pair.panes[0]], splits: pair.splits)
        #expect(StageLayout(stale).rects["a"]?.width == 0.5)
        #expect(show(stale, 200, 100).mode == .single("a"))
    }

    @Test(arguments: [4, 5, 6, 7])
    func capsVisibleTiles(count: Int) {
        var splits: [ThyraRPC.LayoutSplit] = [], panes: [ThyraRPC.LayoutPane] = []
        for index in 0..<count {
            let rect = ThyraRPC.Rect(x: 0, y: Double(index), width: 100, height: 1)
            panes.append(.init(pane_id: index == 0 ? "a" : String(index), focused: index == 0, rect: rect))
            if index < count - 1 {
                let remaining = Double(count - index)
                splits.append(.init(id: String(index), direction: .down, ratio: 1 / remaining,
                                    rect: .init(x: 0, y: rect.y, width: 100, height: remaining)))
            }
        }
        let layout = ThyraRPC.PaneLayout(workspace_id: "w", tab_id: "tab", zoomed: false, area: splits[0].rect,
                                         focused_pane_id: "a", panes: panes, splits: splits)
        #expect(show(layout, 120, 100).showsMiniMap == (count > 4))
        #expect(show(layout, 120, 100, .regular, .pad).showsMiniMap == (count > 6))
    }
}
