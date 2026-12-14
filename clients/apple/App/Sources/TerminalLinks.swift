import InspectorKit
import SafariServices
import SSHKit
import SessionKit
import TerminalKit
import ThyraKit
import UIKit

extension AppEnvironment {
    func openTerminalLink(_ url: URL, in tab: OpenTerminal) {
        guard let host = tab.controller, host.viewIfLoaded?.window != nil else { return }
        if url.isFileURL {
            if tab.session.descriptor.kind == .thyra {
                guard current === tab else { return }
                let parsed = url.fragment.flatMap { TerminalPath("/#" + $0) }
                let position = parsed?.line.map { SourcePosition($0, col: parsed?.col ?? 1, endLine: parsed?.endLine, endCol: parsed?.endCol) }
                inspect(.init(path: url.path, position: position))
                return
            }
            Task {
                do {
                    let text = try await filePreview(url.path, in: tab)
                    guard host.viewIfLoaded?.window != nil else { return }
                    showText(text, title: url.lastPathComponent, from: host)
                } catch { self.error = error.localizedDescription }
            }
            return
        }
        let descriptor = tab.session.descriptor
        guard let port = TerminalLink.loopbackPort(url), let id = descriptor.profileID else {
            browse(url, from: host)
            return
        }
        let alert = UIAlertController(title: "Open Local Link", message: url.absoluteString, preferredStyle: .alert)
        if descriptor.kind == .thyra, let origin = settings.value.servers.first(where: { $0.id == id })?.origin,
           let name = origin.host(), let target = TerminalLink.via(url, host: name) {
            alert.addAction(UIAlertAction(title: "Open on \(name)", style: .default) { [weak self, weak host] _ in self?.browse(target, from: host) })
        } else if descriptor.kind == .ssh {
            alert.addAction(UIAlertAction(title: "Open through SSH", style: .default) { [weak self] _ in
                Task { await self?.openForward(url, port: port, profile: id) }
            })
        }
        alert.addAction(UIAlertAction(title: "Open on This Device", style: .default) { [weak self, weak host] _ in self?.browse(url, from: host) })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        host.present(alert, animated: true)
    }

    private func browse(_ url: URL, from host: UIViewController?) {
        guard let host, ["http", "https"].contains(url.scheme?.lowercased()), host.viewIfLoaded?.window != nil else { return }
        let browser = SFSafariViewController(url: url)
        host.present(browser, animated: true)
    }

    private func openForward(_ url: URL, port: Int, profile: UUID) async {
        let pool = portPool.ports(for: profile)
        guard pool.begin(using: credentials) else { error = "A port operation is already in progress."; return }
        defer { pool.finish() }
        do {
            let remote = url.host()?.contains(":") == true ? "::1" : "127.0.0.1"
            let active = await pool.tunnels.activeForwards()
            let local: Int
            if let existing = active.first(where: {
                $0.profileID == profile && $0.forward.remoteHost == remote && $0.forward.remotePort == port
            }) {
                local = existing.forward.localPort
            } else {
                local = try await pool.tunnels.start(.init(localPort: 0, remoteHost: remote, remotePort: port), profileID: profile)
                pool.forwards = await pool.tunnels.activeForwards().map(\.forward)
            }
            if let target = TerminalLink.via(url, host: "127.0.0.1", port: local) { browse(target, from: current?.controller) }
        } catch { self.error = error.localizedDescription }
    }

    private func filePreview(_ path: String, in tab: OpenTerminal) async throws -> String {
        let unavailable = SettingsFailure.invalid("Only text files up to 1 MB can be previewed.")
        let file: URL
        let profile = tab.session.descriptor.profileID
        if tab.session.descriptor.kind == .ssh, let profile {
            let ssh = try await SSHConnection.connect(profileID: profile, source: credentials)
            defer { Task { await ssh.close() } }
            let attributes = try await ssh.sftp.stat(path)
            guard !attributes.isDirectory, let size = attributes.size, size <= 1_048_576 else { throw unavailable }
            file = URL.temporaryDirectory.appending(path: UUID().uuidString)
            try await ssh.sftp.download(path, to: file)
        } else {
            let home = settings.file.deletingLastPathComponent().resolvingSymlinksInPath()
            file = home.appending(path: path).standardizedFileURL.resolvingSymlinksInPath()
            guard file.path.hasPrefix(home.path + "/") else { throw SettingsFailure.invalid("Outside the local shell.") }
        }
        defer { if tab.session.descriptor.kind == .ssh { try? FileManager.default.removeItem(at: file) } }
        let attributes = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard attributes.isRegularFile == true, let size = attributes.fileSize, size <= 1_048_576,
              let text = String(data: try Data(contentsOf: file), encoding: .utf8), !text.contains("\0") else { throw unavailable }
        return text
    }

    func showText(_ text: String, title: String, from host: UIViewController, find: Bool = false) {
        let preview = UIViewController()
        preview.title = title
        let body = UITextView()
        body.isEditable = false
        body.isFindInteractionEnabled = true
        body.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        body.text = text
        preview.view = body
        preview.navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak preview] _ in
            preview?.dismiss(animated: true)
        })
        host.present(UINavigationController(rootViewController: preview), animated: true) {
            if find { body.findInteraction?.presentFindNavigator(showingReplace: false) }
        }
    }
}
