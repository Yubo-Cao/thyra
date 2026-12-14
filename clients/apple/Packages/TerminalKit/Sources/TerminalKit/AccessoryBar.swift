#if canImport(UIKit)
import SessionKit
import UIKit

@MainActor
final class AccessoryBar: UIInputView {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    private let row = UIStackView()
    private let scroller = UIScrollView()
    private var ctrl = ModifierLatch()
    private var alt = ModifierLatch()
    private var ctrlButton: UIButton?
    private var altButton: UIButton?
    var dismiss: () -> Void = {}
    var send: (TerminalKey) -> Void = { _ in }
    var hasModifiers: Bool { ctrl.state != .off || alt.state != .off }

    init(keys: [AccessoryKey], leadingButton: UIButton?) {
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: 46), inputViewStyle: .keyboard)
        autoresizingMask = [.flexibleWidth]
        scroller.showsHorizontalScrollIndicator = false
        scroller.alwaysBounceHorizontal = false
        scroller.translatesAutoresizingMaskIntoConstraints = false
        row.translatesAutoresizingMaskIntoConstraints = false
        row.alignment = .center
        row.spacing = 4
        addSubview(scroller)
        scroller.addSubview(row)
        let safe = safeAreaLayoutGuide
        // Keep hold-to-talk outside the scroll view so its pan recognizer
        // cannot delay touch-down or cancel a recording.
        if let leadingButton {
            leadingButton.translatesAutoresizingMaskIntoConstraints = false
            addSubview(leadingButton)
            NSLayoutConstraint.activate([
                leadingButton.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
                leadingButton.topAnchor.constraint(equalTo: topAnchor),
                leadingButton.bottomAnchor.constraint(equalTo: bottomAnchor),
                leadingButton.widthAnchor.constraint(equalToConstant: 44),
            ])
        }
        if UIDevice.current.userInterfaceIdiom == .phone {
            // Keep dismissal reachable even when the configured row scrolls.
            let hide = UIButton(type: .system)
            hide.translatesAutoresizingMaskIntoConstraints = false
            hide.setImage(UIImage(systemName: "keyboard.chevron.compact.down"), for: .normal)
            hide.accessibilityLabel = "Hide Keyboard"
            hide.accessibilityIdentifier = "terminal.dismissKeyboard"
            hide.addAction(UIAction { [weak self] _ in self?.dismiss() }, for: .touchUpInside)
            addSubview(hide)
            NSLayoutConstraint.activate([
                hide.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
                hide.topAnchor.constraint(equalTo: topAnchor),
                hide.bottomAnchor.constraint(equalTo: bottomAnchor),
                hide.widthAnchor.constraint(equalToConstant: 44),
                scroller.trailingAnchor.constraint(equalTo: hide.leadingAnchor),
            ])
        } else {
            scroller.trailingAnchor.constraint(equalTo: safe.trailingAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            scroller.leadingAnchor.constraint(equalTo: leadingButton?.trailingAnchor ?? safe.leadingAnchor),
            scroller.topAnchor.constraint(equalTo: topAnchor), scroller.bottomAnchor.constraint(equalTo: bottomAnchor),
            row.leadingAnchor.constraint(equalTo: scroller.contentLayoutGuide.leadingAnchor, constant: 6),
            row.trailingAnchor.constraint(equalTo: scroller.contentLayoutGuide.trailingAnchor, constant: -6),
            row.topAnchor.constraint(equalTo: scroller.contentLayoutGuide.topAnchor),
            row.bottomAnchor.constraint(equalTo: scroller.contentLayoutGuide.bottomAnchor),
            row.heightAnchor.constraint(equalTo: scroller.frameLayoutGuide.heightAnchor),
        ])
        for key in keys {
            switch key {
            case .control: ctrlButton = button("Ctrl", in: row) { [weak self] in self?.toggle(control: true) }
            case .alt: altButton = button("Alt", in: row) { [weak self] in self?.toggle(control: false) }
            case let .key(label, stroke):
                _ = button(label, in: row) { [weak self] in self?.emit(stroke) }
            case .arrowPad: installArrows()
            }
        }
    }

    required init?(coder: NSCoder) { fatalError() }
    override var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: 46) }

    private func button(_ title: String, symbol: String? = nil, in stack: UIStackView, action: @escaping () -> Void) -> UIButton {
        let button = UIButton(type: .system)
        var config = UIButton.Configuration.tinted()
        config.cornerStyle = .medium
        config.contentInsets = .init(top: 6, leading: 5, bottom: 6, trailing: 5)
        if let symbol { config.image = UIImage(systemName: symbol) } else { config.title = title }
        button.configuration = config
        button.accessibilityLabel = title
        button.addAction(UIAction { _ in action() }, for: .touchUpInside)
        stack.addArrangedSubview(button)
        button.widthAnchor.constraint(greaterThanOrEqualToConstant: 33).isActive = true
        button.heightAnchor.constraint(equalToConstant: 38).isActive = true
        return button
    }

    private func installArrows() {
        let pad = UIStackView()
        pad.spacing = 2
        row.addArrangedSubview(pad)
        for direction in ["Left", "Down", "Up", "Right"] {
            let name = "Arrow" + direction
            _ = button(direction + " arrow", symbol: "arrow." + direction.lowercased(), in: pad) { [weak self] in
                self?.emit(.init(key: name, code: name))
            }
        }
        let pan = UIPanGestureRecognizer(target: self, action: #selector(steer(_:)))
        pad.addGestureRecognizer(pan)
        scroller.panGestureRecognizer.require(toFail: pan)
    }

    @objc private func steer(_ pan: UIPanGestureRecognizer) {
        let delta = pan.translation(in: pan.view)
        let horizontal = abs(delta.x) > abs(delta.y)
        let distance = horizontal ? delta.x : delta.y
        let steps = Int(abs(distance) / 14)
        guard steps > 0 else { return }
        let name = horizontal ? (distance < 0 ? "ArrowLeft" : "ArrowRight") : (distance < 0 ? "ArrowUp" : "ArrowDown")
        for _ in 0..<min(steps, 20) { emit(.init(key: name, code: name)) }
        let consumed = CGFloat(steps * 14) * (distance < 0 ? -1 : 1)
        pan.setTranslation(horizontal ? CGPoint(x: distance - consumed, y: 0) : CGPoint(x: 0, y: distance - consumed), in: pan.view)
    }

    private func toggle(control: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        if control { ctrl.tap(at: now) } else { alt.tap(at: now) }
        refresh()
    }

    private func refresh() {
        for (button, latch) in [(ctrlButton, ctrl), (altButton, alt)] {
            button?.isSelected = latch.state != .off
            button?.configuration?.image = latch.state == .locked ? UIImage(systemName: "lock.fill") : nil
            button?.accessibilityValue = latch.state == .locked ? "Locked" : (latch.state == .once ? "Next key" : "Off")
        }
    }

    func resetModifiers() {
        guard hasModifiers else { return }
        ctrl = ModifierLatch()
        alt = ModifierLatch()
        refresh()
    }

    func emit(_ key: TerminalKey) { send(applyingModifiers(to: key)) }

    func applyingModifiers(to key: TerminalKey) -> TerminalKey {
        guard hasModifiers else { return key }
        var key = key
        if ctrl.state != .off { key.modifiers.insert(.control) }
        if alt.state != .off { key.modifiers.insert(.option) }
        ctrl.consume()
        alt.consume()
        refresh()
        return key
    }
}
#endif
