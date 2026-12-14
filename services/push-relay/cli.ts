#!/usr/bin/env bun
import webpush from "web-push";
import { configuredApns } from "./apns";
import { createRelay, defaults } from "./relay";
import { openStore, type Limit } from "./store";

function number(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error("Expected a positive integer");
  return value;
}
function limit(name: string, base: Limit) {
  return {
    burst: number(name + "_BURST", base.burst),
    perMinute: number(name + "_PER_MINUTE", base.perMinute),
    daily: number(name + "_DAILY", base.daily),
  };
}
async function main() {
  const [command = "serve", file] = process.argv.slice(2);
  if (command === "send-test" && file) {
    const { subscription, vapidDetails } = await Bun.file(file).json();
    const endpoint = new URL(subscription.endpoint);
    if (
      endpoint.protocol !== "https:" &&
      !(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")
    )
      throw new Error("Expected HTTPS");
    const details = webpush.generateRequestDetails(
      subscription,
      JSON.stringify({ title: "Test", body: "Web Push is working" }),
      { vapidDetails, TTL: 60 },
    );
    const response = await fetch(details.endpoint, {
      method: details.method,
      headers: details.headers,
      body: Uint8Array.from(details.body),
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (response.status !== 201) throw new Error("Delivery rejected");
    console.log("Accepted");
    return;
  }
  if (command !== "stats" && command !== "serve")
    throw new Error("Unknown command");
  process.umask(0o077);
  const store = openStore(process.env.RELAY_DB ?? "relay.sqlite");
  if (command === "stats") {
    console.log(JSON.stringify(store.stats()));
    store.db.close();
    return;
  }
  const apns = configuredApns(process.env);
  const port = number("RELAY_PORT", 9460);
  const relay = createRelay({
    origin: process.env.RELAY_ORIGIN ?? "http://127.0.0.1:" + port,
    store,
    limits: {
      subscription: limit("SUBSCRIPTION", defaults.subscription),
      sender: limit("SENDER", defaults.sender),
    },
    maxBytes: number("RELAY_MAX_BYTES", 4096),
    send: apns?.send ?? (async () => "ok"),
  });
  Bun.serve({
    port,
    hostname: process.env.RELAY_HOST ?? "127.0.0.1",
    maxRequestBodySize: 8192,
    development: false,
    async fetch(req) {
      const result = await relay(req);
      console.log(req.method, result.status);
      return result;
    },
    error() {
      console.error("Relay request failed");
      return new Response(null, { status: 500 });
    },
  });
  console.log(
    apns
      ? "APNs enabled"
      : "Test sink active. Accepted pushes will be dropped.",
  );
}
main().catch(() => {
  console.error(
    "push-relay serve | stats | send-test <file>. Check settings and input.",
  );
  process.exitCode = 1;
});
