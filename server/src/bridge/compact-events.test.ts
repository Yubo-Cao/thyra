import { expect, jest, test } from "bun:test";
import { createCompactEvents } from "./compact-events";

test("compact sessions receive display ownership but no presence or focus snapshots", () => {
  const push = createCompactEvents();
  const seen: string[] = [];
  for (const event of [
    "collaboration.updated",
    "collaboration.focus",
    "collaboration.display",
    "collaboration_updated",
  ])
    push({ event }, () => seen.push(event));
  expect(seen).toEqual(["collaboration.display"]);
});

test("compact sessions keep the latest activity per pane and deliver prompts immediately", () => {
  jest.useFakeTimers();
  try {
    const push = createCompactEvents();
    const seen: string[] = [];
    const report = (pane_id: string, agent_status: string) =>
      push(
        { event: "pane.agent_status_changed", data: { pane_id, agent_status } },
        () => seen.push(pane_id + agent_status),
      );
    push({ event: "collaboration_updated" }, () => seen.push("presence"));
    report("a", "idle");
    report("b", "working");
    report("a", "working");
    report("b", "blocked");
    expect(seen).toEqual(["bblocked"]);
    push({ event: "pane.title_changed", data: { pane_id: "a" } }, () =>
      seen.push("title"),
    );
    report("c", "working");
    push({ event: "pane.closed", data: { pane_id: "c" } }, () =>
      seen.push("closed"),
    );
    jest.advanceTimersByTime(200);
    expect(seen).toEqual(["bblocked", "title", "closed", "aworking"]);
  } finally {
    jest.useRealTimers();
  }
});
