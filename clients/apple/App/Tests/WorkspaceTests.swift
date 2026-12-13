import Foundation
import SessionKit
import SwiftUI
import Testing
import ThyraKit
@testable import Thyra

@Test func workspaceCommandsParseArrowNamesAndMatchHardwareKeys() throws {
    for (id, arrow, name) in [("workspacePrevious", UIKeyCommand.inputLeftArrow, "ArrowLeft"),
                              ("workspaceNext", UIKeyCommand.inputRightArrow, "ArrowRight")] {
        let chord = try #require(Chord(AppCommand.bindings[id] ?? "", prefix: ""))
        #expect(chord.commandInput == arrow)
        #expect(chord.matches(.init(key: name, modifiers: [.control, .command])))
        #expect(!chord.matches(.init(key: name, modifiers: .control)))
    }
    #expect(Chord("cmd+ctrl+leftarrow", prefix: "") == nil)
    #expect(Chord("cmd+shift+o", prefix: "")?.matches(.init(key: "O", modifiers: [.command, .shift])) == true)
}

@Test func workspaceCycleSkipsEmptyAndSeparatesIdenticalServerIDs() throws {
    let origin = try #require(URL(string: "http://127.0.0.1"))
    let first = ThyraServerProfile(name: "One", origin: origin)
    let second = ThyraServerProfile(name: "Two", origin: origin)
    let pane = ThyraWorkspaceModel.Pane(id: "a", title: "Shell")
    let other = ThyraWorkspaceModel.Pane(id: "b", title: "Build", focused: true)
    let workspace = ThyraWorkspaceModel.Workspace(id: "w1", title: "Work", tabs: [
        .init(id: "t1", title: "Shell", panes: [pane, other])
    ])
    let a = WorkspaceDestination(server: first, workspace: workspace)
    let b = WorkspaceDestination(server: second, workspace: workspace)
    let empty = WorkspaceDestination(server: first, workspace: .init(id: "w2", title: "Empty", tabs: []))
    let selected = SessionDescriptor.pane(pane, server: first)
    #expect(a.contains(selected))
    #expect(!b.contains(selected))
    #expect(a.destination(recent: [selected]) == pane)
    #expect(b.destination(recent: [selected]) == other)
    #expect(empty.destination(recent: [selected]) == nil)
    for forward in [true, false] {
        #expect(WorkspaceDestination.neighbor(in: [a, empty, b], of: selected, forward: forward)?.id == b.id)
        #expect(WorkspaceDestination.neighbor(in: [a, empty], of: selected, forward: forward) == nil)
        #expect(WorkspaceDestination.neighbor(in: [], of: nil, forward: forward) == nil)
    }
    #expect(WorkspaceDestination.neighbor(in: [a, b], of: .localShell, forward: false)?.id == b.id)
    #expect(WorkspaceDestination.neighbor(in: [a, b], of: nil, forward: true)?.id == a.id)
}
