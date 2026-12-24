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
            "follower", "band", "locate", "floating", "momentum", "flickCarry", "echoEnabled", "echo",
            "undimmedLine", "detect", "selection", "output"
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
