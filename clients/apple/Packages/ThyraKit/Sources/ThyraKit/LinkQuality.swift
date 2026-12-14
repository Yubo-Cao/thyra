import Foundation

public struct LinkQuality: Sendable, Equatable {
    public enum Tier: String, Sendable, Equatable {
        case excellent, good, degraded, poor, offline
    }

    public struct ChunkProgress: Sendable, Equatable {
        public let received: Int
        public let total: Int
        public init(received: Int, total: Int) {
            self.received = received
            self.total = total
        }
    }

    public let tier: Tier
    public let rttMs: Int?
    public let lastActivityAgeMs: Int?
    public let connected: Bool
    public let reconnecting: Bool
    public let chunkProgress: ChunkProgress?

    public init(tier: Tier, rttMs: Int?, lastActivityAgeMs: Int?, connected: Bool, reconnecting: Bool,
                chunkProgress: ChunkProgress? = nil) {
        self.tier = tier
        self.rttMs = rttMs
        self.lastActivityAgeMs = lastActivityAgeMs
        self.connected = connected
        self.reconnecting = reconnecting
        self.chunkProgress = chunkProgress
    }

    public static let initial = LinkQuality(tier: .good, rttMs: nil, lastActivityAgeMs: nil,
                                             connected: false, reconnecting: false)
}

struct LinkQualityTracker: Sendable {
    private(set) var srtt: Double?
    private(set) var lastReceivedAt: ContinuousClock.Instant?
    private(set) var missedPings = 0
    var connected = false
    var reconnecting = false
    var chunks: [String: LinkQuality.ChunkProgress] = [:]

    mutating func received(at now: ContinuousClock.Instant = .now) {
        lastReceivedAt = now
        missedPings = 0
    }

    mutating func missedPing() { missedPings += 1 }

    mutating func sample(_ duration: Duration) {
        let seconds = max(0, duration / .seconds(1))
        srtt = srtt.map { 0.75 * $0 + 0.25 * seconds } ?? seconds
    }

    var adaptivePingTimeout: Duration { .seconds(max(10, min(30, (srtt ?? 0) * 6))) }
    var adaptiveForegroundTimeout: Duration { .seconds(max(4, min(12, (srtt ?? 0) * 4))) }

    func adaptiveRpcTimeout(_ configured: Duration) -> Duration {
        guard configured >= .seconds(10) else { return configured }
        return max(configured, .seconds(min(60, 8 + (srtt ?? 0) * 6)))
    }

    func snapshot(terminal: String? = nil, at now: ContinuousClock.Instant = .now) -> LinkQuality {
        let age = lastReceivedAt.map { max(0, Int($0.duration(to: now) / .milliseconds(1))) }
        let ms = srtt.map { Int(($0 * 1000).rounded()) }
        let tier: LinkQuality.Tier
        if !connected { tier = .offline }
        else if missedPings > 0 || (age ?? 0) >= 45_000 { tier = .poor }
        else {
            switch ms ?? 100 {
            case ..<80: tier = .excellent
            case ..<220: tier = .good
            case ..<650: tier = .degraded
            default: tier = .poor
            }
        }
        let progress: LinkQuality.ChunkProgress?
        if let terminal { progress = chunks[terminal] }
        else { progress = chunks.values.first }
        return .init(tier: tier, rttMs: ms, lastActivityAgeMs: age, connected: connected,
                     reconnecting: reconnecting, chunkProgress: progress)
    }
}
