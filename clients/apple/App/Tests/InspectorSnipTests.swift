import PDFKit
import PencilKit
import Testing
import ThyraKit
import UIKit
@testable import Thyra

@MainActor
struct InspectorSnipTests {
    @Test(arguments: [0, 90, 180, 270])
    func pdfMapping(rotation: Int) throws {
        let mark = CGRect(x: 60, y: 120, width: 80, height: 50)
        let data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 480, height: 640)).pdfData { renderer in
            renderer.beginPage()
            UIColor.red.setFill()
            renderer.cgContext.fill(CGRect(x: 60, y: 470, width: 80, height: 50))
        }
        let doc = try #require(PDFDocument(data: data))
        let page = try #require(doc.page(at: 0))
        let crop = CGRect(x: 40, y: 80, width: 360, height: 480)
        page.setBounds(crop, for: .cropBox)
        page.rotation = rotation
        let view = PDFView(frame: CGRect(x: 0, y: 0, width: 720, height: 820))
        view.displayBox = .cropBox
        view.displayMode = .singlePageContinuous
        view.document = doc
        view.scaleFactor = 1.25
        view.layoutDocumentView()
        view.layoutIfNeeded()

        // Expected top-left origin of the red rectangle at each display rotation.
        let offset: CGRect = switch rotation {
        case 90: CGRect(x: 40, y: 20, width: 50, height: 80)
        case 180: CGRect(x: 260, y: 40, width: 80, height: 50)
        case 270: CGRect(x: 390, y: 260, width: 50, height: 80)
        default: CGRect(x: 20, y: 390, width: 80, height: 50)
        }
        let origin = view.convert(crop, from: page).origin
        let selection = offset.applying(CGAffineTransform(scaleX: view.scaleFactor, y: view.scaleFactor))
            .offsetBy(dx: origin.x, dy: origin.y)
        let region = try #require(PDFRegion(view, selection: selection))
        #expect(region.number == 1)
        #expect(abs(region.rect.minX - mark.minX) < 0.01)
        #expect(abs(region.rect.minY - mark.minY) < 0.01)
        #expect(abs(region.rect.width - mark.width) < 0.01)
        #expect(abs(region.rect.height - mark.height) < 0.01)
        #expect(PDFRegion(view, selection: nil)?.rect == crop)
        #expect(PDFRegion(view, selection: view.bounds)?.rect == crop)

        let image = try #require(region.render()?.cgImage)
        #expect(abs(CGFloat(image.width) - offset.width * 3) <= 1)
        #expect(abs(CGFloat(image.height) - offset.height * 3) <= 1)
        let pixel = try #require(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        pixel.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let rgba = try #require(pixel.data?.assumingMemoryBound(to: UInt8.self))
        #expect(rgba[0] > 220 && rgba[1] < 35 && rgba[2] < 35)
    }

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
        let image = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 32)).image { _ in }
        let points = (0...8).map { index in
            PKStrokePoint(location: CGPoint(x: 16 + index * 2, y: 32), timeOffset: Double(index) / 60,
                          size: CGSize(width: 8, height: 8), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        let stroke = PKStroke(ink: PKInk(.pen, color: .red), path: PKStrokePath(controlPoints: points, creationDate: .now))
        let png = await SnipInk.png(image, drawing: PKDrawing(strokes: [stroke]),
                                    viewport: CGRect(x: 0, y: 0, width: 48, height: 64))
        let bitmap = try #require(UIImage(data: png)?.cgImage)
        let pixel = try #require(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        pixel.draw(bitmap, in: CGRect(x: -bitmap.width / 2, y: -bitmap.height / 2, width: bitmap.width, height: bitmap.height))
        let rgba = try #require(pixel.data?.assumingMemoryBound(to: UInt8.self))
        #expect(rgba[0] > 200 && rgba[3] > 200)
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
