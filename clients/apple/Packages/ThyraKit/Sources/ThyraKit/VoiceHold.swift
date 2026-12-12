/// A touch starts immediately, so a hold adds no latency. Only its release
/// distinguishes a momentary hold from a latched tap. Ctrl+M always toggles.
public struct VoiceHold: Sendable {
    public enum Phase: Sendable { case idle, starting, recording, tail, releasing, transcribing }
    public enum Action: Sendable { case start, cancel, sendTail, releaseKey, transcribe, close }
    public enum Event: Sendable { case down, up, toggle, ready, stop, tailSent, released, reset }

    public static let repeatInterval = Duration.milliseconds(80)
    public static let tail = Duration.milliseconds(140)
    public static let releaseDelay = Duration.milliseconds(500)
    public private(set) var phase = Phase.idle
    private var down: ContinuousClock.Instant?

    public init() {}

    public mutating func handle(_ event: Event, dictate: Bool, now: ContinuousClock.Instant = .now) -> Action? {
        switch event {
        case .down, .toggle:
            if phase != .idle { return handle(.stop, dictate: dictate) }
            down = event == .down ? now : nil
            phase = .starting
            return .start
        case .up:
            defer { down = nil }
            guard let down, now - down >= .milliseconds(300) else { return nil }
            return handle(.stop, dictate: dictate)
        case .ready where phase == .starting:
            phase = .recording
        case .stop where phase == .starting, .reset:
            self = Self()
            return .cancel
        case .stop where phase == .recording:
            phase = .tail
            return .sendTail
        case .tailSent where phase == .tail:
            phase = dictate ? .transcribing : .releasing
            return dictate ? .transcribe : .releaseKey
        case .released where phase == .releasing:
            return .close
        default: break
        }
        return nil
    }
}
