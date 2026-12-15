#if canImport(UIKit)
import SessionKit
import UIKit

@MainActor
final class AccessoryBar: UIInputView {
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    private let compact = UIDevice.current.userInterfaceIdiom == .phone
    private let row = UIStackView()
    private var iconWidth: NSLayoutDimension?
    private let scroller = UIScrollView()
    private var modifiers = AccessoryModifiers()
    private var modifierButtons: [(UIButton, TerminalKey.Modifiers, String)] = []
    var dismiss: () -> Void = {}
    var send: (TerminalKey) -> Void = { _ in }
    var hasModifiers: Bool { modifiers.hasModifiers }

    init(keys: [AccessoryKey], leadingButton: UIButton?, extras: [UIAction]) {
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: 46), inputViewStyle: .keyboard)
        autoresizingMask = [.flexibleWidth]
        scroller.showsHorizontalScrollIndicator = false
        scroller.alwaysBounceHorizontal = false
        scroller.translatesAutoresizingMaskIntoConstraints = false
        row.translatesAutoresizingMaskIntoConstraints = false
        row.alignment = .center
        row.spacing = compact ? 2 : 4
        let inset: CGFloat = compact ? 2 : 6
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
            ])
            if !compact { leadingButton.widthAnchor.constraint(equalToConstant: 44).isActive = true }
        }
        if compact {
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
                hide.widthAnchor.constraint(greaterThanOrEqualToConstant: 36),
                hide.widthAnchor.constraint(lessThanOrEqualToConstant: 44),
                scroller.trailingAnchor.constraint(equalTo: hide.leadingAnchor),
            ])
            leadingButton?.widthAnchor.constraint(equalTo: hide.widthAnchor).isActive = true
            // Keep both end controls at 44pt when possible. Shrink them together
            // on narrow phones before allowing the row to scroll.
            let ends = hide.widthAnchor.constraint(equalToConstant: 44)
            ends.priority = UILayoutPriority(900)
            let fit = scroller.contentLayoutGuide.widthAnchor.constraint(equalTo: scroller.frameLayoutGuide.widthAnchor)
            fit.priority = UILayoutPriority(999)
            NSLayoutConstraint.activate([ends, fit])
        } else {
            scroller.trailingAnchor.constraint(equalTo: safe.trailingAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            scroller.leadingAnchor.constraint(equalTo: leadingButton?.trailingAnchor ?? safe.leadingAnchor),
            scroller.topAnchor.constraint(equalTo: topAnchor), scroller.bottomAnchor.constraint(equalTo: bottomAnchor),
            row.leadingAnchor.constraint(equalTo: scroller.contentLayoutGuide.leadingAnchor, constant: inset),
            row.trailingAnchor.constraint(equalTo: scroller.contentLayoutGuide.trailingAnchor, constant: -inset),
            row.topAnchor.constraint(equalTo: scroller.contentLayoutGuide.topAnchor),
            row.bottomAnchor.constraint(equalTo: scroller.contentLayoutGuide.bottomAnchor),
            row.heightAnchor.constraint(equalTo: scroller.frameLayoutGuide.heightAnchor),
        ])
        installKeys(keys, extras: extras)
    }

    private func installKeys(_ keys: [AccessoryKey], extras: [UIAction]) {
        if !compact {
            for action in extras {
                let button = UIButton(type: .system)
                if let image = action.image { button.setImage(image, for: .normal) }
                else { button.setTitle(action.title, for: .normal) }
                button.accessibilityLabel = action.title
                button.accessibilityIdentifier = action.accessibilityIdentifier
                button.addAction(action, for: .touchUpInside)
                row.addArrangedSubview(button)
                button.widthAnchor.constraint(greaterThanOrEqualToConstant: 42).isActive = true
                button.heightAnchor.constraint(equalToConstant: 42).isActive = true
            }
        }
        var menu: [UIAction] = []
        for key in keys {
            if compact, let item = key.phoneMenuItem {
                menu.append(UIAction(title: item.label) { [weak self] _ in self?.emit(item.key) })
                continue
            }
            switch key {
            case .control: modifierButton("Ctrl", .control, symbol: "control", label: "Control")
            case .alt: modifierButton("Alt", .option, symbol: "option", label: "Option")
            case .shift: modifierButton("Shift", .shift, symbol: "shift", label: "Shift")
            case let .key(label, stroke):
                let icon = compact ? Self.keySymbols[stroke.key] : nil
                let key = button(label, symbol: icon, in: row) { [weak self] in self?.emit(stroke) }
                if stroke.key == "Escape" { key.accessibilityLabel = "Escape" }
            case .arrowPad: installArrows()
            }
        }
        if compact, !menu.isEmpty || !extras.isEmpty {
            let more = button("More", symbol: "ellipsis", in: row)
            more.accessibilityIdentifier = "terminal.accessoryMore"
            more.menu = UIMenu(children: menu + extras)
            more.showsMenuAsPrimaryAction = true
        }
        refresh()
    }

    private static let keySymbols = ["Escape": "escape", "Tab": "arrow.right.to.line"]

    required init?(coder: NSCoder) { fatalError() }
    override var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: 46) }

    private func button(_ title: String, symbol: String? = nil, in stack: UIStackView, action: (() -> Void)? = nil) -> UIButton {
        let button = UIButton(type: .system)
        var config = UIButton.Configuration.tinted()
        config.cornerStyle = .medium
        let inset: CGFloat = compact ? 2 : 5
        config.contentInsets = .init(top: 6, leading: inset, bottom: 6, trailing: inset)
        if compact { config.preferredSymbolConfigurationForImage = .init(pointSize: 15, weight: .medium) }
        if let symbol { config.image = UIImage(systemName: symbol) } else { config.title = title }
        button.configuration = config
        button.accessibilityLabel = title
        if let action { button.addAction(UIAction { _ in action() }, for: .touchUpInside) }
        stack.addArrangedSubview(button)
        button.widthAnchor.constraint(greaterThanOrEqualToConstant: compact ? 28 : 33).isActive = true
        if compact, symbol != nil {
            if let iconWidth { button.widthAnchor.constraint(equalTo: iconWidth).isActive = true }
            else {
                iconWidth = button.widthAnchor
                button.widthAnchor.constraint(lessThanOrEqualToConstant: 38).isActive = true
            }
        } else {
            button.setContentCompressionResistancePriority(.required, for: .horizontal)
        }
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

    private func modifierButton(_ title: String, _ modifier: TerminalKey.Modifiers, symbol: String, label: String) {
        let button = button(title, symbol: compact ? symbol : nil, in: row) { [weak self] in
            guard let self else { return }
            modifiers.tap(modifier, at: ProcessInfo.processInfo.systemUptime)
            refresh()
        }
        button.accessibilityLabel = label
        button.accessibilityIdentifier = "terminal.accessory" + label
        modifierButtons.append((button, modifier, symbol))
    }

    private func refresh() {
        for (button, modifier, symbol) in modifierButtons {
            let state = modifiers.state(of: modifier)
            button.isSelected = state != .off
            let image: String?
            if compact, modifier == .shift {
                image = state == .locked ? "capslock.fill" : (state == .once ? "shift.fill" : "shift")
            } else {
                image = state == .locked ? "lock.fill" : (compact ? symbol : nil)
            }
            button.configuration?.image = image.flatMap { UIImage(systemName: $0) }
            button.accessibilityValue = state == .locked ? "Locked" : (state == .once ? "Next key" : "Off")
        }
    }

    func resetModifiers() {
        guard hasModifiers else { return }
        modifiers = AccessoryModifiers()
        refresh()
    }

    func emit(_ key: TerminalKey) { send(applyingModifiers(to: key)) }

    func applyingModifiers(to key: TerminalKey) -> TerminalKey {
        guard hasModifiers else { return key }
        let stroke = modifiers.apply(to: key)
        refresh()
        return stroke
    }
}
#endif
