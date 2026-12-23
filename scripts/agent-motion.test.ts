import { expect, test } from "bun:test";
import { readTracks } from "./agent-motion";

test("reads keyframes as sorted poses and fades", () => {
  const { hop } = readTracks(`@keyframes ac-hop {
    50% { transform: translate(-10%, 4%) scale(0.76); }
    0%, 100% { opacity: 1; animation-timing-function: step-end; }
    25% { transform: scale(0.3) rotate(-120deg); opacity: 0; }
  }`);
  expect(hop).toEqual({
    pose: [
      [0.25, 0, 0, -120, 0, 0.3, 0.3, -1],
      [0.5, -0.1, 0.04, 0, 0, 0.76, 0.76, -1],
    ],
    fade: [
      [0, 1, 4],
      [0.25, 0, -1],
      [1, 1, 4],
    ],
  });
});

test("refuses a move Core Animation would apply in another order", () => {
  expect(() =>
    readTracks(
      "@keyframes ac-bad { 0% { transform: scale(1, 2) rotate(9deg); } }",
    ),
  ).toThrow("in order");
});

test("the app's keyframes match the web's", () => {
  const check = Bun.spawnSync(
    [process.execPath, "scripts/agent-motion.ts", "--check"],
    { cwd: new URL("..", import.meta.url).pathname },
  );
  expect(check.stderr.toString()).toBe("");
  expect(check.exitCode).toBe(0);
});
