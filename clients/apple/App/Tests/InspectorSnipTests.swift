import PDFKit
import Testing
import ThyraKit
import UIKit
@testable import Thyra

@MainActor
struct InspectorSnipTests {
    @Test func caption() {
        #expect(SnipCaption.format(path: "/repo/docs/Guide.pdf", checkout: "/repo", page: 3,
                                   note: "  Check this  ") == "(docs/Guide.pdf p.3) Check this")
        #expect(SnipCaption.format(path: "main.swift", checkout: "/repo", page: nil, note: " ") == "(main.swift)")
        #expect(SnipCaption.format(path: "/repo2/x\ny.png", checkout: "/repo", page: nil,
                                   note: "one\rtwo") == "(/repo2/x y.png) one two")
    }

    #if DEBUG
    @Test func insertion() async throws {
        let model = layoutFixture()
        let server = try #require(model.settings.value.servers.first)
        let pane = ThyraWorkspaceModel.Pane(id: "p0", title: "Atlas")
        let other = ThyraWorkspaceModel.Pane(id: "p1", title: "Other")
        model.workspace(server).restoreSnapshot([.init(id: "w", title: "Studio", tabs: [
            .init(id: "t", title: "Shell", panes: [pane, other])
        ])])
        model.showPane(pane, on: server)
        let tab = try #require(model.current)
        let fake = try #require(tab.session.backend as? FakeSession)
        model.inspect(.init(path: "docs/Guide.pdf"))
        guard case .inspector(let route) = model.panel else {
            Issue.record("Expected the file inspector")
            return
        }
        let png = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 32)).pngData { renderer in
            renderer.fill(renderer.format.bounds)
        }
        let caption = "(docs/Guide.pdf p.3) See here"
        let path = "'/tmp/Atlas preview.png'"
        model.showPane(other, on: server)
        try await model.imageInsertion.insert(png, caption: caption, from: route, in: model)
        #expect(fake.history.last == "pane.attach_image p0")
        #expect(fake.input == path + " " + caption)
        #expect((model.current?.session.backend as? FakeSession)?.input == "")

        model.select(tab.id)
        tab.compose()
        try await model.imageInsertion.insert(png, caption: caption, from: route, in: model)
        #expect(tab.thumbnails.map(\.path) == [path])
        #expect(tab.composerDraft == path + " " + caption + " ")
        #expect(fake.input == path + " " + caption)
    }
    #endif
}
