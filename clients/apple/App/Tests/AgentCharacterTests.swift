import Testing
import UIKit

@testable import Thyra

@MainActor
struct AgentCharacterTests {
    private let moods: [AgentMood] = [.working, .background, .blocked, .done, .idle, .error, .still]
    private let brands: [PaneBrand] = [.claude, .codex, .cursor, .gemini, .unknown]

    private func view(_ brand: PaneBrand, _ mood: AgentMood, moves: Bool = true) -> AgentCharacterView {
        let view = AgentCharacterView(frame: CGRect(x: 0, y: 0, width: 16, height: 16))
        view.show(.init(brand: brand, dark: true, side: 16, scale: 3), mood: mood, id: "p1", moves: moves)
        return view
    }

    @Test func everyMoveHasItsKeyframesAndItsPart() {
        for brand in brands {
            for mood in moods {
                let parts = view(brand, mood).parts
                for (part, play) in AgentPlay.cast(brand, mood, arrived: true) {
                    #expect(AgentPlay.tracks[play.track] != nil, "\(play.track)")
                    #expect(parts[part] != nil, "\(brand) \(mood) \(part)")
                    let animations = play.animations(side: 16, rest: .rest, now: 100)
                    #expect(!animations.isEmpty, "\(play.track)")
                    for animation in animations {
                        #expect(animation.keyTimes?.count == animation.values?.count)
                        #expect(animation.timingFunctions?.count == (animation.values?.count ?? 0) - 1)
                        #expect(animation.keyTimes?.first == 0 && animation.keyTimes?.last == 1)
                    }
                }
            }
        }
    }

    @Test func movesOnlyOnScreenAndWhenAllowed() throws {
        func moving(_ view: AgentCharacterView) -> Bool {
            view.parts.values.contains { $0.animationKeys()?.isEmpty == false }
        }
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let still = view(.claude, .working, moves: false), alive = view(.claude, .working)
        #expect(!moving(alive))
        window.addSubview(still)
        window.addSubview(alive)
        #expect(!moving(still))
        #expect(moving(alive) != ProcessInfo.processInfo.isLowPowerModeEnabled)
        alive.removeFromSuperview()
        #expect(!moving(alive))
    }

    @Test func celebratesOnlyAFinishItSaw() {
        #expect(AgentPlay.cast(.claude, .done, arrived: false).isEmpty)
        #expect(AgentPlay.cast(.claude, .done, arrived: true)[.prop]?.once == true)
        #expect(AgentMood(.attention) == .blocked)
        #expect(AgentMood(.sleeping) == .still)
    }

    @Test func neighboursStartApart() {
        let offsets = (0..<20).map { AgentPlay.offset("p\($0)") }
        #expect(offsets.allSatisfy { (0..<48).contains($0) })
        #expect(Set(offsets).count > 15)
    }
}
