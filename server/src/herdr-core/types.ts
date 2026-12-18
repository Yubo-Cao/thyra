/**
 * Wire types for `herdr-core` (`hc`) OpenRPC 1.3.2 and the shared `herdr-app`
 * layout document (`doc.get("herdr-app")` / `doc.set("herdr-app")`).
 */

export interface HcCoreInfo {
  id: string;
  name: string;
}

export interface HcHolderInfo {
  id?: string;
  pid?: number;
  version?: string;
  live?: number;
  [key: string]: unknown;
}

export interface HcHelloResult {
  core: HcCoreInfo;
  version: string;
  protocol: number;
  framed: boolean;
  features?: string[];
  [key: string]: unknown;
}

export interface HcStatusResult {
  core: HcCoreInfo;
  version: string;
  protocol?: number;
  pid?: number;
  uptime_ms?: number;
  live: number;
  finished: number;
  holder?: HcHolderInfo | null;
  holders?: HcHolderInfo[];
  [key: string]: unknown;
}

export interface HcForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

export type HcStatusState = "idle" | "working" | "done" | "blocked" | "error";

export interface HcStatus {
  state: HcStatusState;
  app?: string;
  kind?: "permission" | "question" | "auth" | string | null;
  msg?: string;
  progress?: number | null;
  title?: string;
  [key: string]: unknown;
}

export interface HcTerminal {
  address: string;
  argv: string[];
  cols: number;
  rows: number;
  created_ms: number;
  cwd: string;
  die_with_parent?: boolean;
  exit_code?: number | null;
  finished_ms?: number | null;
  foreground?: HcForeground | null;
  identity?: string;
  keep?: boolean;
  labels: Record<string, string>;
  name?: string | null;
  notify?: boolean;
  parent?: string | null;
  pid?: number | null;
  reason?: string | null;
  records?: Record<string, HcStatus>;
  reported?: boolean;
  rm?: boolean;
  screen?: string;
  signal?: number | null;
  state: "live" | "finished" | string;
  status?: HcStatus | null;
  status_ms?: number | null;
  template?: string | null;
  title: string;
  turn?: number;
  [key: string]: unknown;
}

export interface HcAttachResult {
  channel: number;
  terminal: HcTerminal;
  resize_notifications: boolean;
  automatic_input: boolean;
  size_control: boolean;
}

export interface HcReadResult {
  text: string;
  complete: boolean;
  how: "screen" | "history" | "stitched" | string;
  why?: string | null;
}

export interface HcDocGetResult {
  version: number;
  value: unknown;
}

export interface HcDocSetResult {
  version: number;
}

export interface HcExecResult {
  code: number | null;
  signal: number | null;
  ms: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
}

export interface HcSubscribeResult {
  channel?: number;
  seq: number;
  terminals: HcTerminal[];
}

export interface HcDisplayFacts {
  fg?: string | null;
  bg?: string | null;
  cursor?: string | null;
  cell?: [number, number] | null;
  palette?: Record<number, string> | string[] | null;
  appearance?: "dark" | "light" | null;
}

export interface HcFactsPayload {
  display?: HcDisplayFacts;
  size?: { cols: number; rows: number };
}

export interface HcSizeControl {
  cols: number;
  rows: number;
  leads: boolean;
}

export interface HcEvent {
  seq: number;
  type:
    | "created"
    | "lost"
    | "restarted"
    | "keep"
    | "finished"
    | "removed"
    | "status"
    | "turn"
    | "title"
    | "labels"
    | "size"
    | "doc"
    | string;
  terminal?: string;
  machine?: string;
  data: Record<string, unknown>;
}

/**
 * Shared layout document stored under `doc("herdr-app")`, byte-for-byte
 * compatible with `herdr-app/src/mirror.rs` and `herdr-app/src/layout.rs`.
 */
export const HERDR_APP_DOC_NAME = "herdr-app";

export type HerdrAppSize = { px: number } | { weight: number };

export type HerdrAppContent =
  | { terminal: string }
  | { mod: string; props?: unknown }
  | { tab: string; pane?: unknown }
  | { agent: string }
  | Record<string, unknown>;

export interface HerdrAppNodeBase {
  id: string;
  size?: HerdrAppSize;
  min?: number;
  max?: number;
  hidden?: boolean;
  title?: string;
  floating?: unknown[];
  [key: string]: unknown;
}

export type HerdrAppNode =
  | (HerdrAppNodeBase & { type: "block"; content: HerdrAppContent })
  | (HerdrAppNodeBase & { type: "row"; children: HerdrAppNode[] })
  | (HerdrAppNodeBase & { type: "column"; children: HerdrAppNode[] })
  | (HerdrAppNodeBase & {
      type: "stack";
      children: HerdrAppNode[];
      active?: string;
      header?: unknown;
    });

export interface HerdrAppTab {
  id: string;
  name: string;
  root: HerdrAppNode;
  [key: string]: unknown;
}

export interface HerdrAppSpace {
  id: string;
  name: string;
  folder: string;
  tabs: HerdrAppTab[];
  [key: string]: unknown;
}

export interface HerdrAppDocument {
  spaces: HerdrAppSpace[];
  [key: string]: unknown;
}

export type HerdrCoreTarget =
  | {
      kind: "socket";
      socketPath: string;
    }
  | {
      kind: "ssh";
      sshDestination: string;
      session?: string;
    }
  | {
      kind: "stdio";
      command: string[];
      env?: Record<string, string | undefined>;
    };
