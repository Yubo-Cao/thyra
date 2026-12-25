import Foundation
import JavaScriptCore
import OSLog

/// The VM is built once on the cooperative pool, then transferred to the main
/// actor. Synchronous input and frame callbacks only ever read the ready value.
@MainActor
public enum TerminalCore {
    private static var loaded: CoreFunctions?
    static var bridge: CoreFunctions? { loaded?.failed == false ? loaded : nil }
    private static let loading = Task { @MainActor in loaded = await load() }

    public static func warmUp() async { await loading.value }

    /// Shared >= 3x viewport history budget for preloads and background refreshes.
    public static func historyBudget(viewportRows: Int, lowBandwidth: Bool, rttMs: Int? = nil) -> Int {
        let safeRows = max(12, viewportRows)
        if let value = bridge?.call("historyBudget", [safeRows, lowBandwidth ? 1 : 0, rttMs ?? 60])?.toInt32(), value > 0 {
            return Int(value)
        }
        return max(safeRows * 3, lowBandwidth ? 120 : 250)
    }

    /// Shared concurrency cap for background refreshes so slow/high-RTT links stay responsive.
    public static func maxRefreshConcurrency(lowBandwidth: Bool, rttMs: Int? = nil) -> Int {
        let rtt = rttMs ?? 60
        if let value = bridge?.call("maxRefreshConcurrency", [lowBandwidth ? 1 : 0, rtt])?.toInt32(), value > 0 {
            return Int(value)
        }
        return (lowBandwidth || rtt >= 180) ? 1 : 2
    }

    @concurrent private static func load() async -> sending CoreFunctions? {
        CoreFunctions(source: TerminalCoreScript.source)
    }
}

/// Each factory returns closures over one pane's state. Keep the function
/// handles, never expose JS values outside TerminalKit or log terminal data.
final class CoreFunctions {
    private static let log = Logger(subsystem: "TerminalKit", category: "termglide")
    private final class Runtime {
        let context: JSContext
        var failed = false
        init(_ context: JSContext) { self.context = context }
    }

    private let runtime: Runtime
    @MainActor var failed: Bool { runtime.failed }
    private var methods: [String: JSValue] = [:]

    convenience init?(source: String) {
        guard let context = JSContext() else {
            Self.log.error("Could not create JavaScriptCore context")
            return nil
        }
        context.evaluateScript(source)
        guard context.exception == nil, let root = context.objectForKeyedSubscript("termglide"),
              let bridge = root.forProperty("bridge"), bridge.isObject else {
            Self.log.error("Could not load termglide")
            return nil
        }
        self.init(bridge, runtime: Runtime(context), names: [
            "follower", "band", "locate", "floating", "momentum", "flickCarry",
            "localScroll", "paneCache", "historyBudget", "maxRefreshConcurrency",
            "echoEnabled", "echo", "undimmedLine", "detect", "selection", "output"
        ])
    }

    private init(_ object: JSValue, runtime: Runtime, names: [String]) {
        self.runtime = runtime
        for name in names { methods[name] = object.forProperty(name) }
    }

    @MainActor @discardableResult
    func call(_ name: String, _ args: [Any] = []) -> JSValue? {
        guard !failed, let method = methods[name] else { return nil }
        let value = method.call(withArguments: args)
        guard runtime.context.exception == nil else {
            Self.log.error("Exception in termglide.\(name, privacy: .public)")
            runtime.context.exception = nil
            runtime.failed = true
            return nil
        }
        return value
    }

    @MainActor func make(_ name: String, _ args: [Any], methods: [String]) -> CoreFunctions? {
        guard let object = call(name, args), object.isObject else { return nil }
        return CoreFunctions(object, runtime: runtime, names: methods)
    }
}

@MainActor
struct CoreMomentum {
    private let curve: CoreFunctions

    init?(from: Double, velocity: Double, now: Double, rowHeight: Double, scale: Double) {
        guard let curve = TerminalCore.bridge?.make("momentum", [from, velocity, now * 1000, rowHeight, scale],
                                                    methods: ["frame"]) else { return nil }
        self.curve = curve
    }

    func frame(_ now: Double) -> (position: Double, velocity: Double, destination: Double)? {
        guard let a = curve.call("frame", [now * 1000])?.toArray() as? [Double], a.count == 3 else { return nil }
        return (a[0], a[1], a[2])
    }
}

@MainActor
struct CoreFlick {
    private let carry: CoreFunctions?

    init(speed: Double, now: Double, rowHeight: Double) {
        carry = TerminalCore.bridge?.make("flickCarry", [rowHeight], methods: ["catchFlick", "move", "release"])
        carry?.call("catchFlick", [speed, now * 1000])
    }

    func move(now: Double) { carry?.call("move", [now * 1000]) }
    func release(_ speed: Double) -> Double { carry?.call("release", [speed])?.toDouble() ?? speed }
}

/// Shared main-screen smooth scroll model (`termglide.LocalScrollModel`) used
/// identically on web and Apple so boundary clamping, momentum, coverage clamping,
/// and >= 2x prefetch watermarks stay in lockstep across platforms.
@MainActor
final class CoreLocalScroll {
    struct Frame: Equatable {
        let shownTop: Double
        let wantedTop: Double
        let commitTop: Int
        let offsetRows: Double
        let active: Bool
        let velocity: Double
        let atTop: Bool
        let atBottom: Bool
    }

    struct PrefetchWindow: Equatable {
        let needed: Bool
        let start: Int
        let end: Int
        let lowWatermark: Int
        let highWatermark: Int
    }

    private let model: CoreFunctions

    init?(rows: Int, total: Int, top: Double, rowHeight: Double, scale: Double, now: Double,
          availableStart: Int? = nil, availableEnd: Int? = nil, dragging: Bool = false) {
        let startArg: Any = availableStart ?? NSNull()
        let endArg: Any = availableEnd ?? NSNull()
        guard let model = TerminalCore.bridge?.make(
            "localScroll",
            [rows, total, top, rowHeight, scale, now * 1000, startArg, endArg, dragging ? 1 : 0],
            methods: ["sync", "touch", "drag", "release", "nudge", "jumpTo", "frame", "prefetch"]
        ) else { return nil }
        self.model = model
    }

    func sync(rows: Int, total: Int, availableStart: Int? = nil, availableEnd: Int? = nil, anchorTop: Double? = nil) {
        let args: [Any] = [
            rows,
            total,
            availableStart ?? NSNull(),
            availableEnd ?? NSNull(),
            anchorTop ?? NSNull(),
        ]
        model.call("sync", args)
    }

    func touch(now: Double) { model.call("touch", [now * 1000]) }
    func drag(_ deltaRows: Double, now: Double) { model.call("drag", [deltaRows, now * 1000]) }
    func release(velocity: Double, now: Double) { model.call("release", [velocity, now * 1000]) }
    func nudge(_ deltaRows: Double, now: Double) { model.call("nudge", [deltaRows, now * 1000]) }
    func jumpTo(_ top: Double) { model.call("jumpTo", [top]) }

    func frame(now: Double) -> Frame? {
        guard let raw = model.call("frame", [now * 1000])?.toArray(), raw.count >= 8,
              let shownTop = (raw[0] as? NSNumber)?.doubleValue,
              let wantedTop = (raw[1] as? NSNumber)?.doubleValue,
              let commitTop = (raw[2] as? NSNumber)?.intValue,
              let offsetRows = (raw[3] as? NSNumber)?.doubleValue,
              let activeNum = (raw[4] as? NSNumber)?.intValue,
              let velocity = (raw[5] as? NSNumber)?.doubleValue,
              let atTopNum = (raw[6] as? NSNumber)?.intValue,
              let atBottomNum = (raw[7] as? NSNumber)?.intValue else { return nil }
        return Frame(
            shownTop: shownTop,
            wantedTop: wantedTop,
            commitTop: commitTop,
            offsetRows: offsetRows,
            active: activeNum == 1,
            velocity: velocity,
            atTop: atTopNum == 1,
            atBottom: atBottomNum == 1
        )
    }

    func prefetch(latencyMs: Double = 60, minScreens: Int = 2) -> PrefetchWindow? {
        guard let raw = model.call("prefetch", [latencyMs, minScreens])?.toArray(), raw.count >= 5,
              let needed = (raw[0] as? NSNumber)?.intValue,
              let start = (raw[1] as? NSNumber)?.intValue,
              let end = (raw[2] as? NSNumber)?.intValue,
              let low = (raw[3] as? NSNumber)?.intValue,
              let high = (raw[4] as? NSNumber)?.intValue else { return nil }
        return PrefetchWindow(
            needed: needed == 1,
            start: start,
            end: end,
            lowWatermark: low,
            highWatermark: high
        )
    }
}
