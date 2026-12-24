import SwiftUI
import ThyraKit

typealias AgentCard = ThyraRPC.BoardMessage

extension AgentCard {
    /// Archived or answered cards keep their form for reading only.
    var answerable: Bool {
        reply == nil && archived_at == nil && (reply_requested == true || choices != nil || questions != nil || html != nil)
    }

    /// The file to open at once, when the card has nothing else to say.
    var soleFile: String? {
        guard body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, attachments.count == 1, !answerable,
              reply == nil, html == nil, attachments[0].kind == .file else { return nil }
        return attachments[0].path
    }

    var created: Date { Date(timeIntervalSince1970: Double(created_at) / 1000) }

    /// One line for a list, without Markdown marks.
    var excerpt: String {
        let text = body.isEmpty ? questions?.first?.prompt ?? attachments.map(\.label).joined(separator: ", ") : body
        guard format == .markdown else { return text }
        return MarkdownParser.parse(text).compactMap { block -> String? in
            switch block {
            case .heading(_, let text), .blockquote(let text), .unorderedItem(let text), .orderedItem(_, let text),
                 .paragraph(let text): String(MarkdownParser.inline(text).characters)
            case .code, .thematicBreak: nil
            }
        }.joined(separator: " ")
    }
}

/// What the owner has filled in so far.
struct CardAnswers: Equatable {
    var picked: [String: Set<String>] = [:]
    var written: [String: String] = [:]

    private func text(_ id: String) -> String {
        (written[id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    mutating func toggle(_ label: String, in question: ThyraRPC.MessageQuestion) {
        var labels = picked[question.id] ?? []
        if question.type == .multiple { labels.formSymmetricDifference([label]) }
        else {
            labels = labels == [label] ? [] : [label]
            written[question.id] = nil
        }
        picked[question.id] = labels
    }

    mutating func write(_ text: String, in question: ThyraRPC.MessageQuestion) {
        written[question.id] = text
        if question.type == .single, !self.text(question.id).isEmpty { picked[question.id] = [] }
    }

    /// Answers in the order the agent listed the options.
    private func values(_ question: ThyraRPC.MessageQuestion) -> [String] {
        let labels = (question.options ?? []).map(\.label).filter { picked[question.id]?.contains($0) == true }
        let own = text(question.id)
        return labels + (own.isEmpty || labels.contains(own) ? [] : [own])
    }

    func complete(_ questions: [ThyraRPC.MessageQuestion]) -> Bool {
        questions.allSatisfy { $0.optional == true || !values($0).isEmpty }
    }

    /// The reply the server checks: a JSON object by question id.
    func reply(to questions: [ThyraRPC.MessageQuestion]) throws -> String {
        var result: [String: Any] = [:]
        for question in questions {
            let values = values(question)
            guard let first = values.first else { continue }
            result[question.id] = question.type == .multiple ? values as Any : first
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), as: UTF8.self)
    }

    /// A stored reply, one line for each question.
    static func summary(_ card: AgentCard) -> [(prompt: String?, answer: String)] {
        guard let reply = card.reply else { return [] }
        guard let questions = card.questions,
              let object = try? JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any]
        else { return [(nil, reply)] }
        return questions.compactMap { question in
            let value = object[question.id]
            guard let answer = (value as? [String])?.joined(separator: ", ") ?? value as? String else { return nil }
            return (question.prompt, answer)
        }
    }
}

struct InboxButton: View {
    let model: AppEnvironment
    var body: some View {
        let unread = model.workspaces.values.reduce(0) { $0 + $1.unreadMessages }
        Button { model.panel = .inbox } label: {
            Label("Inbox", systemImage: unread > 0 ? "tray.full.fill" : "tray")
        }
        .badge(unread)
        .accessibilityValue(unread > 0 ? "\(unread) unread" : "")
        .accessibilityIdentifier("inbox")
    }
}

struct InboxView: View {
    let model: AppEnvironment
    private struct Item: Identifiable, Hashable {
        let server: UUID
        let card: AgentCard
        var id: String { server.uuidString + "/" + card.id }
        static func == (a: Self, b: Self) -> Bool { a.id == b.id }
        func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }
    @State private var items: [Item] = []
    @State private var next: [UUID: String] = [:]
    @State private var archived = false
    @State private var loading = true
    @State private var issue: String?

    private struct Refresh: Equatable {
        let archived: Bool
        let revisions: [UUID: Int]
    }

    var body: some View {
        let revisions = model.workspaces.mapValues(\.messagesRevision)
        List {
            if let issue { Label(issue, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
            ForEach(items) { item in
                NavigationLink(value: item) { row(item) }
                    .accessibilityIdentifier("inbox." + item.card.id)
                    .swipeActions {
                        Button(archived ? "Restore" : "Archive", systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
                            change(item) { try await $0.updateMessage(item.card.id, archived: !archived) }
                        }.tint(.terminalAccent)
                    }
                    .swipeActions(edge: .leading) {
                        Button(item.card.pinned ? "Unpin" : "Pin", systemImage: item.card.pinned ? "pin.slash" : "pin") {
                            change(item) { try await $0.updateMessage(item.card.id, pinned: !item.card.pinned) }
                        }.tint(.orange)
                        Button(item.card.read_at == nil ? "Read" : "Unread", systemImage: "envelope") {
                            change(item) { try await $0.updateMessage(item.card.id, read: item.card.read_at == nil) }
                        }
                    }
            }
            if !next.isEmpty {
                Button("Load More") { Task { await more() } }
            }
        }
        .overlay {
            if items.isEmpty && issue == nil {
                if loading { ProgressView() }
                else {
                    ContentUnavailableView(archived ? "Nothing Archived" : "No Messages", systemImage: "tray",
                        description: Text(archived ? "" : "Agents can send files, questions and pages here with thyra show and thyra ask."))
                }
            }
        }
        .navigationTitle(archived ? "Archived" : "Inbox")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(for: Item.self) { CardLoader(model: model, server: $0.server, id: $0.card.id, pushed: true) }
        .toolbar {
            Toggle("Archived", systemImage: "archivebox", isOn: $archived)
        }
        .refreshable { await load() }
        .task(id: Refresh(archived: archived, revisions: revisions)) { await load() }
    }

    private func row(_ item: Item) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Circle().fill(item.card.read_at == nil ? Color.terminalAccent : .clear).frame(width: 8, height: 8).padding(.top, 7)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(item.card.title).font(.body.weight(item.card.read_at == nil ? .semibold : .regular)).lineLimit(2)
                    Spacer(minLength: 8)
                    if item.card.pinned { Image(systemName: "pin.fill").font(.caption).foregroundStyle(.orange) }
                    Text(item.card.created, format: .relative(presentation: .numeric, unitsStyle: .narrow))
                        .font(.caption).foregroundStyle(.secondary)
                }
                let excerpt = item.card.excerpt
                if !excerpt.isEmpty && excerpt != item.card.title { Text(excerpt).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
                HStack(spacing: 10) {
                    Text(item.card.author_label)
                    if !item.card.attachments.isEmpty { Label("\(item.card.attachments.count)", systemImage: "paperclip") }
                    if item.card.has_html == true { Label("Page", systemImage: "macwindow") }
                    if item.card.reply != nil { Label("Answered", systemImage: "checkmark") }
                    else if item.card.reply_requested == true && item.card.archived_at == nil {
                        Label("Needs an answer", systemImage: "questionmark.bubble").foregroundStyle(Color.terminalAccent)
                    }
                }
                .labelStyle(.titleAndIcon).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func change(_ item: Item, _ work: @escaping @MainActor (any CardSource) async throws -> Void) {
        guard let source = model.cards(on: item.server) else { return }
        Task {
            do { try await work(source) } catch { issue = error.localizedDescription }
            await load()
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        var found: [Item] = []
        var cursors: [UUID: String] = [:]
        var failure: String?
        for server in model.settings.value.servers {
            guard let source = model.cards(on: server.id) else { continue }
            do {
                let page = try await source.messages(archived: archived, limit: 50, after: nil)
                found += page.messages.map { Item(server: server.id, card: $0) }
                cursors[server.id] = page.next_cursor
            } catch {
                if Task.isCancelled { return }
                failure = server.name + ": " + error.localizedDescription
            }
        }
        items = sorted(found)
        next = cursors
        issue = failure
    }

    private func more() async {
        for (server, cursor) in next {
            guard let page = try? await model.cards(on: server)?.messages(archived: archived, limit: 50, after: cursor) else { continue }
            let known = Set(items.map(\.id))
            items = sorted(items + page.messages.map { Item(server: server, card: $0) }.filter { !known.contains($0.id) })
            next[server] = page.next_cursor
        }
    }

    private func sorted(_ items: [Item]) -> [Item] {
        items.sorted { ($0.card.pinned ? 1 : 0, $0.card.created_at) > ($1.card.pinned ? 1 : 0, $1.card.created_at) }
    }
}

@MainActor protocol CardSource {
    func messages(archived: Bool, limit: Int, after: String?) async throws -> ThyraRPC.MessageBoardList
    func openMessage(_ id: String) async throws -> AgentCard
    func answerMessage(_ id: String, reply: String) async throws
    func updateMessage(_ id: String, pinned: Bool?, read: Bool?, archived: Bool?) async throws
}
extension CardSource {
    func updateMessage(_ id: String, pinned: Bool) async throws { try await updateMessage(id, pinned: pinned, read: nil, archived: nil) }
    func updateMessage(_ id: String, read: Bool) async throws { try await updateMessage(id, pinned: nil, read: read, archived: nil) }
    func updateMessage(_ id: String, archived: Bool) async throws { try await updateMessage(id, pinned: nil, read: nil, archived: archived) }
}
extension ThyraWorkspaceModel: CardSource {}

extension AppEnvironment {
    func cards(on server: UUID) -> (any CardSource)? {
        #if DEBUG
        if fake { return SampleCards.shared }
        #endif
        return workspaces[server]
    }
}

/// `thyra://card/<message id>`: other notifiers, such as Bark, open a card with it.
enum CardLink {
    static func id(in url: URL) -> String? {
        guard url.scheme?.lowercased() == "thyra", url.host?.lowercased() == "card", url.pathComponents.count == 2,
              UUID(uuidString: url.lastPathComponent) != nil else { return nil }
        return url.lastPathComponent.lowercased()
    }
}

/// Finds the server that has the card. The link may have just launched the app, so wait for connections.
struct CardFinder: View {
    let model: AppEnvironment
    let id: String
    @State private var server: UUID?
    @State private var missing = false
    @State private var attempt = 0

    var body: some View {
        if let server { CardLoader(model: model, server: server, id: id) }
        else {
            Group {
                if missing {
                    ContentUnavailableView {
                        Label("Message Unavailable", systemImage: "tray")
                    } description: { Text("No connected server has this message.") } actions: {
                        Button("Retry") { missing = false; attempt += 1 }
                    }
                } else { ProgressView("Opening") }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { model.panel = nil } }
            }
            .task(id: attempt) { await find() }
        }
    }

    private func find() async {
        var refused: Set<UUID> = []
        for _ in 0..<40 {
            let servers = model.settings.value.servers.map(\.id)
            for candidate in servers where !refused.contains(candidate) {
                guard model.fake || model.workspaces[candidate]?.state == .connected,
                      let source = model.cards(on: candidate) else { continue }
                do {
                    _ = try await source.openMessage(id)
                    server = candidate
                    return
                } catch is ThyraRPC.RpcError { refused.insert(candidate) }
                catch { continue }
            }
            if !servers.isEmpty && refused.isSuperset(of: servers) { break }
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
        }
        missing = true
    }
}

/// Opens a card by id, marks it read, and goes straight to the file when that is all it holds.
struct CardLoader: View {
    let model: AppEnvironment
    let server: UUID
    let id: String
    var pushed = false
    @State private var card: AgentCard?
    @State private var issue: String?
    @State private var attempt = 0

    var body: some View {
        Group {
            if let card {
                if let path = card.soleFile, let route = model.route(to: path, of: card, on: server) {
                    FileInspector(model: model, route: route)
                } else {
                    CardView(model: model, server: server, card: card) { attempt += 1 }
                        .toolbar { close }
                }
            } else if let issue {
                ContentUnavailableView {
                    Label("Message Unavailable", systemImage: "tray")
                } description: { Text(issue) } actions: { Button("Retry") { attempt += 1 } }
                .toolbar { close }
            } else {
                ProgressView().toolbar { close }
            }
        }
        .task(id: attempt) {
            do {
                guard let source = model.cards(on: server) else { throw ThyraClient.Failure.disconnected }
                card = try await source.openMessage(id)
                issue = nil
            } catch { if !Task.isCancelled { issue = error.localizedDescription } }
        }
    }

    @ToolbarContentBuilder private var close: some ToolbarContent {
        if !pushed {
            ToolbarItem(placement: .cancellationAction) { Button("Close", systemImage: "xmark") { model.panel = nil } }
        }
    }
}

extension AppEnvironment {
    /// The workspace only says whose files these are: an admin may read any path on the host.
    func route(to path: String, of card: AgentCard, on server: UUID) -> InspectorRoute? {
        let tree = workspaces[server]?.workspaces ?? []
        guard let workspace = tree.first(where: { $0.id == card.source?.workspace_id })
            ?? (WorkspaceFiles.absolute(path) ? tree.first : nil) else { return nil }
        return .init(workspace: .init(server: server, workspace: workspace.id), cwd: nil,
                     file: .init(path: path), tabID: nil)
    }

    func pane(of card: AgentCard, on server: UUID) -> ThyraWorkspaceModel.Pane? {
        guard let id = card.source?.pane_id else { return nil }
        return workspaces[server]?.workspaces.lazy.flatMap(\.tabs).flatMap(\.panes).first { $0.paneID == id }
    }
}

struct CardView: View {
    let model: AppEnvironment
    let server: UUID
    let card: AgentCard
    /// Read the card again, after an answer.
    let reload: () -> Void
    @State private var answers = CardAnswers()
    @State private var words = ""
    @State private var sending = false
    @State private var issue: String?

    var body: some View {
        Group {
            if let html = card.html {
                VStack(spacing: 0) {
                    if card.reply != nil {
                        Label("Answered", systemImage: "checkmark.circle.fill").font(.subheadline).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity).padding(8).background(.bar).accessibilityIdentifier("card.answered")
                    }
                    if let issue { Text(issue).font(.subheadline).foregroundStyle(.red).padding(8) }
                    LivePage(source: .text(html)) { value in
                        if card.answerable { send(value) }
                    }
                }
            } else { details }
        }
        .navigationTitle(card.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let pane = model.pane(of: card, on: server),
               let profile = model.settings.value.servers.first(where: { $0.id == server }) {
                ToolbarItem(placement: .primaryAction) {
                    Button("Open Terminal", systemImage: "terminal") {
                        model.panel = nil
                        model.showPane(pane, on: profile)
                    }
                }
            }
        }
    }

    private var details: some View {
        Form {
            Section {
                if !card.body.isEmpty {
                    if card.format == .markdown { MarkdownView(card.body) }
                    else { Text(card.body).textSelection(.enabled) }
                }
            } header: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(card.title).font(.title2.bold()).foregroundStyle(Color.primary)
                    Text(card.author_label + " · " + card.created.formatted(date: .abbreviated, time: .shortened)).font(.caption)
                }.textCase(nil).padding(.bottom, 4)
            }
            if !card.attachments.isEmpty {
                Section { ForEach(Array(card.attachments.enumerated()), id: \.offset) { attachment($0.element) } }
            }
            if card.reply != nil {
                Section("Your Answer") {
                    ForEach(Array(CardAnswers.summary(card).enumerated()), id: \.offset) { _, line in
                        VStack(alignment: .leading, spacing: 3) {
                            if let prompt = line.prompt { Text(prompt).font(.caption).foregroundStyle(.secondary) }
                            Text(line.answer).textSelection(.enabled)
                        }
                    }
                }.accessibilityIdentifier("card.answered")
            } else if card.answerable {
                if let questions = card.questions {
                    ForEach(questions, id: \.id) { CardQuestion(question: $0, answers: $answers) }
                    Section {
                        submit("Send") { send(try? answers.reply(to: questions)) }.disabled(!answers.complete(questions))
                    }
                } else {
                    Section("Reply") {
                        ForEach(card.choices ?? [], id: \.self) { choice in
                            Button(choice) { send(choice) }.disabled(sending)
                        }
                        TextField("Your reply", text: $words, axis: .vertical)
                        submit("Send") { send(words) }
                            .disabled(words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            if let issue { Section { Text(issue).foregroundStyle(.red) } }
        }
        .disabled(sending)
    }

    @ViewBuilder private func attachment(_ item: ThyraRPC.MessageAttachment) -> some View {
        if item.kind == .file, let path = item.path {
            if let route = model.route(to: path, of: card, on: server) {
                NavigationLink { FileInspector(model: model, route: route) } label: {
                    Label(item.label, systemImage: Self.symbol(path))
                }.accessibilityIdentifier("card.file")
            } else {
                Label(item.label, systemImage: "doc.badge.ellipsis").foregroundStyle(.secondary)
            }
        } else if let url = (item.preview_url ?? item.url).flatMap(URL.init(string:)),
                  ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            Link(destination: url) { Label(item.label, systemImage: "link") }
        }
    }

    static func symbol(_ path: String) -> String {
        switch (path as NSString).pathExtension.lowercased() {
        case "html", "htm": "safari"
        case "png", "jpg", "jpeg", "gif", "webp", "svg", "heic": "photo"
        case "pdf": "doc.richtext"
        case "mp4", "mov", "webm": "film"
        case "csv", "tsv", "xlsx": "tablecells"
        case "": "folder"
        default: "doc.text"
        }
    }

    private func submit(_ title: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title).font(.body.weight(.semibold))
                if sending { Spacer(); ProgressView() }
            }
        }.accessibilityIdentifier("card.send")
    }

    private func send(_ reply: String?) {
        guard let reply, !sending, let source = model.cards(on: server) else { return }
        sending = true
        issue = nil
        Task {
            do {
                try await source.answerMessage(card.id, reply: reply)
                reload()
            } catch { issue = error.localizedDescription }
            sending = false
        }
    }
}

private struct CardQuestion: View {
    let question: ThyraRPC.MessageQuestion
    @Binding var answers: CardAnswers

    var body: some View {
        Section {
            ForEach(question.options ?? [], id: \.label) { option in
                let on = answers.picked[question.id]?.contains(option.label) == true
                Button { answers.toggle(option.label, in: question) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Image(systemName: question.type == .multiple ? (on ? "checkmark.square.fill" : "square")
                                                                     : (on ? "largecircle.fill.circle" : "circle"))
                            .foregroundStyle(on ? Color.terminalAccent : .secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(option.label).foregroundStyle(.primary)
                            if let note = option.description { Text(note).font(.caption).foregroundStyle(.secondary) }
                        }
                        Spacer(minLength: 0)
                    }.contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
            if question.type == .text || question.other == true {
                TextField(question.type == .text ? "Your answer" : "Something else", text: Binding(
                    get: { answers.written[question.id] ?? "" }, set: { answers.write($0, in: question) }), axis: .vertical)
            }
        } header: {
            Text(question.prompt).font(.headline).foregroundStyle(Color.primary).textCase(nil)
        } footer: {
            let note = [question.detail, question.type == .multiple ? "Choose any that apply." : nil,
                        question.optional == true ? "Optional." : nil].compactMap(\.self).joined(separator: " ")
            if !note.isEmpty { Text(note) }
        }
    }
}

#if DEBUG
@MainActor final class SampleCards: CardSource {
    static let shared = SampleCards()
    private var cards: [AgentCard]

    init() {
        let now = Int(Date().timeIntervalSince1970 * 1000)
        func card(_ id: String, _ title: String, body: String = "", choices: [String]? = nil,
                  questions: [ThyraRPC.MessageQuestion]? = nil, html: String? = nil,
                  files: [ThyraRPC.MessageAttachment] = [], age: Int) -> AgentCard {
            .init(id: id, owner_id: "local", title: title, body: body, format: .markdown,
                  reply_requested: choices != nil || questions != nil, choices: choices, questions: questions, html: html,
                  has_html: html != nil, author_label: "Claude Code", created_at: now - age * 60000,
                  updated_at: now, pinned: false, read_at: nil, archived_at: nil, attachments: files)
        }
        cards = [
            card("form", "Pick the next run", body: "Loss fell to **0.12**.\n\n- Small is cheaper\n- Large may overfit", questions: [
                .init(id: "model", prompt: "Which model?", type: .single,
                      options: [.init(label: "Small", description: "2 hours"), .init(label: "Large", description: "9 hours")]),
                .init(id: "data", prompt: "Which data?", type: .multiple, options: [.init(label: "Train"), .init(label: "Extra")]),
                .init(id: "note", prompt: "Anything else?", type: .text, optional: true),
            ], age: 1),
            card("page", "Tune the threshold", html: """
                <h1>Threshold</h1><p id="state">Ready</p>
                <button onclick="state.textContent='Sent'; thyra.reply({threshold: 0.4})">Use 0.4</button>
                """, age: 5),
            card("00000000-0000-4000-8000-000000000001", "Disk almost full", body: "Delete the old checkpoints?",
                 choices: ["Delete", "Keep"], age: 9),
            card("file", "report.html", files: [.init(label: "report.html", kind: .file, path: "/Studio/Atlas/index.html")], age: 20),
        ]
    }

    func messages(archived: Bool, limit: Int, after: String?) async throws -> ThyraRPC.MessageBoardList {
        let shown = cards.filter { ($0.archived_at != nil) == archived }
        return .init(messages: shown, unread_count: shown.count { $0.read_at == nil }, next_cursor: nil)
    }
    func openMessage(_ id: String) async throws -> AgentCard {
        try change(id) { $0["read_at"] = 1 }
    }
    func answerMessage(_ id: String, reply: String) async throws { _ = try change(id) { $0["reply"] = reply } }
    func updateMessage(_ id: String, pinned: Bool?, read: Bool?, archived: Bool?) async throws {
        _ = try change(id) { card in
            if let pinned { card["pinned"] = pinned }
            if let read { card["read_at"] = read ? 1 : nil }
            if let archived { card["archived_at"] = archived ? 1 : nil }
        }
    }
    private func change(_ id: String, _ edit: (inout [String: Any]) -> Void) throws -> AgentCard {
        guard let index = cards.firstIndex(where: { $0.id == id }),
              var object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(cards[index])) as? [String: Any]
        else { throw URLError(.fileDoesNotExist) }
        edit(&object)
        // The wire always carries these keys, even when they are null.
        for key in ["read_at", "archived_at"] where object[key] == nil { object[key] = NSNull() }
        cards[index] = try JSONDecoder().decode(AgentCard.self, from: JSONSerialization.data(withJSONObject: object))
        return cards[index]
    }
}
#endif
