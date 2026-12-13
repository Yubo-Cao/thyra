import AVFAudio
import Foundation

struct MicrophonePort: Equatable, Sendable {
    let uid: String
    let name: String
    let type: AVAudioSession.Port
}

enum MicrophoneChoice: Hashable, Sendable, Codable {
    case automatic
    case builtIn
    case device(uid: String, name: String)

    private enum Key: CodingKey { case uid, name }

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let kind = try? value.decode(String.self) {
            switch kind {
            case "automatic": self = .automatic
            case "builtIn": self = .builtIn
            default: throw DecodingError.dataCorruptedError(in: value, debugDescription: "Unknown microphone choice.")
            }
        } else {
            let device = try decoder.container(keyedBy: Key.self)
            let uid = try device.decode(String.self, forKey: .uid)
            guard !uid.isEmpty else {
                throw DecodingError.dataCorruptedError(forKey: .uid, in: device, debugDescription: "Missing microphone UID.")
            }
            self = .device(uid: uid, name: try device.decode(String.self, forKey: .name))
        }
    }

    func encode(to encoder: Encoder) throws {
        switch self {
        case .automatic, .builtIn:
            var value = encoder.singleValueContainer()
            try value.encode(self == .automatic ? "automatic" : "builtIn")
        case .device(let uid, let name):
            var device = encoder.container(keyedBy: Key.self)
            try device.encode(uid, forKey: .uid)
            try device.encode(name, forKey: .name)
        }
    }

    func resolve(in ports: [MicrophonePort]) -> MicrophonePort? {
        if case .device(let uid, _) = self, let exact = ports.first(where: { $0.uid == uid }) { return exact }
        if self != .builtIn {
            if let wired = ports.first(where: { $0.type == .headsetMic }) { return wired }
            if let wireless = ports.first(where: { $0.type == .bluetoothHFP }) { return wireless }
        }
        return ports.first { $0.type == .builtInMic }
    }

    // A session that disallows HFP cannot see HFP inputs. A missing device
    // therefore needs the same discovery policy as Automatic.
    func options(known ports: [MicrophonePort]) -> AVAudioSession.CategoryOptions {
        var options: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetoothA2DP]
        switch self {
        case .builtIn: break
        case .automatic:
            if !ports.contains(where: { $0.type == .headsetMic }) { options.insert(.allowBluetoothHFP) }
        case .device(let uid, _):
            let exact = ports.first { $0.uid == uid }
            if exact == nil || exact?.type == .bluetoothHFP { options.insert(.allowBluetoothHFP) }
        }
        return options
    }
}
