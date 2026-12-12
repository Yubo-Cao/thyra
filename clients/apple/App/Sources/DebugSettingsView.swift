import SwiftUI

struct DebugSettingsLink: ToolbarContent {
    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            NavigationLink("Debug") { DebugSettingsView() }
        }
    }
}

struct DebugSettingsView: View {
    @AppStorage(UpdateCheck.preference) private var enabled = true

    var body: some View {
        Form {
            Section {
                LabeledContent("Build", value: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "-")
                Toggle("Check for Updates", isOn: $enabled)
            } footer: {
                Text("Thyra checks on launch and when you return. Tap the banner to install a newer build.")
            }
        }
        .navigationTitle("Debug")
    }
}
