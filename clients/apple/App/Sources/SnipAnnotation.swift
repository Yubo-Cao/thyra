import InspectorKit
import SwiftUI
import UniformTypeIdentifiers

struct SnipAnnotation: View {
    let model: AppEnvironment
    let route: InspectorRoute
    let snip: InspectorSnip
    let path: String
    let checkout: String
    let inserted: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var ink = SnipInk()
    @State private var note = ""
    @FocusState private var writing: Bool
    @State private var busy = false
    @State private var copied = false
    @State private var share: TemporaryFile?
    @State private var issue: String?

    private var allowed: Bool { route.canUpload(in: model) }

    var body: some View {
        NavigationStack {
            VStack(spacing: 8) {
                HStack(spacing: 0) {
                    Button("Undo", systemImage: "arrow.uturn.backward") { ink.canvas.undoManager?.undo() }
                        .disabled(!ink.canUndo)
                    Button("Redo", systemImage: "arrow.uturn.forward") { ink.canvas.undoManager?.redo() }
                        .disabled(!ink.canRedo)
                    Button("Clear", systemImage: "trash") { ink.replace(with: .init()) }
                        .disabled(!ink.hasInk).accessibilityIdentifier("snip.clear")
                    Spacer()
                    Button("Copy", systemImage: copied ? "checkmark" : "doc.on.doc") { perform(.copy) }
                    Button("Share", systemImage: "square.and.arrow.up") { perform(.share) }
                }
                .labelStyle(.iconOnly).buttonStyle(.bordered).buttonBorderShape(.circle)
                .controlSize(.large).padding(.horizontal)
                if allowed {
                    TextField("Add a note (optional)", text: $note)
                        .textFieldStyle(.roundedBorder).padding(.horizontal)
                        .focused($writing).submitLabel(.done)
                        .onSubmit { writing = false }
                        .onChange(of: note) { if note.count > 280 { note = String(note.prefix(280)) } }
                        .onChange(of: writing) { if !writing { ink.canvas.becomeFirstResponder() } }
                } else {
                    Text("Viewers can copy or share this image. Inserting requires edit access.")
                        .font(.footnote).foregroundStyle(.secondary).padding(.horizontal)
                }
                SnipCanvas(image: snip.image, ink: ink)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(12).background(Color(uiColor: .secondarySystemBackground))
            }
            .navigationTitle("Annotate")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Insert") { perform(.insert) }
                        .disabled(!allowed || busy || model.imageInsertion.progress != nil)
                        .accessibilityIdentifier("snip.insert")
                }
            }
            .disabled(busy)
            .overlay {
                if busy {
                    ProgressView().padding().background(.regularMaterial, in: .rect(cornerRadius: 16))
                }
            }
            .sheet(item: $share, onDismiss: { ink.canvas.becomeFirstResponder() }) {
                FileExport($0, share: true)
            }
            .alert("Snip Unavailable", isPresented: Binding(get: { issue != nil }, set: { _ in issue = nil })) {
                Button("OK") { issue = nil }
            } message: { Text(issue ?? "") }
            .task(id: copied) {
                guard copied else { return }
                try? await Task.sleep(for: .seconds(2))
                copied = false
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func perform(_ action: RemoteLogEvent.Snip.Action) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let png = await SnipInk.png(snip.image, drawing: ink.canvas.drawing, viewport: ink.canvas.bounds)
                switch action {
                case .insert:
                    let caption = SnipCaption.format(path: path, checkout: checkout, page: snip.page, note: note)
                    try await model.imageInsertion.insert(png, caption: caption, from: route, in: model)
                    inserted()
                case .copy:
                    UIPasteboard.general.setData(png, forPasteboardType: UTType.png.identifier)
                    copied = true
                case .share:
                    let file = try TemporaryFile(name: "Snip.png")
                    try png.write(to: file.url)
                    share = file
                }
                snip.log(action, bytes: png.count)
            } catch { issue = error.localizedDescription }
        }
    }
}
