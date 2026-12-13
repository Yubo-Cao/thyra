import AVFAudio
import Combine
import SwiftUI

struct MicrophoneOption: Identifiable {
    let choice: MicrophoneChoice
    let title: String
    let selected: Bool
    var unavailable = false

    var id: MicrophoneChoice { choice }

    static func list(ports: [MicrophonePort], selection: MicrophoneChoice, builtIn: String) -> [Self] {
        var result: [Self] = [
            .init(choice: .automatic, title: "Automatic", selected: selection == .automatic),
            .init(choice: .builtIn, title: builtIn, selected: selection == .builtIn),
        ]
        let remembered: String?
        if case .device(let uid, _) = selection { remembered = uid } else { remembered = nil }
        for port in ports where port.type != .builtInMic {
            result.append(.init(choice: .device(uid: port.uid, name: port.name), title: port.name,
                                selected: port.uid == remembered))
        }
        if case .device(_, let name) = selection, !result.contains(where: \.selected) {
            result.append(.init(choice: selection, title: name + " (Unavailable)", selected: true, unavailable: true))
        }
        return result
    }
}

struct MicrophonePicker: View {
    let store: SettingsStore
    @State private var inputs: [MicrophonePort] = []
    @State private var discoveryFailed = false
    @Environment(\.scenePhase) private var scene

    private var options: [MicrophoneOption] {
        MicrophoneOption.list(ports: inputs, selection: store.value.microphone,
                              builtIn: UIDevice.current.userInterfaceIdiom == .pad ? "iPad microphone" : "iPhone microphone")
    }

    var body: some View {
        List {
            Section {
                ForEach(options) { option in
                    Button {
                        store.edit { $0.microphone = option.choice }
                    } label: {
                        HStack {
                            Text(verbatim: option.title)
                            Spacer()
                            if option.selected {
                                Image(systemName: "checkmark").foregroundStyle(Color.accentColor).accessibilityHidden(true)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .foregroundStyle(.primary)
                    .disabled(option.unavailable)
                    .accessibilityAddTraits(option.selected ? .isSelected : [])
                }
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    if discoveryFailed { Text("Could not check connected microphones. Reopen the picker to try again.") }
                    if options.contains(where: \.unavailable) {
                        Text("Automatic will be used until your microphone reconnects.")
                    }
                    Text("Automatic uses a wired or Bluetooth headset microphone when connected, otherwise the built-in microphone.")
                    Text("A Bluetooth headset switches to call quality while its microphone is in use. Choose the built-in microphone to keep stereo playback.")
                }
            }
        }
        .navigationTitle("Microphone")
        .navigationBarTitleDisplayMode(.inline)
        .task { await refresh(opening: true) }
        .onChange(of: scene) { _, phase in
            if phase == .active { Task { await refresh() } }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.availableInputsChangeNotification)
            .receive(on: DispatchQueue.main)) { _ in
            if scene == .active { Task { await refresh() } }
        }
    }

    private func refresh(opening: Bool = false) async {
        do {
            inputs = try await VoiceCapture.shared.pickerInputs(opening: opening)
            discoveryFailed = false
        } catch { discoveryFailed = true }
    }
}
