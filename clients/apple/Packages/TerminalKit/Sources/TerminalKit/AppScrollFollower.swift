import Foundation

/// Positive travel reveals older rows. Only a gesture or its release curve
/// moves the picture. Repaints move the origin underneath it.
struct AppScrollFollower<Row> {
    private(set) var wanted = 0.0
    private(set) var shown = 0.0
    private(set) var drawn = 0
    private(set) var requested = 0
    private(set) var rowsPerWheel: Int
    private(set) var above: [Row] = []
    private(set) var below: [Row] = []
    private(set) var momentum: ScrollMomentum?
    private(set) var dragging = true
    private var height: Int
    private let rowHeight: Double
    private let scale: Double
    private var latency: Double
    private var lastWanted = 0.0
    private var lastFrame: Double
    private var lastMove: Double
    private var velocity = 0.0
    private var direction = 0
    private var extreme = 0.0
    private var blocked = 0

    private struct Flight {
        var rows: Int
        let sent: Double
    }
    private var flights: [Flight] = []
    private var receivedRows = false
    private var lastProgress = 0.0
    private var lastSent = 0.0
    private var burstOrigin = 0
    private var burstWheels = 0
    private var mixed = false

    init(height: Int, rowHeight: Double, scale: Double, now: Double,
         roundTripMs: Int?, rowsPerWheel: Int = 1) {
        self.height = max(1, height)
        self.rowHeight = rowHeight
        self.scale = scale
        self.rowsPerWheel = rowsPerWheel
        latency = min(1, max(0, Double(roundTripMs ?? 60) / 1000))
        lastFrame = now
        lastMove = now
    }

    var offset: Double { shown - Double(drawn) }
    var inFlight: Bool { !flights.isEmpty || requested != drawn }
    var active: Bool { dragging || momentum != nil || inFlight || offset != 0 }
    var preferredSign: Int {
        guard let first = flights.first else { return -burstWheels.signum() }
        let sign = first.rows.signum()
        return flights.contains { $0.rows.signum() != sign } ? 0 : -sign
    }
    private var epsilon: Double { 0.5 / max(1, scale * rowHeight) }

    mutating func touch(now: Double) {
        momentum = nil
        wanted = shown
        lastWanted = shown
        dragging = true
        extreme = shown
        direction = 0
        blocked = 0
        velocity = 0
        lastMove = now
    }

    mutating func drag(_ rows: Double, now: Double) {
        guard rows.isFinite, rows != 0 else { return }
        let sign = rows > 0 ? 1 : -1
        guard sign != blocked else { return }
        if blocked != 0 {
            momentum = nil
            direction = 0
            blocked = 0
        }
        let dt = max(1 / 120.0, now - lastMove)
        wanted += rows
        if direction == 0 || (direction != sign && abs(wanted - extreme) >= 0.5) {
            direction = sign
            extreme = wanted
            velocity = rows / dt
        } else {
            if (wanted - extreme) * Double(direction) > 0 { extreme = wanted }
            velocity += (rows / dt - velocity) * (1 - exp(-dt / 0.050))
        }
        lastMove = now
    }

    mutating func release(velocity: Double, now: Double) {
        dragging = false
        guard blocked == 0 else { return }
        let curve = ScrollMomentum(from: wanted, velocity: velocity, now: now, rowHeight: rowHeight,
                                   scale: scale, step: rowsPerWheel, anchor: requested)
        momentum = curve.destination == wanted ? nil : curve
    }

    /// The old top rows leave on a negative shift, the old bottom rows on a positive one.
    mutating func redraw(_ rows: Int, exited: [Row], height: Int, now: Double) {
        guard rows != 0, inFlight else { return }
        if height != self.height {
            above.removeAll()
            below.removeAll()
            self.height = height
        }
        if rows > 0 {
            above.removeLast(min(rows, above.count))
            below = Array((exited + below).prefix(height - above.count))
        } else {
            below.removeFirst(min(-rows, below.count))
            above = Array((above + exited).suffix(height - below.count))
        }
        drawn += rows
        receivedRows = true
        lastProgress = now
        var left = abs(rows)
        while left > 0, let index = flights.firstIndex(where: { $0.rows.signum() == rows.signum() }) {
            // If a reversal was coalesced, earlier reports were applied
            // before this one and cancelled part of its visible travel.
            for earlier in flights.prefix(index) { left -= earlier.rows * rows.signum() }
            flights.removeFirst(index)
            let count = min(left, abs(flights[0].rows))
            let elapsed = now - flights[0].sent
            latency += (min(1, max(0, elapsed)) - latency) * 0.15
            flights[0].rows -= rows.signum() * count
            left -= count
            if flights[0].rows == 0 { flights.removeFirst() }
        }
    }

    /// A frame with no overlap supplies a new origin, but keeps the release speed.
    mutating func lostOverlap(now: Double) {
        let speed = momentum?.velocity(now)
        drawn = requested
        shown = Double(drawn)
        lastWanted = shown
        wanted = shown
        extreme = wanted
        above.removeAll()
        below.removeAll()
        finishBurst()
        if let speed { release(velocity: speed, now: now) }
    }

    private mutating func finishBurst() {
        flights.removeAll()
        burstWheels = 0
        burstOrigin = drawn
        mixed = false
    }

    private var surplus: Bool {
        !mixed && burstWheels != 0 && (drawn - requested) * burstWheels.signum() > 0
    }

    private mutating func reconcile(now: Double) {
        guard burstWheels != 0 || mixed else { return }
        // Opposite wheels may cancel within one redraw. Only measure a
        // complete, one-way burst after both the wire and screen went quiet.
        if now - lastSent >= latency * 1.5 + 0.025, now - lastProgress >= 0.035 {
            if surplus {
                let rows = drawn - burstOrigin
                if rows.isMultiple(of: burstWheels), (1...6).contains(rows / burstWheels) {
                    rowsPerWheel = rows / burstWheels
                    requested = drawn
                    if !dragging {
                        wanted = momentum?.position(now) ?? wanted
                        release(velocity: momentum?.velocity(now) ?? 0, now: now)
                    }
                }
            }
            if requested == drawn {
                finishBurst()
                return
            }
        }
        guard inFlight, now - lastProgress >= max(0.7, latency * 2 + 0.1) else { return }
        blocked = (requested - drawn).signum()
        requested = drawn
        // Another app in this pane may scroll fewer rows. Measure again.
        rowsPerWheel = 1
        finishBurst()
        wanted = shown
        lastWanted = shown
        momentum = ScrollMomentum(from: shown, velocity: 0, now: now, rowHeight: rowHeight,
                                  scale: scale, target: Double(drawn))
    }

    private func target(now: Double, interval: Double) -> Double {
        let margin = Double(height) / 3
        let horizon = latency + interval
        if let momentum {
            let remaining = momentum.destination - wanted
            let travel = abs(momentum.position(now + horizon) - wanted) + 1
            return wanted + (remaining > 0 ? 1 : -1) * min(margin, travel, abs(remaining))
        }
        guard dragging, now - lastMove < 0.120, direction != 0 else { return wanted }
        let sign = Double(direction)
        let ahead = min(margin, max(0, velocity * sign) * horizon + 1)
        // Keep the margin through tiny reversals and changes in speed.
        return sign * max(sign * Double(requested), sign * wanted + ahead)
    }

    /// One display tick produces at most one signed batch of wheels.
    mutating func frame(now: Double) -> Int {
        let dt = max(0, now - lastFrame)
        lastFrame = now
        reconcile(now: now)
        if let momentum {
            wanted = momentum.position(now)
            if wanted == momentum.destination { self.momentum = nil }
        }

        // Only an unmet part of the previous sample decays. New travel
        // passes through 1:1. Reversing first consumes any outstanding lag.
        let error = shown - lastWanted
        let next = wanted + error * exp(-dt / 0.050)
        let lower = Double(drawn - max(1, below.count))
        let upper = Double(drawn + max(1, above.count))
        let forward = wanted >= lastWanted
        var position = abs(next - wanted) < epsilon ? wanted : next
        if wanted != lastWanted {
            position = forward ? max(shown, position) : min(shown, position)
        }
        shown = min(upper, max(lower, position))
        lastWanted = wanted

        let goal = target(now: now, interval: min(1 / 30.0, dt))
        let step = Double(rowsPerWheel)
        let anchor = requested % rowsPerWheel
        var wheels = Int(((goal - Double(anchor)) / step).rounded()) - requested / rowsPerWheel
        // Limit the first unmeasured burst and bound the backlog at a boundary.
        let cold = !receivedRows && !mixed && rowsPerWheel == 1
        let limit = cold ? max(1, height / 4) : height
        let available = max(0, limit - (requested - drawn) * wheels.signum()) / rowsPerWheel
        wheels = wheels.signum() * min(abs(wheels), available)
        // A short drag may end before the first reply. Let it reveal
        // the wheel size before asking back, unless the finger reversed.
        let correcting = wheels * burstWheels < 0 && wheels.signum() != direction
        if surplus || blocked != 0 || (cold && correcting) { return 0 }
        if wheels != 0 {
            if !inFlight { lastProgress = now }
            if burstWheels * wheels < 0 { mixed = true }
            burstWheels += wheels
            lastSent = now
            let rows = wheels * rowsPerWheel
            requested += rows
            flights.append(Flight(rows: rows, sent: now))
        }
        return wheels
    }
}
