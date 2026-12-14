import Foundation

// Compiled by the cross-language test with the same receiver as the extension.
@main struct Receiver {
    static func main() throws {
        let args = CommandLine.arguments
        let input = FileHandle.standardInput.readDataToEndOfFile()
        let file = URL(fileURLWithPath: args[1])
        if args.count == 4 {
            let grant = try PushGrant(name: "Local", applicationServerKey: String(decoding: input, as: UTF8.self),
                                      profile: args[2], origin: URL(string: "https://test.invalid"))
            try JSONEncoder().encode(grant).write(to: file)
            let subscription = try grant.subscription(relay: args[3])
            FileHandle.standardOutput.write(try JSONEncoder().encode(subscription))
        } else {
            struct Envelope: Decodable { let ciphertext: String; let subscription: String }
            let envelope = try JSONDecoder().decode(Envelope.self, from: input)
            let grant = try JSONDecoder().decode(PushGrant.self, from: Data(contentsOf: file))
            guard envelope.subscription == grant.id else { throw WebPushError.wrongProfile }
            let alert = try grant.open(envelope.ciphertext)
            let output = [alert.title, alert.body, alert.sender, alert.category,
                          alert.push?.notification?.message_id ?? "", alert.push?.notification?.choices?.first ?? ""]
            FileHandle.standardOutput.write(try JSONEncoder().encode(output))
        }
    }
}
