import UIKit

struct InspectorSnip: Identifiable {
    let id = UUID()
    let image: UIImage
    let kind: RemoteLogEvent.Snip.Kind
    var page: Int?

    func log(_ action: RemoteLogEvent.Snip.Action, bytes: Int) {
        Logger.events.continuation.yield(.init(name: "inspector.snip", snip: .init(
            kind: kind, page: page, bytes: bytes, action: action)))
    }
}
