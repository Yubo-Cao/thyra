import UIKit

/// One part's move: keyframes shared with the web, how long they take, and
/// whether they repeat.
struct AgentPlay {
    /// A part's place, in shares of the icon and degrees.
    struct Pose: Equatable {
        var x = 0.0, y = 0.0, turn = 0.0, spin = 0.0, width = 1.0, height = 1.0
        static let rest = Pose()

        func transform(in side: CGFloat) -> CATransform3D {
            var transform = CATransform3DMakeTranslation(x * side, y * side, 0)
            transform = CATransform3DRotate(transform, turn * .pi / 180, 0, 0, 1)
            return CATransform3DScale(transform, width, height, 1)
        }
    }

    struct Track: Decodable {
        let pose: [[Double]]
        let fade: [[Double]]
    }

    static let tracks: [String: Track] = {
        do { return try JSONDecoder().decode([String: Track].self, from: Data(AgentCharacterMotion.json.utf8)) }
        catch { preconditionFailure("AgentCharacterMotion: \(error)") }
    }()

    let track: String
    let seconds: Double
    var once = false
    /// Claude is pixel art: it steps where the others glide.
    var stepped = false
    /// Seconds into the loop this part runs ahead of the others.
    var lead = 0.0

    /// Seconds into its loop an icon starts, so that a list never moves as one.
    static func offset(_ id: String) -> Double {
        Double(id.utf8.reduce(UInt32(7)) { ($0 ^ UInt32($1)) &* 16_777_619 } >> 8 % 480) / 10
    }

    /// The pose a failed agent lies in.
    static func fallen(_ brand: PaneBrand?, _ mood: AgentMood) -> Pose {
        guard mood == .error else { return .rest }
        return switch brand {
        case .claude: Pose(y: 0.0625, turn: 180)
        case .codex: Pose(y: 0.21, width: 1.12, height: 0.58)
        case .cursor: Pose(y: 0.08, turn: 100, width: 0.9, height: 0.9)
        default: Pose(y: 0.12, turn: 24)
        }
    }

    /// Who does what in a mood, as AgentCharacter.css assigns it.
    static func cast(_ brand: PaneBrand, _ mood: AgentMood, arrived: Bool) -> [AgentCharacterView.Part: AgentPlay] {
        let claude = brand == .claude
        func play(_ track: String, _ seconds: Double, once: Bool = false) -> AgentPlay {
            AgentPlay(track: track, seconds: seconds, once: once, stepped: claude)
        }
        switch (mood, brand) {
        case (.working, .claude):
            var even = play("claude-step", 4)
            even.lead = 0.2
            return [.move: play("claude-scuttle", 12), .pose: play("claude-tricks", 12),
                    .torso: play("claude-crouch", 12), .eyes: play("claude-glance", 12),
                    .leftArm: play("claude-arm-left", 12), .rightArm: play("claude-arm-right", 12),
                    .leftLeg: play("claude-step", 4), .rightLeg: play("claude-step", 4), .evenLegs: even]
        case (.working, .codex):
            return [.move: play("codex-bounce", 12), .pose: play("codex-jelly", 12), .blossom: play("codex-spin", 12),
                    .face: play("codex-look", 12), .dash: play("codex-type", 12)]
        case (.working, .cursor):
            return [.cube: play("cursor-cube", 12), .cubeTurn: play("cursor-turn", 12), .pointer: play("cursor-pointer", 12),
                    .click: play("cursor-click", 12)]
        case (.working, _):
            return [.move: play("hop", 12), .pose: play("fidget", 12)]
        case (.background, _):
            let doze = AgentPlay(track: "doze", seconds: 16)
            return switch brand {
            case .claude: [.prop: doze, .torso: play("claude-sit", 16), .eyes: play("claude-sleepy", 16),
                           .mouth: play("claude-yawn", 16), .leftLeg: play("claude-tap", 16)]
            case .codex: [.prop: doze, .pose: play("codex-sag", 16), .chevron: play("codex-sleepy", 16),
                          .dash: play("codex-yawn", 16)]
            case .cursor: [.prop: doze, .pose: play("cursor-roll", 16)]
            default: [.prop: doze, .pose: play("nod", 16)]
            }
        case (.blocked, .claude):
            return [.prop: AgentPlay(track: "jump", seconds: 5), .move: play("claude-jump", 5),
                    .leftArm: play("claude-wave", 5), .eyes: play("claude-plead", 5)]
        case (.blocked, _):
            var parts: [AgentCharacterView.Part: AgentPlay] = [
                .prop: play("jump", 5), .move: play("jump", 5), .pose: play("shake", 5),
            ]
            if brand == .codex { parts[.face] = play("codex-peek", 5) }
            if brand == .cursor {
                parts[.cube] = play("cursor-hide", 5)
                parts[.pointer] = play("cursor-poke", 5)
                parts[.click] = play("cursor-poke-click", 5)
            }
            return parts
        case (.idle, _):
            return switch brand {
            case .claude: [.eyes: play("blink", 11)]
            case .codex: [.chevron: play("blink", 11)]
            case .cursor: [.cubeTurn: play("cursor-glance", 16)]
            default: [:]
            }
        case (.done, _) where arrived:
            var parts: [AgentCharacterView.Part: AgentPlay] = [
                .prop: AgentPlay(track: "sparks", seconds: 1.6, once: true),
                .move: play(claude ? "claude-cheer" : "cheer", 1.6, once: true),
                .pose: play(claude ? "claude-twirl" : "twirl", 1.6, once: true),
            ]
            if brand == .cursor {
                parts[.pose] = nil
                parts[.cubeTurn] = play("cursor-tumble", 1.6, once: true)
            }
            if claude {
                parts[.leftArm] = play("claude-arms-up", 1.6, once: true)
                parts[.rightArm] = parts[.leftArm]
            }
            return parts
        case (.error, _):
            var parts: [AgentCharacterView.Part: AgentPlay] = [:]
            if arrived { parts[.pose] = play("topple", 1.6, once: true) }
            if claude {
                parts[.leftLeg] = play("claude-twitch", 7)
                parts[.evenLegs] = parts[.leftLeg]
            }
            return parts
        case (.done, _), (.still, _): return [:]
        }
    }

    /// The keyframes as animations, one for each thing that changes. `rest` is
    /// where the part stands without them; `now` places it in its loop, so an
    /// icon that comes back on screen goes on where it would have been.
    func animations(side: CGFloat, rest: Pose, now: CFTimeInterval) -> [CAKeyframeAnimation] {
        guard let track = Self.tracks[track] else { return [] }
        let poses = Self.closed(track.pose, with: [rest.x, rest.y, rest.turn, rest.spin, rest.width, rest.height])
        let paths: [(String, Double)] = [
            ("transform.translation.x", side), ("transform.translation.y", side),
            ("transform.rotation.z", .pi / 180), ("transform.rotation.y", .pi / 180),
            ("transform.scale.x", 1), ("transform.scale.y", 1),
        ]
        var result: [CAKeyframeAnimation] = []
        for (index, path) in paths.enumerated() {
            let frames = poses.map { (at: $0[0], value: $0[index + 1] * path.1, easing: $0[7]) }
            if frames.contains(where: { $0.value != (index < 4 ? 0 : 1) }) {
                result.append(animation(path.0, frames, now))
            }
        }
        let fades = Self.closed(track.fade, with: [1])
        if !fades.isEmpty {
            result.append(animation("opacity", fades.map { (at: $0[0], value: $0[1], easing: $0[2]) }, now))
        }
        return result
    }

    /// Keyframes that say nothing about their start or end rest there.
    private static func closed(_ frames: [[Double]], with rest: [Double]) -> [[Double]] {
        guard let first = frames.first, let last = frames.last else { return [] }
        return (first[0] > 0 ? [[0] + rest + [-1]] : []) + frames + (last[0] < 1 ? [[1] + rest + [-1]] : [])
    }

    private func animation(_ path: String, _ frames: [(at: Double, value: Double, easing: Double)],
                           _ now: CFTimeInterval) -> CAKeyframeAnimation {
        let names: [CAMediaTimingFunctionName] = [.default, .linear, .easeIn, .easeOut]
        var values: [Double] = [], times: [NSNumber] = [], timings: [CAMediaTimingFunction] = []
        for (index, frame) in frames.enumerated() {
            values.append(frame.value)
            times.append(frame.at as NSNumber)
            guard index + 1 < frames.count else { break }
            let easing = Int(frame.easing)
            if easing == 4 || (easing < 0 && stepped) {
                // Hold, then change at once.
                values.append(frame.value)
                times.append(frames[index + 1].at as NSNumber)
                timings += [.init(name: .linear), .init(name: .linear)]
            } else {
                // The last of the generated easings is the tumble's own.
                timings.append(easing == 5 ? .init(controlPoints: 0.5, 0, 0.45, 1) : .init(name: names[max(0, easing)]))
            }
        }
        let animation = CAKeyframeAnimation(keyPath: path)
        animation.values = values
        animation.keyTimes = times
        animation.timingFunctions = timings
        animation.duration = seconds
        // Half the display's rate is plenty for an icon, and easier on the battery.
        animation.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 30, preferred: 30)
        if once {
            animation.fillMode = .forwards
            animation.isRemovedOnCompletion = false
        } else {
            animation.repeatCount = .infinity
            animation.timeOffset = (now + lead).truncatingRemainder(dividingBy: seconds)
        }
        return animation
    }
}
