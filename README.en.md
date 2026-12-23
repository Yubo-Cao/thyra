# Thyra

[简体中文](./README.md) | English

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./site/assets/thyra-lockup-on-charcoal.png" />
    <img src="./site/assets/thyra-lockup-charcoal.png" alt="Thyra logo" width="400" />
  </picture>
</p>

A **browser client** for [Herdr](https://herdr.dev). Control terminals and
watch agent status on desktop or mobile. Open file previews and the host's
VS Code beside the terminal in the [Workspace Inspector](./FEATURES.md#workspace-inspector).
Watch an agent on a tablet and type from your phone without resizing it.
Run Claude Code and Codex in an [agent view](./FEATURES.md#agent-view) instead of their terminal UI: a streamed Markdown transcript, tool calls and diffs that open in place, approval buttons, and a prompt box with live Markdown preview and image attachments.
See and drive the headed browser your agents use, and get notified when one hands you a tab.
Keep agent handoffs in a persistent [message board](./FEATURES.md#agent-message-board), with unread counts, pins, and artifact links.
**Requires a [herdr-core](./docs/DEPLOYMENT.md#herdr-compatibility) server;** the installer sets one up.

## Screenshots

### Desktop

[![Thyra with Claude working in a terminal and the Changes inspector showing a wrapped diff][desktop-changes]][desktop-changes]

Agents and their status in the workspace tree, a live terminal, and the working-tree diff side by side.

<!-- markdownlint-disable MD033 -->

<table width="100%">
  <thead>
    <tr>
      <th width="100%" align="center">File preview (light theme)</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td width="100%" align="center" valign="top">
        <a href="./docs/images/thyra-desktop-files.png"><img src="./docs/images/thyra-desktop-files.png" alt="Expanded file explorer rendering a README with a Mermaid diagram and a table, in the light theme" width="100%" /></a>
      </td>
    </tr>
  </tbody>
</table>

### Mobile

<table width="100%">
  <thead>
    <tr>
      <th width="33.33%" align="center">Project launcher</th>
      <th width="33.33%" align="center">Shortcut grid</th>
      <th width="33.33%" align="center">Diff review</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td width="33.33%" align="center" valign="top">
        <a href="./docs/images/thyra-mobile-launcher.png"><img src="./docs/images/thyra-mobile-launcher.png" alt="Launcher sheet with pinned and recent folders, showing agent buttons for the selected folder" width="100%" /></a>
      </td>
      <td width="33.33%" align="center" valign="top">
        <a href="./docs/images/thyra-mobile-terminal.png"><img src="./docs/images/thyra-mobile-terminal.png" alt="Phone terminal with the shortcut grid open and Ctrl latched for the next key" width="100%" /></a>
      </td>
      <td width="33.33%" align="center" valign="top">
        <a href="./docs/images/thyra-mobile-changes.png"><img src="./docs/images/thyra-mobile-changes.png" alt="Unified, wrapped diff of a changed file on a phone" width="100%" /></a>
      </td>
    </tr>
  </tbody>
</table>

<!-- markdownlint-enable MD033 -->

Click any screenshot to open the full-resolution image.
The interface is also available in Simplified Chinese; the default [Chinese README](./README.md) shows it.

[desktop-changes]: ./docs/images/thyra-desktop-changes.png

## Quick start

Linux (x86-64, ARM64) and macOS (Apple Silicon, Intel):

```bash
curl -fsSL https://github.com/Yubo-Cao/thyra/releases/latest/download/install.sh | sh
```

Windows 10 1809+ and 11 (x64, ARM64), in PowerShell:

```powershell
irm https://github.com/Yubo-Cao/thyra/releases/latest/download/install.ps1 | iex
```

The installer verifies SHA-256 checksums, installs Thyra and the herdr-core server build it pins into your user account without sudo or administrator rights, starts both in the background (and again after a reboot), and prints the address: `http://127.0.0.1:8787` on the same machine.
It never replaces a herdr-core you installed yourself. Upgrading from 0.12 or older? Read [this first](./docs/DEPLOYMENT.md#upgrading-from-thyra-012).
Rerun the same command to upgrade; `sh -s -- --uninstall` (or `-Uninstall` on Windows) removes it.
For phones and other computers, publish the loopback address privately with [Tailscale Serve](./docs/TUTORIAL.md#tailscale).
See [deployment](./docs/DEPLOYMENT.md#install-with-the-one-line-installer) for options, manual installs, services, and remote access.

## Install as a PWA

**PWA installation is recommended for daily use:** a separate app window without
browser tabs or the address bar. Open and authenticate with Thyra, then install:

- **iPhone/iPad Safari:** Share -> Add to Home Screen.
- **macOS Safari 17+:** File -> Add to Dock.
- **Chrome/Edge:** browser menu -> Install app.

The process must stay running and reachable. **PWA mode is not offline access.**

## Documentation

- [Website](https://thyra.yubo.fun/) and
  [hands-on tutorial](https://thyra.yubo.fun/tutorial/)
  ([Markdown](./docs/TUTORIAL.md)): local work, mobile, and private remote access.
- [Features and shortcuts](./FEATURES.md)
- [Deployment](./docs/DEPLOYMENT.md): installation, configuration, services, builds.
- [Architecture](./docs/ARCHITECTURE.md): system contracts.
- [Security](./SECURITY.md) and [contributing](./CONTRIBUTING.md).

## Development

Use Bun 1.4.1 or newer and a running herdr-core server:

```bash
bun install --frozen-lockfile
# Run in separate terminals:
bun run dev:server
bun run dev:web
```

Open <http://localhost:5173>. See [CONTRIBUTING.md](./CONTRIBUTING.md) for checks
and pull requests.

## Security

Thyra controls terminals and modifies real files. Keep the default loopback
binding; read [SECURITY.md](./SECURITY.md) before allowing another device access.
Tailnet users log in automatically as admins, everyone else with a passkey, and workspaces are shared as viewer, editor or owner ([accounts and login](./docs/DEPLOYMENT.md#accounts-and-login)).
Guests without an account can watch one workspace or pane through an expiring, revocable read-only link ([read-only share links](./docs/DEPLOYMENT.md#read-only-share-links)).
Behind a public Cloudflare Tunnel address, tailnet devices are signed in automatically by their Tailscale identity ([tailnet sign-in](./docs/DEPLOYMENT.md#tailnet-sign-in-on-the-public-address)), and other pages move their bridge traffic off the tunnel onto a peer-to-peer WebRTC data channel ([peer-to-peer transport](./docs/DEPLOYMENT.md#peer-to-peer-transport)).
Optional email, GitHub, Google, Microsoft and any OpenID Connect single sign-on are invite-only by default; owners invite people by email from **Share workspace**, and admins invite to the instance, open sign-up to their email domains, or bind email addresses and other sign-in methods to accounts on the admin page (`/admin`) ([sign-in providers](./docs/DEPLOYMENT.md#sign-in-providers)).

## License

Code: [MIT](./LICENSE). Thyra began as a fork of Roamgate by Arthur; the original copyright notice is kept in the license.
Bundled fonts and brand assets retain their original terms; see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
