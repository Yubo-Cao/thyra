import Foundation
import Testing
@testable import ThyraKit

@Test @MainActor func notificationWireAndNavigation() throws {
    let payload = #"{"profile_id":"server","badge":2,"notification":{"id":"abc","kind":"agent_needs_approval","title":"Claude","body":"Proceed?","target":{"connection_id":"local","connection_generation":1,"workspace_id":"w","tab_id":"t","pane_id":"p"}}}"#
    let push = try JSONDecoder().decode(ThyraRPC.ServerPush.self, from: Data(payload.utf8))
    guard case .notificationPush(let item) = push else { Issue.record("Unexpected push"); return }
    #expect(item.notification?.kind == .agentNeedsApproval)
    let target = try #require(item.notification?.target)
    var pane = ThyraWorkspaceModel.Pane(id: "terminal", title: "Tests")
    pane.paneID = "p"
    let tab = ThyraWorkspaceModel.Tab(id: "t", title: "Tab", panes: [pane])
    let workspace = ThyraWorkspaceModel.Workspace(id: "w", title: "Workspace", tabs: [tab])
    #expect(ThyraWorkspaceModel.findPane(target, in: [workspace]) == pane)
    #expect(ThyraWorkspaceModel.findPane(target, in: [.init(id: "other", title: "", tabs: [tab])]) == nil)
}

@Test func webPushRFC8291() throws {
    let record = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    let key = try WebPush.decode("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")
    let auth = try WebPush.decode("BTBZMqHH6r4Tts7J_aSIgg")
    let decrypted = try WebPush.decrypt(record, privateKey: key, auth: auth)
    #expect(String(decoding: decrypted, as: UTF8.self) == "When I grow up, I want to be a watermelon")
    for invalid in ["", "AB", String(record.dropLast(4)), "A" + record.dropFirst()] {
        #expect(throws: (any Error).self) { try WebPush.decrypt(invalid, privateKey: key, auth: auth) }
    }
}

@Test func senderCannotChooseProfileOrActions() throws {
    let key = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    let external = try PushGrant(name: "Builds", applicationServerKey: key)
    let data = Data(#"{"title":"A","body":"B","category":"agent_needs_approval","profile_id":"other","badge":1}"#.utf8)
    let preview = try external.presentation(data)
    #expect(preview.sender == "Builds")
    #expect(preview.category.isEmpty)
    #expect(preview.push == nil)
    let paired = try PushGrant(name: "Host", applicationServerKey: key, profile: "one", origin: URL(string: "https://host.example"))
    #expect(throws: WebPushError.wrongProfile) { try paired.presentation(data) }
    let sub = try paired.subscription(relay: "https://relay.example")
    #expect(try WebPush.decode(sub.keys.auth).count == 16)
    #expect(try WebPush.decode(sub.keys.p256dh).count == 65)
    #expect(throws: (any Error).self) { try PushGrant(name: "Bad", applicationServerKey: "invalid") }
}
