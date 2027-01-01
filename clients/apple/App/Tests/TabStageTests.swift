import SessionKit
import SwiftUI
import TerminalKit
import Testing
@testable import Thyra
import ThyraKit

@MainActor
struct TabStageTests {
    private func fixture(_ style: String = "down") throws -> (AppEnvironment, TabStage) {
        let model = layoutFixture()
        model.layout = .init(width: 390, horizontal: .compact, vertical: .regular, phone: true)
        model.installStage(on: try #require(model.settings.value.servers.first), style: style)
        let stage = try #require(model.current?.stage)
        stage.measure(CGSize(width: 390, height: 710), cell: CGSize(width: 8, height: 17))
        return (model, stage)
    }

    @Test func activationPreservesStripAndArchiveIdentity() throws {
        let (model, stage) = try fixture()
        let id = model.selected
        #expect(stage.mode == .split)
        #expect(stage.members.count == 2)
        let first = model.current
        let surfaces = stage.projection
        model.perform("paneDown")
        #expect(model.current !== first)
        #expect(stage.active == "p1")
        #expect(model.current === stage.members["p1"])
        #expect(model.selected == id)
        #expect(model.archive.tabs.count == 1)
        #expect(model.archive.tabs.first?.paneID == "p1")
        #expect(stage.projection == surfaces)
        model.perform("paneUp")
        #expect(model.current === first)
        #expect(Chord("prefix+up", prefix: "ctrl+opt+cmd")?.matches(
            .init(key: "ArrowUp", modifiers: [.control, .option, .command])) == true)
    }

    @Test func stackedRotationAndZoom() throws {
        let (model, stage) = try fixture("right")
        #expect(stage.mode == .stacked)
        stage.move("paneDown")
        stage.measure(.init(width: 800, height: 320), cell: .init(width: 8, height: 17))
        #expect(stage.mode == .split)
        #expect(stage.active == "p1")
        stage.move("paneLeft")
        #expect(stage.active == "p0")
        #expect(model.current === stage.current)
        let (other, zoomed) = try fixture("zoomed")
        zoomed.activate("p1")
        #expect(zoomed.mode == .single("p0"))
        #expect(zoomed.visible.count == 1)
        #expect(other.tabs.count == 1)
    }

    @Test func voiceTargetSurvivesActivationAndCancelsOnClose() throws {
        let (model, stage) = try fixture()
        let target = try #require(model.current)
        target.recorder.handle(.down, tab: target, touchTimestamp: 1)
        stage.activate("p1")
        #expect(model.current?.voiceTarget === target)
        target.recorder.handle(.up, tab: target, touchTimestamp: 1.1)
        #expect(target.recorder.phase == .recording)
        #expect(stage.memberClosed(paneID: "p0"))
        #expect(target.recorder.phase == .idle)
        #expect(model.current?.stage == nil)
        #expect(model.current?.paneID == "p1")
        #expect(model.stages.isEmpty)
        #expect(!stage.memberClosed(paneID: "p1"))
    }

    @Test func closingSplitPanePreservesTabControlOnSurvivor() async throws {
        let (model, stage) = try fixture()
        let host = UUID()
        stage.present(true, from: host)
        // Wait for the stage's async presentation lane to present the lead pane.
        for _ in 0..<20 where model.current?.presented != true {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(model.current?.presented == true)
        // Close the non-active split pane while the stage holds tab control:
        // the surviving pane must remain presented and controlling instead of
        // dropping into follow/observe mode.
        #expect(stage.memberClosed(paneID: "p1"))
        let survivor = try #require(model.current)
        #expect(survivor.paneID == "p0")
        #expect(survivor.stage == nil)
        #expect(survivor.presented)
    }

    @Test func holdDeliversOnlyToOriginalTile() throws {
        let (model, stage) = try fixture()
        let first = try #require(model.current)
        stage.activate("p1")
        let second = try #require(model.current)
        second.recorder.handle(.down, tab: second, touchTimestamp: 1)
        stage.activate("p0")
        second.recorder.handle(.up, tab: second, touchTimestamp: 1.4)
        #expect((second.session.backend as? FakeSession)?.input.contains("Review received") == true)
        #expect((first.session.backend as? FakeSession)?.input.contains("received") == false)
        #expect(stage.recording == nil)
    }
}

extension TabStageTests {
    @Test func dividersAndInactiveTilesUseSeparateBackgrounds() throws {
        let (model, stage) = try fixture()
        let lead = try #require(model.current)
        var appearance = TerminalAppearance()
        appearance.theme = "solarized"
        let controller = TerminalViewController(session: lead.session, appearance: appearance)
        controller.view.frame = CGRect(origin: .zero, size: stage.container)
        var tiles: [String: PaneTile] = [:]
        controller.showStage(active: stage.active, frames: stage.visible,
                             bindings: stage.members.compactMapValues(\.binding), scale: nil) { tiles[$0] = $1 }
        controller.view.layoutIfNeeded()
        let upper = try #require(tiles["p0"]?.view)
        let lower = try #require(tiles["p1"]?.view)
        #expect(lower.frame.minY - upper.frame.maxY == 1)
        #expect(lower.superview?.backgroundColor == UIColor.separator)
        // A viewport blends with its own opaque tile, above the divider canvas.
        let paper = try #require(lower.backgroundColor)
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        #expect(paper.getRed(&red, green: &green, blue: &blue, alpha: &alpha))
        #expect(alpha == 1)
        #expect(red == 0 && (green * 255).rounded() == 43 && (blue * 255).rounded() == 54)
        #expect(abs((lower.subviews.first?.alpha ?? 0) - 0.88) < 0.001)
        #expect(upper.subviews.first?.alpha == 1)
    }

    @Test func diagnosticTargetsUseStableSessionIDs() throws {
        let (model, stage) = try fixture()
        let origin = try #require(model.current?.session.id)
        let target = try #require(stage.members["p1"]?.session.id)
        let trace = MicTrace(session: target)
        let context = RemoteLogContext(device: "test", build: "test")
        func fields(_ event: RemoteLogEvent) throws -> [String: Any] {
            try #require(JSONSerialization.jsonObject(with: context.encode(event)) as? [String: Any])
        }
        let mic = try fields(trace.target)
        #expect(mic["event"] as? String == "mic.target")
        #expect(mic["pane"] as? String == target.uuidString)
        let activation = try fields(.init(name: "stage.activate", session: target,
            stage: .init(tab: stage.id, from: origin, to: target, took: true, focused: false, resized: false)))
        let details = try #require(activation["stage"] as? [String: Any])
        #expect(details["from"] as? String == origin.uuidString)
        #expect(details["to"] as? String == target.uuidString)
        #expect(details["took"] as? Bool == true)
        #expect(details["focused"] as? Bool == false)
        #expect(details["resized"] as? Bool == false)
    }
}
