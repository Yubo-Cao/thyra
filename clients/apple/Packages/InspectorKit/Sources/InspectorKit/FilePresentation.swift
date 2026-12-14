#if canImport(UIKit)
import SwiftUI
import QuickLook

public struct QuickLookPreview: UIViewControllerRepresentable {
    let file: TemporaryFile
    public init(_ file: TemporaryFile) { self.file = file }

    public final class Source: NSObject, QLPreviewControllerDataSource {
        let file: TemporaryFile
        init(_ file: TemporaryFile) { self.file = file }
        public func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        public func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            file.url as NSURL
        }
    }

    public func makeCoordinator() -> Source { Source(file) }
    public func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }
    public func updateUIViewController(_ controller: QLPreviewController, context: Context) {}
}

public struct FileExport: UIViewControllerRepresentable {
    let file: TemporaryFile
    let share: Bool
    public init(_ file: TemporaryFile, share: Bool) {
        self.file = file
        self.share = share
    }
    public func makeUIViewController(context: Context) -> UIViewController {
        if share { return UIActivityViewController(activityItems: [file.url], applicationActivities: nil) }
        return UIDocumentPickerViewController(forExporting: [file.url], asCopy: true)
    }
    public func updateUIViewController(_ controller: UIViewController, context: Context) {}
}
#endif
