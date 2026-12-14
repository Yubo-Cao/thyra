/**
 * Canonical preset dictionary for ThyraDictLZ v1, mirrored identically with
 * `shared/terminal-dict-v1.txt` (SHA-256:
 * 06e03b02fd6fefc78619f93b370c2b0fc59dd91e50063eb6014b978d455c3c96).
 * Exported as plain TypeScript so Vite, TypeScript (`tsc -b`), and Bun share
 * the exact bytes without bundler-specific raw-text loader config.
 */
export const TERMINAL_DICT_V1_TEXT =
  "\u001b[0m\u001b[m\u001b[?7l\u001b[?7h\u001b[2K\u001b[K\u001b[H\u001b[2J\u001b[?25h\u001b[?25l\u001b[r\u001b[1S\u001b[1T\u001b[2S\u001b[2T\u001b[38;2;\u001b[48;2;\u001b[38;5;\u001b[48;5;\u001b[1m\u001b[2m\u001b[3m\u001b[4m\u001b[7m\u001b[22m\u001b[23m\u001b[24m\u001b[27m\u001b[39m\u001b[49m\u001b[30m\u001b[31m\u001b[32m\u001b[33m\u001b[34m\u001b[35m\u001b[36m\u001b[37m\u001b[90m\u001b[91m\u001b[92m\u001b[93m\u001b[94m\u001b[95m\u001b[96m\u001b[97m]8;;\u001b\\────────────────────────────────────────────────────────────────────────────────════════════════════════════════════════════════════════════════════════════════╭╮╰╯┌┐└┘│┃║├┤┬┴┼❯ › → ● ○ ✓ ✗ ⚠ ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏Claude CodeCodexCursorThinkingRead(Edit(Write(Bash(Grep(Glob(ToolResultErrorWarningSuccessCompletedRunningPendingQueuedtokenscontextmodelcostmssecsMBKBGBhttp://https://localhost127.0.0.1/home//Users/src/test/packages/clients/server/shared/import export const let var function return async await class struct enum protocol public private internal static final override guard if else switch case for while try catch throw new true false null undefined nil self this super String Int Bool Void Error Result Task Actor Data URL JSON UTF8utf8.ts.tsx.swift.py.rs.go.json.md.yml.shgit statusgit diffgit commitbun testswift testnpm runcargo test        \n";

export const TERMINAL_DICT_V1_BYTES = new TextEncoder().encode(
  TERMINAL_DICT_V1_TEXT,
);
