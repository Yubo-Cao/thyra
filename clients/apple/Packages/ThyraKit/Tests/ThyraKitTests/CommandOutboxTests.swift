import Foundation
import Synchronization
import Testing
@testable import ThyraKit

@MainActor
func waitForDelivery(_ condition: @MainActor () -> Bool) async throws {
    let limit = ContinuousClock.now + .seconds(5)
    while !condition() {
        guard ContinuousClock.now < limit else { throw ThyraClient.Failure.timedOut }
        try await Task.sleep(for: .milliseconds(5))
    }
}

@MainActor
struct CommandOutboxTests {
    @Test func enqueueReturnsWhileFirstDeliveryIsBlocked() async throws {
        let sent = Mutex<[String]>([])
        let (gate, release) = AsyncStream<Void>.makeStream()
        defer { release.finish() }
        let outbox = CommandOutbox { item in
            sent.withLock { $0.append(item.text) }
            if item.text == "one" { for await _ in gate { break } }
        }
        let one = outbox.enqueue("one")
        let two = outbox.enqueue("two", kind: .paste)
        #expect(one.state == .queued && two.kind == .paste)
        try await waitForDelivery { sent.withLock { $0 == ["one"] } }
        #expect(outbox.pendingCount == 2)
        #expect(outbox.entries[1].state == .queued)
        let cancel = outbox.enqueue("cancel")
        let edit = outbox.enqueue("edit")
        outbox.cancel(cancel.id)
        #expect(outbox.takeForEdit(edit.id) == "edit")
        #expect(outbox.takeForEdit(one.id) == nil)
        release.yield()
        try await waitForDelivery { outbox.pendingCount == 0 }
        #expect(sent.withLock { $0 } == ["one", "two"])
        #expect(outbox.entries.allSatisfy { $0.state == .delivered })
        outbox.clearDelivered()
        #expect(outbox.entries.isEmpty)
    }

    @Test func transientRetryDoesNotReorderAndRecoveryWakesBackoff() async throws {
        let sent = Mutex<[String]>([])
        let outbox = CommandOutbox { item in
            let attempt = sent.withLock { $0.append(item.text); return $0.count }
            if attempt == 1 { throw ThyraClient.Failure.disconnected }
        }
        outbox.enqueue("a")
        outbox.enqueue("b")
        try await waitForDelivery { outbox.entries[0].attempt == 1 && outbox.entries[0].state == .queued }
        #expect(sent.withLock { $0 } == ["a"])
        let start = ContinuousClock.now
        outbox.connectionRecovered()
        try await waitForDelivery { outbox.pendingCount == 0 }
        #expect(start.duration(to: .now) < .seconds(1))
        #expect(sent.withLock { $0 } == ["a", "a", "b"])
    }

    @Test func automaticRetryAndPruning() async throws {
        let outbox = CommandOutbox { item in
            if item.text == "0", item.attempt == 1 { throw URLError(.networkConnectionLost) }
        }
        for i in 0..<7 { outbox.enqueue(String(i)) }
        try await waitForDelivery { outbox.pendingCount == 0 }
        #expect(outbox.entries.map(\.text) == ["3", "4", "5", "6"])
    }

    @Test func acknowledgedPasteCannotBeRetriedOrEditedAfterEnterFails() async throws {
        let sent = Mutex<[String]>([])
        let outbox = CommandOutbox { item in
            sent.withLock { $0.append(item.text) }
            if item.text == "first" { throw PartialSubmission() }
        }
        let head = outbox.enqueue("first", kind: .paste)
        outbox.enqueue("second")
        try await waitForDelivery { outbox.entries.first?.state == .partial }
        outbox.connectionRecovered()
        outbox.retry(head.id)
        #expect(outbox.takeForEdit(head.id) == nil)
        #expect(outbox.entries.map(\.state) == [.partial, .queued])
        #expect(outbox.pendingCount == 2)
        outbox.cancel(head.id)
        try await waitForDelivery { outbox.pendingCount == 0 }
        #expect(sent.withLock { $0 } == ["first", "second"])
    }

    @Test func explicitRetryAfterPermanentError() async throws {
        let failing = Mutex(true)
        let outbox = CommandOutbox { _ in
            if failing.withLock({ $0 }) { throw ThyraClient.Failure.invalidTerminal }
        }
        let item = outbox.enqueue("command")
        try await waitForDelivery {
            if case .failed = outbox.entries[0].state { return true }
            return false
        }
        let original = try #require(outbox.lastAttempt)
        failing.withLock { $0 = false }
        outbox.retry(item.id)
        try await waitForDelivery { outbox.pendingCount == 0 }
        let retried = try #require(outbox.lastAttempt)
        #expect(retried > original)
        #expect(outbox.entries.first?.state == .delivered)
    }
}
