import Foundation
import SessionKit

/// Builds `local` sessions rooted at `home` (the app's Documents). TODO(LocalShell agent): implement.
public struct LocalShellProvider: SessionProvider {
    public let kind = SessionDescriptor.Kind.local
    public let home: URL
    /// Lets applets such as `ssh` and `thyra` open new sessions in the app (descriptor -> opened).
    public let openSession: @Sendable (SessionDescriptor) async -> Void

    public init(home: URL, openSession: @escaping @Sendable (SessionDescriptor) async -> Void = { _ in }) {
        self.home = home
        self.openSession = openSession
    }

    @MainActor public func makeSession(for descriptor: SessionDescriptor) throws -> any TerminalSession {
        throw LocalShellError.notImplemented
    }
}

public enum LocalShellError: Error, Equatable, Sendable { case notImplemented }
