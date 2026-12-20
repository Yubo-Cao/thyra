import { describe, expect, test } from "bun:test";
import {
  EAGER_CREDIT_CHUNK,
  StreamCredit,
  ViewerCredit,
} from "./viewer-credit";

function lane() {
  const granted: number[] = [];
  const credit = new StreamCredit();
  credit.bind({ sendCredit: (bytes) => granted.push(bytes) });
  return { credit, granted, total: () => granted.reduce((a, b) => a + b, 0) };
}

describe("viewer credit", () => {
  test("credits a viewer that never acknowledges in eager chunks", () => {
    const viewer = new ViewerCredit();
    const a = lane();
    viewer.sent(a.credit, EAGER_CREDIT_CHUNK - 1, 1);
    expect(a.total()).toBe(0);
    viewer.sent(a.credit, 1, 2);
    expect(a.granted).toEqual([EAGER_CREDIT_CHUNK]);
  });

  test("once acknowledging, credits only acknowledged frames, cumulatively", () => {
    const viewer = new ViewerCredit();
    const a = lane();
    viewer.sent(a.credit, 100, 1);
    viewer.ack(1);
    // The first ack returns what eager mode still owed.
    expect(a.total()).toBe(100);
    viewer.sent(a.credit, 10, 2);
    viewer.sent(a.credit, 20, 3);
    viewer.sent(a.credit, 30, 4);
    expect(a.total()).toBe(100);
    expect(viewer.outstanding).toBe(60);
    viewer.ack(3);
    expect(a.total()).toBe(130);
    viewer.ack();
    expect(a.total()).toBe(160);
    expect(viewer.outstanding).toBe(0);
  });

  test("dropped output is returned at once and replaced streams are forgotten", () => {
    const viewer = new ViewerCredit();
    const a = lane();
    const b = lane();
    viewer.ack();
    viewer.sent(a.credit, 50);
    expect(a.total()).toBe(50);
    viewer.sent(a.credit, 70, 5);
    viewer.sent(b.credit, 80, 6);
    viewer.forget(a.credit);
    viewer.ack(6);
    expect(a.total()).toBe(50);
    expect(b.total()).toBe(80);
  });

  test("holds credit until the stream's attach resolves", () => {
    const granted: number[] = [];
    const credit = new StreamCredit();
    credit.grant(10);
    credit.grant(5);
    expect(granted).toEqual([]);
    credit.bind({ sendCredit: (bytes) => granted.push(bytes) });
    expect(granted).toEqual([15]);
  });
});
