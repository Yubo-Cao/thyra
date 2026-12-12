import Foundation
import SessionKit

/// Resolve a saved name or a direct destination to an app-owned profile/descriptor.
/// A direct SSH destination may need an ephemeral profile so the SSH provider can reopen it.
public protocol LocalShellHost: Sendable {
  func resolveSession(kind: SessionDescriptor.Kind, destination: String, command: String?)
    async throws -> SessionDescriptor
  func openFile(_ url: URL) async throws
  func readPasteboard() async throws -> String
  func writePasteboard(_ text: String) async throws
}

public struct LocalShellProvider: SessionProvider {
  public let kind = SessionDescriptor.Kind.local
  public let home: URL
  public let openSession: @Sendable (SessionDescriptor) async -> Void
  public var host: (any LocalShellHost)?
  public var registry = AppletRegistry.standard
  /// Each key is a directory name under the virtual root, each URL a trusted directory from the host.
  public var grantedDirectories: [String: URL] = [:]

  public init(
    home: URL, openSession: @escaping @Sendable (SessionDescriptor) async -> Void = { _ in }
  ) {
    self.home = home
    self.openSession = openSession
  }

  @MainActor public func makeSession(for descriptor: SessionDescriptor) throws
    -> any TerminalSession
  {
    try LocalShellSession(provider: self, descriptor: descriptor)
  }
}

public enum LocalShellError: Error, Equatable, Sendable { case notImplemented }

public actor LocalShellSession: TerminalSession {
  public nonisolated let id = UUID()
  public nonisolated let descriptor: SessionDescriptor
  public nonisolated let events: AsyncStream<SessionEvent>
  private let output: TerminalEvents
  private let provider: LocalShellProvider
  private let files: ShellFiles
  private var state = ShellState()
  private var size = TerminalSize.default
  private var started = false
  private var closed = false
  private var editor = LineEditor()
  private var decoder = KeyDecoder()
  private var continuation = ""
  private var pending = Data()
  private var job: Task<Void, Never>?
  private var jobID: UUID?
  private var raw = false
  private var inputEOF = false
  private var reading: CheckedContinuation<Data?, Never>?
  private var frame = TerminalFrame()
  private var flushTask: Task<Void, Never>?
  private var primaryPrompt: String?

  public init(provider: LocalShellProvider, descriptor: SessionDescriptor) throws {
    self.provider = provider
    self.descriptor = descriptor
    files = try ShellFiles(home: provider.home, grants: provider.grantedDirectories)
    if let cwd = descriptor.target {
      state.cwd = try files.path(cwd, from: "/")
      _ = try files.directory(state.cwd)
      state.vars["PWD"] = state.cwd
    }
    let queue = TerminalEvents()
    output = queue
    events = queue.stream
  }

  public func start(size: TerminalSize) async throws {
    guard !started, !closed else { return }
    self.size = Self.grid(size)
    state.history = ShellHistory.load(files)
    started = true
    output.yield(.title(descriptor.title))
    write("\u{1b}[?2004h")
    redraw()
  }

  private static func grid(_ size: TerminalSize) -> TerminalSize {
    var size = size
    size.columns = min(16384, max(1, size.columns))
    size.rows = min(16384, max(1, size.rows))
    return size
  }
  public func resize(_ size: TerminalSize) {
    self.size = Self.grid(size)
    if started && !closed && job == nil { redraw() }
  }
  public func close() { finish(code: nil) }
  private func finish(code: Int32?) {
    guard !closed else { return }
    flushFrame()
    closed = true
    job?.cancel()
    job = nil
    jobID = nil
    reading?.resume(returning: nil)
    reading = nil
    write("\u{1b}[?2004l")
    output.yield(.exited(code: code, reason: nil))
    output.finish()
  }
  private func write(_ text: String) { output.yield(.output(Data(text.utf8))) }
  private func redraw() {
    if primaryPrompt == nil { primaryPrompt = prompt(for: state) }
    let ps = job != nil ? "" : continuation.isEmpty ? primaryPrompt ?? "" : "> "
    write(editor.render(prompt: ps, columns: size.columns))
  }

  public func send(_ data: Data) {
    guard started, !closed else { return }
    // Paste whole runs. Drain before Ctrl-C so it can interrupt a command submitted
    // earlier in this same packet.
    var start = data.startIndex
    for index in data.indices where data[index] == 3 {
      pending.append(data[start..<index])
      drain()
      if job != nil {
        pending.removeAll()
        job?.cancel()
        deliver(nil)
        flushFrame()
        write("^C\r\n")
      } else {
        pending.append(3)
      }
      start = index + 1
    }
    pending.append(data[start...])
    drain()
  }

  private func drain() {
    var changed = false
    while !pending.isEmpty && !closed && (job == nil || reading != nil) {
      if raw && reading != nil {
        let byte = pending.removeFirst()
        deliver(Data([byte]))
        break
      }
      if let run = decoder.takePrintableRun(&pending) {
        editor.before += run
        changed = true
        continue
      }
      let byte = pending.removeFirst()
      for key in decoder.feed(byte) {
        switch key {
        case .enter:
          redraw()
          write("\r\n")
          let text = editor.text
          editor = LineEditor()
          changed = false
          if reading != nil { deliver(Data((text + "\n").utf8)) } else { submit(text) }
        case .interrupt:
          editor = LineEditor()
          continuation = ""
          state.status = 130
          write("^C\r\n")
          changed = true
        case .eof:
          if reading != nil {
            let text = editor.text
            editor = LineEditor()
            if text.isEmpty {
              inputEOF = true
              deliver(nil)
            } else {
              deliver(Data(text.utf8))
            }
          } else if editor.text.isEmpty {
            finish(code: Int32(clamping: state.status))
          } else {
            editor.edit(.delete, history: [])
            changed = true
          }
        case .clear:
          write("\u{1b}[2J\u{1b}[H")
          changed = true
        case .complete where job == nil:
          complete()
          changed = true
        default:
          editor.edit(key, history: job == nil ? state.history : [])
          changed = true
        }
      }
    }
    if changed && !closed { redraw() }
  }

  private func deliver(_ bytes: Data?) {
    let reader = reading
    reading = nil
    reader?.resume(returning: bytes)
  }
  private func read(_ id: UUID) async -> Data? {
    guard jobID == id, !inputEOF, !Task.isCancelled, reading == nil else { return nil }
    flushFrame()
    return await withTaskCancellationHandler {
      await withCheckedContinuation {
        reading = $0
        drain()
      }
    } onCancel: {
      Task { await self.cancelRead(id) }
    }
  }
  private func cancelRead(_ id: UUID) { if jobID == id { deliver(nil) } }
  private func setRaw(_ value: Bool, id: UUID) {
    guard jobID == id else { return }
    raw = value
  }
  private func display(_ bytes: Data, id: UUID) async throws {
    guard !bytes.isEmpty else { return }
    try await output.ready()
    guard jobID == id else { throw CancellationError() }
    frame.append(bytes)
    if frame.full {
      flushFrame()
    } else if flushTask == nil {
      // At most one display interval on a 120 Hz iPad. Flush synchronously at
      // keyboard reads and prompt/exit boundaries, even for very short commands.
      flushTask = Task {
        try? await Task.sleep(for: .milliseconds(8))
        if !Task.isCancelled { flushFrame() }
      }
    }
  }

  private func flushFrame() {
    flushTask?.cancel()
    flushTask = nil
    if let data = frame.take() { output.yield(.output(data)) }
  }

  private func submit(_ line: String) {
    let text = continuation + line
    let program: Node
    do { program = try Parser.parse(text) } catch SyntaxIssue.incomplete {
      continuation = text + "\n"
      redraw()
      return
    } catch {
      continuation = ""
      state.status = 2
      write("sh: \(shellMessage(error))\r\n")
      redraw()
      return
    }
    continuation = ""
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      redraw()
      return
    }
    if state.history.last != text {
      state.history.append(text)
      if state.history.count > 1000 { state.history.removeFirst() }
      ShellHistory.append(text, to: files)
    }
    let id = UUID()
    jobID = id
    inputEOF = false
    frame = TerminalFrame()
    let keyboard = ShellInput { [weak self] in await self?.read(id) }
    let screen = ShellOutput(isTerminal: true) { [weak self] bytes in
      try await self?.display(bytes, id: id)
    }
    let runtime = ShellRuntime(
      files: files, registry: provider.registry, host: provider.host,
      openSession: provider.openSession, keyboard: keyboard,
      raw: { [weak self] in await self?.setRaw($0, id: id) },
      size: { [weak self] in await self?.size ?? .default })
    let initial = state
    job = Task.detached { [weak self] in
      var shell = Interpreter(state: initial, runtime: runtime)
      do { try await shell.run(program, Streams(input: keyboard, out: screen, err: screen)) } catch
      {
        shell.state.status = 1
        if !Task.isCancelled { try? await screen.print("sh: \(shellMessage(error))\n") }
      }
      if Task.isCancelled { shell.state.status = 130 }
      await self?.completed(shell.state, id: id)
    }
  }

  private func completed(_ result: ShellState, id: UUID) {
    guard jobID == id, !closed else { return }
    flushFrame()
    primaryPrompt = nil
    state = result
    job = nil
    jobID = nil
    raw = false
    deliver(nil)
    editor = LineEditor()
    if state.exit {
      finish(code: Int32(clamping: state.status))
      return
    }
    redraw()
    drain()
  }

  private func complete() {
    let prefix = editor.before
    let word = CompletionWord(prefix)
    let token = word.text
    var choices: [String] = []
    if word.command && !token.contains("/") {
      let names = provider.registry.names + builtinNames + Array(state.aliases.keys)
      choices = Array(Set(names.filter { $0.hasPrefix(token) }))
    } else {
      let base = token.lastIndex(of: "/").map { String(token[...$0]) } ?? ""
      let fragment = String(token.dropFirst(base.count))
      let dir = base.hasPrefix("~/") ? String(base.dropFirst()) : base.isEmpty ? "." : base
      if let path = try? files.path(dir, from: state.cwd) {
        do {
          let directory = try files.directory(path)
          while let entry = try directory.next() {
            if entry.name.hasPrefix(fragment)
              && (!entry.name.hasPrefix(".") || fragment.hasPrefix("."))
            {
              choices.append(base + entry.name + (entry.isDirectory ? "/" : ""))
            }
          }
        } catch {
          output.yield(.bell)
          return
        }
      }
    }
    choices.sort()
    guard let first = choices.first else {
      output.yield(.bell)
      return
    }
    let common = first.commonPrefix(with: choices.last ?? first)
    let extra = common.dropFirst(token.count)
    if choices.count == 1 || !extra.isEmpty {
      editor.before = String(prefix[..<word.start]) + word.encoded(common)
    }
    if choices.count == 1 && !first.hasSuffix("/") { editor.before += " " }
    if extra.isEmpty && choices.count > 1 {
      write("\r\n" + printable(choices.joined(separator: "  ")) + "\r\n")
    }
  }
}
