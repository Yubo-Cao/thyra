import SSHKit
import SwiftUI

struct PromptPresenter: ViewModifier {
    let credentials: Credentials
    let enabled: Bool
    func body(content: Content) -> some View {
        let request = enabled ? credentials.requests.first : nil
        content.sheet(item: Binding(get: { request }, set: { _ in })) { value in
            AuthenticationView(request: value) { answer in credentials.answer(id: value.id, with: answer) }
                .id(value.id)
                .interactiveDismissDisabled()
        }
    }
}

private struct AuthenticationView: View {
    let request: Credentials.Request
    let respond: (String?) -> Void
    @State private var input = ""
    @FocusState private var focused: Bool
    var body: some View {
        NavigationStack {
            Form {
                switch request.question {
                case .input(let prompt):
                    Section(prompt.profileName) {
                        Text(prompt.message)
                        if prompt.isSecret {
                            SecureField("Response", text: $input).focused($focused).codeInput()
                        } else {
                            TextField("Response", text: $input).focused($focused).codeInput()
                        }
                    }
                    Button("Continue") { respond(input) }
                case .trust(let key):
                    Section(key.previousFingerprint == nil ? "New host key" : "Host key changed") {
                        LabeledContent("Host", value: "\(key.host):\(key.port)")
                        LabeledContent("Key type", value: key.keyType)
                        Text(key.fingerprintSHA256).font(.callout.monospaced()).textSelection(.enabled)
                    }
                    if let previous = key.previousFingerprint {
                        Section("Previously trusted") {
                            Text(previous).font(.callout.monospaced()).textSelection(.enabled)
                        }
                    }
                    Button("Trust This Key") { respond("trust") }
                }
            }
            .navigationTitle("Authentication").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { respond(nil) } } }
            .onAppear { focused = true }
            .onSubmit { if case .input = request.question { respond(input) } }
        }
        .presentationDetents([.medium, .large])
    }
}
