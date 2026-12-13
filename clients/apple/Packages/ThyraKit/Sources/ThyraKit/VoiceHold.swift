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

    private var capturing = false
    private var releasedEarly = false

    public init() {}

    /// Permission dialogs must remain cancellable. Once input is flowing, a
    /// completed hold should drain its audio even if the host is still starting.
    public mutating func captureBegan() { capturing = phase == .starting }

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
        case .stop where phase == .starting && capturing && !releasedEarly:
            releasedEarly = true
            return .sendTail
        case .ready where phase == .starting:
            phase = releasedEarly ? .tail : .recording
            if releasedEarly && !capturing { return handle(.tailSent, dictate: dictate) }
        case .tailSent where phase == .starting && releasedEarly:
            capturing = false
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
