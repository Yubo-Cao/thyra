import { describe, expect, test } from "bun:test";
import {
  authorize,
  canUsePaneDirectory,
  workspaceFileAccess,
} from "./authorize";
import { authorizeHttp, HTTP_POLICY } from "./http-policy";
import { DENIED_RPC_METHODS, RPC_POLICY } from "./policy";
import {
  httpMatrix,
  rpcMatrix,
  W1_PARAMS,
} from "../../test-support/authz/matrix";
import { PRINCIPALS, testDeps } from "../../test-support/authz/principals";

/**
 * The reviewed authorization matrix. Each row lists the roles allowed to
 * call a method (or route) on workspace w1: an instance admin, w1's owner,
 * editor and viewer, an outsider who owns only w2, an anonymous share-link
 * guest of w1, and a guest whose link shows only pane w1:p1 ("-": nobody).
 * The rows are generated from the policy tables, so a new method or route
 * fails this test until its row is reviewed and added here.
 */
const RPC_MATRIX: Record<string, string> = {
  "bridge.message_open": "admin owner editor viewer outsider",
  "bridge.message_reply": "admin owner editor viewer outsider",
  "bridge.notifications_key": "admin owner editor viewer outsider",
  "bridge.notifications_register": "admin owner editor viewer outsider",
  "bridge.notifications_view": "admin owner editor viewer outsider",
  "pane.notification_action": "admin owner editor",
  "draft.get": "admin owner editor",
  "draft.set": "admin owner editor",
  "message_board.list": "admin owner editor viewer outsider",
  "message_board.get": "admin owner editor viewer outsider",
  "message_board.create": "admin owner editor viewer outsider",
  "message_board.update": "admin owner editor viewer outsider",
  "message_board.credentials.issue": "admin owner editor viewer outsider",
  "message_board.credentials.list": "admin owner editor viewer outsider",
  "message_board.credentials.revoke": "admin owner editor viewer outsider",
  "agent.list": "admin owner editor viewer guest guest-pane",
  "agent.prompt": "-",
  // Agent sessions: reading follows the pane, acting follows pane input.
  "agent_session.approve": "admin owner editor",
  "agent_session.history": "admin owner editor",
  "agent_session.interrupt": "admin owner editor",
  "agent_session.list": "admin owner editor viewer guest guest-pane",
  "agent_session.resume": "admin owner editor",
  "agent_session.rewind": "admin owner editor",
  "agent_session.fork": "admin owner editor",
  "agent_session.send": "admin owner editor",
  "agent_session.set_mode": "admin owner editor",
  "agent_session.set_model": "admin owner editor",
  "agent_session.set_effort": "admin owner editor",
  "agent_session.unqueue": "admin owner editor",
  "agent_session.compact": "admin owner editor",
  "agent_session.subscribe": "admin owner editor viewer guest guest-pane",
  "agent_session.unsubscribe":
    "admin owner editor viewer outsider guest guest-pane",
  "bridge.identity": "admin owner editor viewer outsider guest guest-pane",
  "bridge.identity_profile": "admin owner editor viewer outsider",
  "bridge.pause_others": "admin",
  "bridge.ping": "admin owner editor viewer outsider guest guest-pane",
  "bridge.rtc_offer": "admin owner editor viewer outsider guest guest-pane",
  "bridge.status": "admin owner editor viewer outsider guest guest-pane",
  "collaboration.claim": "admin owner editor",
  "collaboration.leave": "admin owner editor viewer outsider guest guest-pane",
  "collaboration.list": "admin owner editor viewer outsider guest guest-pane",
  "collaboration.release": "admin owner editor viewer outsider",
  "collaboration.update": "admin owner editor viewer outsider guest guest-pane",
  "connections.connect": "admin",
  "connections.create": "admin",
  "connections.disconnect": "admin",
  "connections.list": "admin owner editor viewer outsider guest guest-pane",
  "connections.remove": "admin",
  "connections.set_default": "admin",
  "connections.test": "admin",
  "connections.update": "admin",
  "file.list": "admin owner editor viewer guest",
  "file.mkdir": "admin owner editor",
  "file.rename": "admin owner editor",
  "file.transfer": "admin owner editor",
  "file.trash": "admin owner editor",
  "file.restore": "admin owner editor",
  "file.extract": "admin owner editor",
  "file.compress": "admin owner editor",
  "file.job_cancel": "admin owner editor",
  "file.job": "admin owner editor viewer guest",
  "file.tools": "admin owner editor viewer guest",
  "file.read": "admin owner editor viewer guest",
  "file.resolve": "admin owner editor viewer guest",
  "file.stat": "admin owner editor viewer guest",
  "pane.attach_image": "admin owner editor",
  "file.write": "admin owner editor",
  "git.diff_file": "admin owner editor viewer guest",
  "git.diff_summary": "admin owner editor viewer guest",
  "git.pull": "admin owner editor",
  "integration.install": "-",
  "integration.list": "admin",
  "integration.uninstall": "-",
  "launcher.browse": "admin",
  "launcher.commands.get": "admin",
  "launcher.commands.set": "admin",
  "launcher.get": "admin",
  "launcher.launch": "admin",
  "launcher.pins.set": "admin",
  "pane.close": "admin owner editor",
  "pane.focus_direction": "admin owner editor",
  "pane.get": "admin owner editor viewer guest guest-pane",
  "pane.layout": "admin owner editor viewer guest guest-pane",
  "pane.list": "admin owner editor viewer guest guest-pane",
  // The matrix request names no source/target or destination; see the
  // rearranging tests below.
  "pane.move": "-",
  "pane.paste": "admin owner editor",
  "pane.resize": "admin owner editor",
  "pane.send_input": "admin owner editor",
  "shell.submit": "admin owner editor",
  "shell.history": "admin owner editor",
  "shell.complete": "admin owner editor",
  "shell.subscribe": "admin owner editor",
  "pane.send_key": "admin owner editor",
  "pane.send_keys": "admin owner editor",
  "pane.send_text": "admin owner editor",
  "pane.rename": "admin owner editor",
  "pane.split": "admin owner editor",
  "pane.swap": "-",
  "pane.zoom": "admin owner editor",
  "plugin.action.invoke": "admin",
  "plugin.disable": "-",
  "plugin.enable": "-",
  "server.live_handoff": "-",
  "server.stop": "-",
  "session.appearance": "admin owner editor viewer outsider guest guest-pane",
  "settings.get": "admin",
  "settings.terminal_transport.get": "admin",
  "settings.terminal_transport.update": "admin",
  "tab.close": "admin owner editor",
  "tab.create": "admin owner editor",
  "tab.focus": "admin owner editor",
  "tab.list": "admin owner editor viewer guest guest-pane",
  "tab.rename": "admin owner editor",
  "terminal.attach": "admin owner editor viewer guest guest-pane",
  "terminal.detach": "admin owner editor viewer outsider guest guest-pane",
  "terminal.display": "admin owner editor",
  "terminal.focus": "admin owner editor",
  "terminal.frame_ack": "admin owner editor viewer outsider guest guest-pane",
  "terminal.history": "admin owner editor viewer guest guest-pane",
  "terminal.host_theme": "admin",
  "terminal.input": "admin owner editor",
  "terminal.remote_mic": "admin owner editor",
  "terminal.key": "admin owner editor",
  "terminal.link.resolve": "admin owner editor viewer guest guest-pane",
  "terminal.preview_text": "admin owner editor viewer guest guest-pane",
  "terminal.resize": "admin owner editor",
  "terminal.scroll": "admin owner editor",
  "terminal.stream": "admin owner editor viewer outsider guest guest-pane",
  "workspace.arrange": "admin",
  "workspace.close": "admin owner",
  "workspace.create": "admin",
  "workspace.focus": "admin owner editor",
  "workspace.get": "-",
  "workspace.list": "admin owner editor viewer guest guest-pane",
  "workspace.rename": "admin owner",
  "worktree.create": "admin",
  "worktree.list": "admin owner editor viewer guest",
  "worktree.open": "admin",
  "worktree.remove": "admin",
};

const HTTP_MATRIX: Record<string, string> = {
  "admin.invites": "admin",
  "admin.invites.create": "admin",
  "admin.invites.resend": "admin",
  "admin.invites.revoke": "admin",
  "admin.page": "admin",
  "admin.signup": "admin",
  "admin.signup.set": "admin",
  "admin.users": "admin",
  "admin.users.detail": "admin",
  "admin.users.disable": "admin",
  "admin.users.emails": "admin",
  "admin.users.methods.remove": "admin",
  "admin.users.remove": "admin",
  "admin.users.revoke-sessions": "admin",
  "admin.users.role": "admin",
  "admin.users.tailscale": "admin",
  "api.health": "admin owner editor viewer outsider guest guest-pane",
  "auth.avatar": "admin owner editor viewer outsider",
  "auth.avatar.remove": "admin owner editor viewer outsider",
  "auth.avatar.source": "admin owner editor viewer outsider",
  "auth.email.add": "admin owner editor viewer outsider",
  "auth.email.confirm": "admin owner editor viewer outsider",
  "auth.identities.remove": "admin owner editor viewer outsider",
  "auth.methods": "admin owner editor viewer outsider",
  "auth.passkeys.rename": "admin owner editor viewer outsider",
  "auth.profile": "admin owner editor viewer outsider",
  "auth.sessions.revoke_others": "admin owner editor viewer outsider",
  "avatar.file": "admin owner editor viewer outsider guest guest-pane",
  "email.page": "admin owner editor viewer outsider guest guest-pane anonymous",
  "email.start":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "email.verify":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "invite.accept":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "invite.check":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "invite.page":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "invites.create": "admin owner",
  "oauth.callback":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "oauth.confirm":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "oauth.poll": "admin owner editor viewer outsider guest guest-pane anonymous",
  "oauth.start":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "auth.me": "admin owner editor viewer outsider guest guest-pane",
  "auth.passkeys": "admin owner editor viewer outsider",
  "auth.passkeys.remove": "admin owner editor viewer outsider",
  "auth.sessions": "admin owner editor viewer outsider",
  "auth.sessions.revoke": "admin owner editor viewer outsider",
  "connection.file-delete": "admin owner editor",
  "connection.file-thumbnail": "admin owner editor viewer guest",
  "connection.file-download": "admin owner editor viewer guest",
  "connection.file-raw": "admin owner editor viewer guest",
  "connection.file-upload": "admin owner editor",
  "connection.herdr-info": "admin owner editor viewer outsider",
  "connection.invalid": "admin owner editor viewer outsider guest guest-pane",
  "connection.upload-image": "admin owner editor outsider",
  "enroll.page":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "grants.list": "admin owner",
  "grants.set": "admin owner",
  health: "admin owner editor viewer outsider guest guest-pane anonymous",
  "herdr.setup": "admin",
  "herdr.status": "admin",
  "browser.activate": "admin",
  "browser.status": "admin",
  "browser.vnc": "admin",
  vscode: "admin",
  "vscode.status": "admin",
  "login.icon": "admin owner editor viewer outsider guest guest-pane anonymous",
  "login.page": "admin owner editor viewer outsider guest guest-pane anonymous",
  "login.script":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  logout: "admin owner editor viewer outsider guest guest-pane anonymous",
  "passkey.login":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "passkey.register":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  push: "admin owner editor viewer outsider",
  "share.create": "admin owner",
  "share.list": "admin owner",
  "share.page": "admin owner editor viewer outsider guest guest-pane anonymous",
  "share.redeem":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "share.revoke": "admin owner",
  "sso.authorize":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "sso.callback":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "sso.config": "admin owner editor viewer outsider guest guest-pane anonymous",
  "sso.code": "admin owner editor viewer outsider guest guest-pane anonymous",
  "sso.direct": "admin owner editor viewer outsider guest guest-pane anonymous",
  "sso.redeem": "admin owner editor viewer outsider guest guest-pane anonymous",
  "sso.start": "admin owner editor viewer outsider guest guest-pane anonymous",
  static: "admin owner editor viewer outsider guest guest-pane",
  "static.asset":
    "admin owner editor viewer outsider guest guest-pane anonymous",
  "update.check": "admin",
  "update.install": "admin",
  "remoteMic.status": "admin owner editor viewer outsider",
  "remoteMic.stream": "admin owner editor",
  "voice.cleanup": "admin owner editor outsider",
  "voice.status": "admin owner editor viewer outsider",
  "voice.transcribe": "admin owner editor outsider",
  ws: "admin owner editor viewer outsider guest guest-pane",
};

describe("authorization matrix", () => {
  test("covers every RPC method in the policy tables", () => {
    expect(Object.keys(RPC_MATRIX).sort()).toEqual(
      [
        ...Object.keys(RPC_POLICY),
        ...Object.keys(DENIED_RPC_METHODS),
        "workspace.get",
      ].sort(),
    );
  });

  test("RPC decisions match the reviewed matrix", async () => {
    expect(await rpcMatrix()).toEqual(RPC_MATRIX);
  });

  test("covers every HTTP route in the policy table", () => {
    expect(Object.keys(HTTP_MATRIX).sort()).toEqual(
      Object.keys(HTTP_POLICY).sort(),
    );
  });

  test("HTTP decisions match the reviewed matrix", async () => {
    expect(await httpMatrix()).toEqual(HTTP_MATRIX);
  });

  test("a repeated query parameter cannot name two targets", async () => {
    const decide = (query: string) =>
      authorizeHttp({
        route: "connection.file-download",
        principal: PRINCIPALS.viewer,
        connectionId: "c1",
        query: new URLSearchParams(query),
        deps: testDeps(),
        editsConnection: () => false,
      });
    expect((await decide("workspace_id=w1&path=a")).ok).toBe(true);
    // Handlers read the first value; the policy would read the last.
    for (const query of [
      "workspace_id=w1&scope=filesystem&scope=x&path=/etc/passwd",
      "workspace_id=w2&workspace_id=w1&path=a",
    ])
      expect((await decide(query)).ok).toBe(false);
  });
});

const request = (
  role: keyof typeof PRINCIPALS,
  method: string,
  params: Record<string, unknown>,
  deps = testDeps(),
  participantId = `web-${role}`,
) =>
  authorize(
    {
      principal: PRINCIPALS[role],
      method,
      params,
      connectionId: "c1",
      participantId,
    },
    deps,
  );

describe("pane directory access", () => {
  test("requires workspace input eligibility and respects claims without revoking checkout edits", () => {
    const pane = "w1:p1";
    const held = testDeps({
      claims: { [pane]: { participantId: "phone" } },
      participants: { phone: PRINCIPALS.owner.key },
    });
    for (const role of [
      "admin",
      "owner",
      "editor",
      "viewer",
      "guest",
      "guest-pane",
      "outsider",
    ] as const) {
      const principal = PRINCIPALS[role];
      const write = ["admin", "owner", "editor"].includes(role);
      expect(canUsePaneDirectory(testDeps(), principal, "c1", "w1", pane)).toBe(
        write,
      );
      const access = workspaceFileAccess(held, principal, "c1", "w1");
      expect(access.write).toBe(write);
      expect(access.canUsePane(pane)).toBe(role === "owner");
      expect(canUsePaneDirectory(held, principal, "c1", "", pane)).toBe(false);
      expect(canUsePaneDirectory(held, principal, null, "w1", pane)).toBe(
        false,
      );
    }
  });
  test("workspace file operations reject another workspace's pane", async () => {
    for (const method of [
      "file.list",
      "file.read",
      "file.write",
      "file.resolve",
      "file.stat",
    ])
      expect(
        (
          await request("editor", method, {
            workspace_id: "w1",
            pane_id: "w2:p1",
          })
        ).allowed,
      ).toBe(false);
  });
});

describe("authorize", () => {
  test("host-wide file scopes need an admin", async () => {
    for (const method of [
      "file.stat",
      "file.read",
      "file.list",
      "file.write",
      "file.rename",
      "file.transfer",
      "file.trash",
      "file.restore",
      "file.extract",
      "file.compress",
      "file.job",
      "file.job_cancel",
      "file.tools",
    ]) {
      const params = { workspace_id: "w1", scope: "filesystem", path: "/" };
      expect((await request("owner", method, params)).allowed).toBe(false);
      expect((await request("admin", method, params)).allowed).toBe(true);
      expect((await request("local", method, params)).allowed).toBe(true);
    }
  });

  test("every named id must be readable, and unknown ids fail closed", async () => {
    // A tab in w1 created from a source pane in w2.
    const cross = {
      workspace_id: "w1",
      browser_source: { pane_id: "w2:p1", workspace_id: "w1" },
    };
    expect((await request("editor", "tab.create", cross)).allowed).toBe(false);
    expect(
      (await request("editor", "terminal.attach", { terminal_id: "t2" }))
        .allowed,
    ).toBe(false);
    const unknown = await request("editor", "terminal.attach", {
      terminal_id: "nope",
    });
    expect(unknown).toMatchObject({ allowed: false });
    // Admins keep access to ids the bridge cannot place.
    expect(
      (await request("admin", "terminal.attach", { terminal_id: "nope" }))
        .allowed,
    ).toBe(true);
    // Members must name a workspace.
    expect((await request("owner", "pane.split", {})).allowed).toBe(false);
    // Lists filtered to a workspace need access to it.
    expect(
      (await request("outsider", "tab.list", { workspace_id: "w1" })).allowed,
    ).toBe(false);
    expect(
      (await request("viewer", "tab.list", { workspace_id: "w1" })).allowed,
    ).toBe(true);
  });

  test("an attachment only sizes for an eligible editor, even after claims or grants change", async () => {
    const claims: Record<string, { participantId: string }> = {};
    const deps = testDeps({
      claims,
      participants: {
        phone: PRINCIPALS.editor.key,
        other: PRINCIPALS.owner.key,
      },
    });
    const attach = async (role: keyof typeof PRINCIPALS) => {
      const result = await request(
        role,
        "terminal.attach",
        { terminal_id: "t1" },
        deps,
      );
      if (!result.allowed || !result.canSizeTerminal)
        throw new Error("missing sizing check");
      return result.canSizeTerminal;
    };
    for (const role of ["viewer", "guest", "guest-pane"] as const)
      expect((await attach(role))()).toBe(false);
    const editor = await attach("editor");
    expect(editor()).toBe(true);
    claims["w1:p1"] = { participantId: "phone" };
    expect(editor()).toBe(true);
    claims["w1:p1"] = { participantId: "other" };
    expect(editor()).toBe(false);
    delete claims["w1:p1"];
    expect(editor()).toBe(true);
    deps.roleOn = () => "viewer";
    expect(editor()).toBe(false);
  });

  test("single writer: input needs the claim or an unclaimed pane", async () => {
    const claimed = testDeps({
      claims: { "w1:p1": { participantId: "web-other" } },
      participants: { "web-other": PRINCIPALS.admin.key },
    });
    for (const role of ["editor", "owner"] as const) {
      for (const method of [
        "terminal.input",
        "pane.send_text",
        "shell.submit",
        "shell.history",
        "shell.complete",
        "shell.subscribe",
        "terminal.resize",
        "terminal.focus",
        "agent_session.send",
        "agent_session.interrupt",
        "agent_session.approve",
        "agent_session.set_mode",
        "agent_session.set_model",
        "agent_session.set_effort",
        "agent_session.unqueue",
        "agent_session.compact",
        "agent_session.resume",
        "agent_session.rewind",
        "agent_session.fork",
      ]) {
        const decision = await request(role, method, W1_PARAMS, claimed);
        expect(decision.allowed).toBe(false);
        if (!decision.allowed)
          expect(decision.message).toContain("take control");
      }
    }
    for (const action of ["take", "join", "pin", "release"])
      expect(
        (
          await request(
            "editor",
            "terminal.display",
            { ...W1_PARAMS, action },
            claimed,
          )
        ).allowed,
      ).toBe(action === "release");
    // The holder, and the holder's other pages, may write.
    expect(
      (
        await request(
          "editor",
          "terminal.input",
          W1_PARAMS,
          claimed,
          "web-other",
        )
      ).allowed,
    ).toBe(true);
    const ownPages = testDeps({
      claims: { "w1:p1": { participantId: "web-editor-phone" } },
      participants: { "web-editor-phone": PRINCIPALS.editor.key },
    });
    expect(
      (await request("editor", "terminal.input", W1_PARAMS, ownPages)).allowed,
    ).toBe(true);
    // Input to an unclaimed pane claims it; resizing does not.
    expect(await request("editor", "terminal.input", W1_PARAMS)).toMatchObject({
      allowed: true,
      autoClaim: true,
      paneId: "w1:p1",
    });
    expect(await request("editor", "terminal.resize", W1_PARAMS)).toMatchObject(
      {
        allowed: true,
        autoClaim: false,
      },
    );
    // One controller: taking the display moves the input claim along, from
    // the person's other pages too.
    for (const [action, deps, autoClaim] of [
      ["take", undefined, true],
      ["pin", undefined, true],
      ["join", undefined, false],
      ["take", ownPages, true],
    ] as const)
      expect(
        await request(
          "editor",
          "terminal.display",
          { ...W1_PARAMS, action },
          deps,
        ),
      ).toMatchObject({ allowed: true, autoClaim });
    // Loading a shell editor on every mounted split leaves input free.
    for (const method of [
      "shell.subscribe",
      "shell.history",
      "shell.complete",
      "shell.submit",
    ]) {
      expect(
        await request("editor", method, { pane_id: "w1:p1" }),
      ).toMatchObject({
        allowed: true,
        autoClaim: method === "shell.submit",
        paneId: "w1:p1",
      });
    }
    // Viewers never write, claim or not.
    expect((await request("viewer", "terminal.input", W1_PARAMS)).allowed).toBe(
      false,
    );
    // Prompting an agent session claims its pane like typing into it does;
    // reading the session works whoever holds the pane.
    expect(
      await request("editor", "agent_session.send", { pane_id: "w1:p1" }),
    ).toMatchObject({ allowed: true, autoClaim: true, paneId: "w1:p1" });
    expect(
      (
        await request(
          "viewer",
          "agent_session.subscribe",
          { pane_id: "w1:p1" },
          claimed,
        )
      ).allowed,
    ).toBe(true);
    for (const role of ["viewer", "guest", "outsider"] as const)
      expect(
        (await request(role, "agent_session.send", { pane_id: "w1:p1" }))
          .allowed,
      ).toBe(false);
    // The stored conversations of the directory are for those who may act
    // on the session: an editor reads them without holding the pane, a
    // viewer or a share-link guest never does.
    expect(
      await request(
        "editor",
        "agent_session.history",
        { pane_id: "w1:p1" },
        claimed,
      ),
    ).toMatchObject({ allowed: true });
    // Reading them does not take control of the pane either.
    const unclaimed = await request("editor", "agent_session.history", {
      pane_id: "w1:p1",
    });
    expect(unclaimed.allowed).toBe(true);
    expect(unclaimed).not.toHaveProperty("autoClaim");
    for (const role of ["viewer", "guest", "guest-pane", "outsider"] as const)
      expect(
        (await request(role, "agent_session.history", { pane_id: "w1:p1" }))
          .allowed,
      ).toBe(false);
    // A link narrowed to one pane reads that pane's session only.
    expect(
      (
        await request("guest-pane", "agent_session.subscribe", {
          pane_id: "w1:p2",
        })
      ).allowed,
    ).toBe(false);
    expect(
      (
        await request("outsider", "agent_session.subscribe", {
          pane_id: "w1:p1",
        })
      ).allowed,
    ).toBe(false);
  });

  test("viewers never move the shared history; non-holders scroll history only", async () => {
    const scroll = { terminal_id: "t1", direction: "up", source: "page-key" };
    // Herdr keeps one history position per pane: a viewer reads history
    // with terminal.history and browses it locally instead.
    expect((await request("viewer", "terminal.scroll", scroll)).allowed).toBe(
      false,
    );
    expect(
      (await request("viewer", "terminal.history", { pane_id: "w1:p1" }))
        .allowed,
    ).toBe(true);
    const claimed = testDeps({
      claims: { "w1:p1": { participantId: "web-other" } },
    });
    expect(
      await request("editor", "terminal.scroll", scroll, claimed),
    ).toMatchObject({ allowed: true, params: { source: "history" } });
    // A wheel, which may reach a full-screen app as cursor keys, too.
    const wheel = { ...scroll, source: "wheel" };
    expect((await request("viewer", "terminal.scroll", wheel)).allowed).toBe(
      false,
    );
    expect(
      await request("editor", "terminal.scroll", wheel, claimed),
    ).toMatchObject({ allowed: true, params: { source: "history" } });
    expect(await request("editor", "terminal.scroll", scroll)).toMatchObject({
      allowed: true,
      params: { source: "page-key" },
    });
  });

  test("claims: editors and up; owners take over anytime; protection is capped", async () => {
    const claim = { pane_id: "w1:p1", takeover: true, protect_ms: 60_000 };
    expect(
      (await request("viewer", "collaboration.claim", claim)).allowed,
    ).toBe(false);
    expect(await request("editor", "collaboration.claim", claim)).toMatchObject(
      {
        allowed: true,
        takeoverAnytime: false,
        params: { protect_ms: 15_000 },
      },
    );
    for (const role of ["owner", "admin", "local"] as const)
      expect(await request(role, "collaboration.claim", claim)).toMatchObject({
        allowed: true,
        takeoverAnytime: true,
      });
    // An editor takes control from their own other window during its
    // protection, but not from another person.
    const ownPage = testDeps({
      claims: { "w1:p1": { participantId: "web-editor-phone" } },
      participants: { "web-editor-phone": PRINCIPALS.editor.key },
    });
    expect(
      await request("editor", "collaboration.claim", claim, ownPage),
    ).toMatchObject({ allowed: true, takeoverAnytime: true });
    const otherPerson = testDeps({
      claims: { "w1:p1": { participantId: "web-other" } },
      participants: { "web-other": PRINCIPALS.admin.key },
    });
    expect(
      await request("editor", "collaboration.claim", claim, otherPerson),
    ).toMatchObject({ allowed: true, takeoverAnytime: false });
  });

  test("routine host calls from members get a harmless answer", async () => {
    expect((await request("viewer", "settings.get", {})).allowed).toBe(false);
  });

  test("swapping panes needs write on both panes", async () => {
    const swap = (role: keyof typeof PRINCIPALS, params: object) =>
      request(role, "pane.swap", { ...params }).then((d) => d.allowed);
    const both = { source_pane_id: "w1:p1", target_pane_id: "w1:p2" };
    expect(await swap("editor", both)).toBe(true);
    expect(await swap("owner", both)).toBe(true);
    expect(await swap("viewer", both)).toBe(false);
    expect(await swap("guest", both)).toBe(false);
    // The outsider owns w2 but cannot write w1, in either position.
    const cross = { source_pane_id: "w2:p1", target_pane_id: "w1:p1" };
    expect(await swap("outsider", cross)).toBe(false);
    expect(
      await swap("outsider", {
        source_pane_id: "w1:p1",
        target_pane_id: "w2:p1",
      }),
    ).toBe(false);
    // Both panes must be named; the directional form is not exposed.
    expect(await swap("editor", { source_pane_id: "w1:p1" })).toBe(false);
    expect(await swap("editor", { target_pane_id: "w1:p2" })).toBe(false);
    expect(await swap("admin", { direction: "right", pane_id: "w1:p1" })).toBe(
      false,
    );
  });

  test("moving a pane stays inside its own tab", async () => {
    const move = (
      role: keyof typeof PRINCIPALS,
      destination: Record<string, unknown>,
      paneId = "w1:p1",
    ) =>
      request(role, "pane.move", {
        pane_id: paneId,
        focus: false,
        destination: {
          split: "right",
          position: "after",
          ...destination,
        },
      }).then((d) => d.allowed);
    const sameTab = { type: "tab", tab_id: "w1:t1", target_pane_id: "w1:p2" };
    expect(await move("editor", sameTab)).toBe(true);
    expect(await move("admin", sameTab)).toBe(true);
    expect(await move("viewer", sameTab)).toBe(false);
    expect(await move("guest-pane", sameTab)).toBe(false);
    // Another tab of the same workspace, named directly or through its pane.
    expect(
      await move("admin", {
        type: "tab",
        tab_id: "w1:t2",
        target_pane_id: "w1:p3",
      }),
    ).toBe(false);
    expect(
      await move("admin", {
        type: "tab",
        tab_id: "w1:t1",
        target_pane_id: "w1:p3",
      }),
    ).toBe(false);
    expect(
      await move(
        "admin",
        { type: "tab", tab_id: "w1:t2", target_pane_id: "w1:p1" },
        "w1:p3",
      ),
    ).toBe(false);
    // Another workspace.
    expect(
      await move("admin", {
        type: "tab",
        tab_id: "w2:t1",
        target_pane_id: "w2:p1",
      }),
    ).toBe(false);
    // New tabs and workspaces, and incomplete destinations.
    expect(await move("admin", { type: "new_tab", workspace_id: "w1" })).toBe(
      false,
    );
    expect(await move("admin", { type: "new_workspace" })).toBe(false);
    expect(await move("admin", { type: "tab", tab_id: "w1:t1" })).toBe(false);
    expect(
      (await request("admin", "pane.move", { pane_id: "w1:p1" })).allowed,
    ).toBe(false);
    // Into another workspace: whoever may arrange workspaces.
    const other = { type: "workspace", workspace_id: "w2" };
    expect(await move("admin", other)).toBe(true);
    expect(await move("owner", other)).toBe(false);
    expect(await move("editor", other)).toBe(false);
    expect(await move("guest-pane", other)).toBe(false);
    expect(await move("admin", { type: "workspace" })).toBe(false);
    // Unknown panes fail closed, even for admins.
    expect(
      await move("admin", {
        type: "tab",
        tab_id: "w1:t1",
        target_pane_id: "w1:p9",
      }),
    ).toBe(false);
  });

  test("routing: another connection grants nothing", async () => {
    const decision = await authorize(
      {
        principal: PRINCIPALS.owner,
        method: "file.read",
        params: { workspace_id: "w1" },
        connectionId: "c2",
        participantId: null,
      },
      testDeps(),
    );
    expect(decision.allowed).toBe(false);
  });
});

describe("share-link guests", () => {
  test("guests are viewers of their one workspace and never write", async () => {
    for (const method of [
      "terminal.input",
      "terminal.resize",
      "terminal.focus",
      "collaboration.claim",
      "collaboration.release",
      "bridge.identity_profile",
      "file.write",
    ])
      expect((await request("guest", method, W1_PARAMS)).allowed).toBe(false);
    // Another workspace is invisible.
    expect(
      (await request("guest", "terminal.attach", { terminal_id: "t2" }))
        .allowed,
    ).toBe(false);
    expect(
      (await request("guest", "tab.list", { workspace_id: "w2" })).allowed,
    ).toBe(false);
    // Guests read history without moving anyone's view.
    expect(
      (
        await request("guest", "terminal.scroll", {
          terminal_id: "t1",
          direction: "up",
          source: "wheel",
        })
      ).allowed,
    ).toBe(false);
    expect(
      (await request("guest", "terminal.history", { pane_id: "w1:p1" }))
        .allowed,
    ).toBe(true);
  });

  test("a pane link admits only its pane and the tab holding it", async () => {
    const pane = (method: string, params: Record<string, unknown>) =>
      request("guest-pane", method, params).then(
        (decision) => decision.allowed,
      );
    expect(await pane("terminal.attach", { terminal_id: "t1" })).toBe(true);
    expect(await pane("pane.layout", { pane_id: "w1:p1" })).toBe(true);
    expect(await pane("pane.layout", { tab_id: "w1:t1" })).toBe(true);
    // The other pane of the same tab, and its terminal.
    expect(await pane("terminal.attach", { terminal_id: "t3" })).toBe(false);
    expect(await pane("pane.get", { pane_id: "w1:p2" })).toBe(false);
    expect(await pane("terminal.preview_text", { pane_id: "w1:p2" })).toBe(
      false,
    );
    expect(await pane("terminal.history", { pane_id: "w1:p2" })).toBe(false);
    // Another tab, and workspace-wide reads.
    expect(await pane("pane.layout", { tab_id: "w1:t9" })).toBe(false);
    expect(await pane("file.read", { workspace_id: "w1", path: "a" })).toBe(
      false,
    );
    expect(await pane("git.diff_summary", { workspace_id: "w1" })).toBe(false);
    // Lists name only the workspace; the bridge filters their items.
    expect(await pane("pane.list", { workspace_id: "w1" })).toBe(true);
    // Unknown terminals fail closed.
    expect(await pane("terminal.attach", { terminal_id: "nope" })).toBe(false);
  });
});

describe("terminal.scroll live reauthorization", () => {
  test("final review #6: canControlScroll re-reads live roles and preserves initial denial", async () => {
    let liveRole: "editor" | "viewer" = "editor";
    let claimedByOther = false;
    const base = testDeps();
    const deps = {
      ...base,
      roleOn: (
        principal: Parameters<typeof base.roleOn>[0],
        conn: string,
        ws: string,
      ) =>
        principal.key === PRINCIPALS.editor.key && ws === "w1"
          ? liveRole
          : base.roleOn(principal, conn, ws),
      claimOf: (conn: string, paneId: string) =>
        claimedByOther && paneId === "w1:p1"
          ? { participantId: "other-participant", since: 1 }
          : base.claimOf(conn, paneId),
      principalOfParticipant: (id: string) =>
        id === "other-participant"
          ? "someone-else"
          : base.principalOfParticipant(id),
    };

    const allowed = await authorize(
      {
        principal: PRINCIPALS.editor,
        connectionId: "c1",
        participantId: "p-editor",
        method: "terminal.scroll",
        params: { terminal_id: "t1", direction: "up", source: "wheel" },
      },
      deps,
    );
    expect(allowed.allowed).toBe(true);
    if (allowed.allowed) {
      expect(allowed.canControlScroll?.()).toBe(true);
      // Role revoked to viewer while queued -> must deny at execution time.
      liveRole = "viewer";
      expect(allowed.canControlScroll?.()).toBe(false);
    }

    // Initially denied because another participant held a claim -> stays denied even if claim clears.
    liveRole = "editor";
    claimedByOther = true;
    const denied = await authorize(
      {
        principal: PRINCIPALS.editor,
        connectionId: "c1",
        participantId: "p-editor",
        method: "terminal.scroll",
        params: { terminal_id: "t1", direction: "up", source: "wheel" },
      },
      deps,
    );
    expect(denied.allowed).toBe(true);
    if (denied.allowed) {
      expect(denied.params.source).toBe("history");
      claimedByOther = false;
      expect(denied.canControlScroll?.()).toBe(false);
    }
  });
});
