import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { characterOffset } from "./AgentCharacter";

test("neighbouring icons start their loops apart", () => {
  const offsets = Array.from({ length: 20 }, (_, i) =>
    characterOffset(`_r_${i.toString(32)}_`),
  );
  expect(offsets.every((offset) => offset >= 0 && offset < 48)).toBe(true);
  expect(new Set(offsets).size).toBeGreaterThan(15);
  expect(characterOffset("_r_1_")).toBe(offsets[1]!);
});

test("characters animate only transform and opacity, and only with motion on", async () => {
  const css = await readFile(
    new URL("./AgentCharacter.css", import.meta.url),
    "utf8",
  );
  const start = css.indexOf("@keyframes");
  const frames = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, "");
  const animated = new Set(
    [...frames.matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((match) => match[1]),
  );
  animated.delete("animation-timing-function");
  expect([...animated].sort()).toEqual(["opacity", "transform"]);

  const rules = css.slice(0, start);
  const still = rules.slice(
    0,
    rules.indexOf("@media (prefers-reduced-motion: no-preference)"),
  );
  expect(still).not.toMatch(/\banimation(?:-[a-z]+)?\s*:/);
});
