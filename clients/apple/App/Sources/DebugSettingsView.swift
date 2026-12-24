import SwiftUI
import UniformTypeIdentifiers

struct DebugSettingsLink: ToolbarContent {
    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            NavigationLink("Debug") { DebugSettingsView() }
        }
    }
}

struct DebugSettingsView: View {
    @AppStorage(UpdateCheck.preference) private var enabled = true
    private let settings = DebugSettings.shared
    @State private var draft = DebugSettings.shared.endpoint
    @State private var document: LogDocument?
    @State private var exporting = false
    @State private var exportFailed = false

    var body: some View {
        Form {
            Section {
                LabeledContent("Build", value: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "-")
                if !Distribution.testFlight { Toggle("Check for Updates", isOn: $enabled) }
            } footer: {
                Text(Distribution.testFlight ? "TestFlight installs updates." : "Thyra checks on launch and when you return. Install a newer build from the banner or the top of Settings.")
            }
            Section {
                Toggle("Send Remote Logs", isOn: Binding(
                    get: { settings.sending },
                    set: { settings.configure(sending: $0, endpoint: settings.endpoint) }))
                    .disabled(RemoteLogEndpoint.parse(settings.endpoint) == nil)
                LabeledContent("Last send", value: settings.status)
                TextField("Collector URL", text: $draft, axis: .vertical)
                    .accessibilityLabel("Collector URL")
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .font(.callout.monospaced())
                if RemoteLogEndpoint.parse(draft) == nil {
                    Text("Enter an HTTPS URL without credentials, query, or fragment.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Button("Save Collector URL") { settings.configure(sending: settings.sending, endpoint: draft) }
                    .disabled(draft == settings.endpoint || RemoteLogEndpoint.parse(draft) == nil)
                if !Distribution.testFlight {
                    Button("Use Default URL") { draft = RemoteLogEndpoint.standard }
                        .disabled(draft == RemoteLogEndpoint.standard)
                }
            } header: {
                Text("Remote Logging")
            } footer: {
                Text("Includes the device name, build, session IDs, events, and timings. Terminal contents and credentials are excluded. Turning off sending or changing the URL clears pending uploads.")
            }
            Section {
                Button("Export Local Log", systemImage: "square.and.arrow.up") {
                    Task {
                        do {
                            document = LogDocument(data: try await settings.delivery.export())
                            exporting = true
                        } catch { exportFailed = true }
                    }
                }
            } footer: {
                Text("The most recent 1,024 events stay on this device even when sending is off.")
            }
        }
        .navigationTitle("Debug")
        .onChange(of: settings.endpoint) { draft = settings.endpoint }
        .fileExporter(isPresented: $exporting, document: document, contentType: .plainText,
            defaultFilename: "thyra-log.jsonl") { result in
            if case .failure = result { exportFailed = true }
            document = nil
        }
        .alert("Could not export log", isPresented: $exportFailed) { Button("OK") {} }
    }
}

private struct LogDocument: FileDocument {
    static let readableContentTypes: [UTType] = [.plainText]
    let data: Data
    init(data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws { data = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}
