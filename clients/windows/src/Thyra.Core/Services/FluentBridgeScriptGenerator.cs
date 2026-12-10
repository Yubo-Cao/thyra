using System.Text.Json;
using System.Text.RegularExpressions;
using Thyra.Core.Models;

namespace Thyra.Core.Services;

public static partial class FluentBridgeScriptGenerator
{
    private const string StyleId = "thyra-winui3-fluent";

    [GeneratedRegex(@"\A#[0-9a-fA-F]{6}\z", RegexOptions.CultureInvariant)]
    private static partial Regex AccentColor();

    public static string BuildFluentCss(WinUiThemeTokens tokens)
    {
        if (!tokens.EnableFluentWebTheme)
            return string.Empty;

        var border = tokens.IsDark ? "rgb(255 255 255 / 12%)" : "rgb(0 0 0 / 14%)";
        var hover = tokens.IsDark ? "rgb(255 255 255 / 6%)" : "rgb(0 0 0 / 5%)";
        var scrollbar = tokens.IsDark ? "rgb(255 255 255 / 32%)" : "rgb(0 0 0 / 36%)";
        var css = $$"""
            :root[data-thyra-host="winui3"] {
              --font-sans: "Segoe UI Variable Text", "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif;
              --winui-control-stroke: {{border}};
              --winui-control-hover: {{hover}};
              --winui-scrollbar-thumb: {{scrollbar}};
            }

            :root[data-thyra-host="winui3"] :is(.topbar, .sidebar, .ui-dialog, .ui-popover, .configuration-dialog) {
              font-family: var(--font-sans);
            }

            :root[data-thyra-host="winui3"] :is(.topbar .button, .sidebar .button, .ui-dialog .button, .ui-field .input, .ui-field .textarea, .ui-select-trigger) {
              border-radius: 4px;
              outline: 1px solid var(--winui-control-stroke);
              outline-offset: -1px;
            }
            @media (prefers-reduced-motion: no-preference) {
              :root[data-thyra-host="winui3"] :is(.topbar .button, .sidebar .button, .ui-dialog .button, .ui-field .input, .ui-field .textarea, .ui-select-trigger) {
                transition: background-color 120ms ease, outline-color 120ms ease;
              }
            }
            :root[data-thyra-host="winui3"] :is(.topbar .button, .sidebar .button, .ui-dialog .button, .ui-select-trigger):not(:disabled):hover {
              background-color: var(--winui-control-hover);
            }
            :root[data-thyra-host="winui3"] :is(.ui-dialog, .ui-popover, .ui-card) {
              border-radius: 8px;
              outline: 1px solid var(--winui-control-stroke);
              outline-offset: -1px;
            }

            :root[data-thyra-host="winui3"] :is(.sidebar, .ui-dialog, .ui-popover)::-webkit-scrollbar {
              width: 6px;
              height: 6px;
            }
            :root[data-thyra-host="winui3"] :is(.sidebar, .ui-dialog, .ui-popover)::-webkit-scrollbar-thumb {
              background: var(--winui-scrollbar-thumb);
              border-radius: 4px;
            }
            """;

        if (!tokens.SyncWindowsAccentColor)
            return css;

        var accent = SanitizeAccent(tokens.AccentHex, tokens.IsDark ? "#60CDFF" : "#005FB8");
        var light = SanitizeAccent(tokens.AccentLightHex, accent);
        var dark = SanitizeAccent(tokens.AccentDarkHex, accent);
        var variant = tokens.IsDark ? light : dark;
        return css + "\n" + $$"""
            :root[data-thyra-host="winui3"] {
              --accent: {{accent}};
              --accent-2: {{variant}};
              --focus: {{variant}};
              --accent-soft: color-mix(in srgb, var(--accent) 14%, transparent);
              --accent-soft-hover: color-mix(in srgb, var(--accent) 22%, transparent);
              --accent-active: color-mix(in srgb, var(--accent) 34%, transparent);
            }
            :root[data-thyra-host="winui3"] :is(.topbar .button, .sidebar .button, .ui-dialog .button, .ui-field .input, .ui-field .textarea, .ui-select-trigger):focus-visible {
              outline: 2px solid var(--focus);
              outline-offset: 1px;
            }
            """;
    }

    private static string SanitizeAccent(string? value, string fallback) =>
        value is not null && AccentColor().IsMatch(value) ? value : fallback;

    public static string BuildDocumentStartScript(string appVersion, WinUiThemeTokens tokens) => $$"""
        (() => {
          if (window.top !== window || !/^https?:$/.test(window.location.protocol)) return;

          const version = {{JsonSerializer.Serialize(appVersion)}};
          const capabilities = Object.freeze([
            "clipboard.read", "clipboard.write", "lifecycle.resume", "keyboard.fullCapture"
          ]);
          Object.defineProperty(window, "prothyra", {
            value: Object.freeze({ version, capabilities })
          });
          Object.defineProperty(window, "thyraDesktop", {
            value: Object.freeze({ platform: "windows", designSystem: "winui3", version, capabilities })
          });

          const styleId = "{{StyleId}}";
          let theme;
          function renderTheme() {
            const root = document.documentElement;
            if (!root || !theme) return;
            root.dataset.thyraHost = "winui3";
            root.dataset.thyraTheme = theme.isDark ? "dark" : "light";

            let style = document.getElementById(styleId);
            if (!theme.enableFluentWebTheme) {
              style?.remove();
              return;
            }
            if (!style) {
              style = document.createElement("style");
              style.id = styleId;
              (document.head || root).append(style);
            }
            style.textContent = theme.css;
          }
          window.__thyraWinUiApplyTheme = (tokens) => {
            theme = tokens;
            renderTheme();
          };
          window.__thyraWinUiApplyTheme({{BridgeMessageParser.SerializeTheme(tokens)}});
          document.addEventListener("DOMContentLoaded", renderTheme, { once: true });

          const transport = window.chrome?.webview;
          if (!transport?.postMessage || !transport.addEventListener) return;
          const send = (message) => transport.postMessage(message);
          const pending = new Map();
          const requestPrefix = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
          let nextRequest = 0;

          function request(type, fields = {}) {
            return new Promise((resolve, reject) => {
              const requestId = requestPrefix + "-" + (++nextRequest);
              const timer = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error("The native clipboard request timed out."));
              }, 5000);
              pending.set(requestId, { resolve, reject, timer });
              try {
                send({ type, requestId, ...fields });
              } catch (error) {
                clearTimeout(timer);
                pending.delete(requestId);
                reject(error);
              }
            });
          }

          window.__thyraWinUiResolve = (response) => {
            if (typeof response === "string") {
              try { response = JSON.parse(response); } catch { return; }
            }
            const entry = pending.get(response?.requestId);
            if (!entry || typeof response.ok !== "boolean") return;
            pending.delete(response.requestId);
            clearTimeout(entry.timer);
            if (response.ok) entry.resolve(response);
            else entry.reject(new Error(response.error || "The native clipboard request failed."));
          };
          transport.addEventListener("message", (event) => window.__thyraWinUiResolve(event.data));

          function makeClipboardItem(blobs) {
            if (typeof window.ClipboardItem === "function") return new window.ClipboardItem(blobs);
            return {
              types: Object.keys(blobs),
              getType: async (type) => {
                if (!Object.hasOwn(blobs, type)) throw new DOMException("Clipboard type unavailable.", "NotFoundError");
                return blobs[type];
              }
            };
          }

          const readText = async () => (await request("clipboard.readText")).text ?? "";
          const writeText = async (text) => { await request("clipboard.writeText", { text: String(text) }); };
          const clipboard = {
            readText,
            writeText,
            async read() {
              const image = await request("clipboard.readImage");
              if (image.imageBase64) {
                const bytes = Uint8Array.from(atob(image.imageBase64), (character) => character.charCodeAt(0));
                return [makeClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })];
              }
              const text = await readText();
              return text ? [makeClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }) })] : [];
            },
            async write(items) {
              for (const item of items) {
                if (item.types.includes("image/png")) {
                  const blob = await item.getType("image/png");
                  const dataUrl = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = () => reject(reader.error);
                    reader.onabort = () => reject(new DOMException("Clipboard image read canceled.", "AbortError"));
                    reader.readAsDataURL(blob);
                  });
                  await request("clipboard.writeImage", { imageBase64: dataUrl.split(",")[1] });
                  return;
                }
                if (item.types.includes("text/plain")) {
                  await writeText(await (await item.getType("text/plain")).text());
                  return;
                }
              }
              throw new DOMException("The native clipboard supports plain text and PNG.", "NotSupportedError");
            }
          };

          const originalClipboard = navigator.clipboard;
          try {
            if (originalClipboard) Object.defineProperties(originalClipboard, {
              readText: { value: clipboard.readText, configurable: true },
              writeText: { value: clipboard.writeText, configurable: true },
              read: { value: clipboard.read, configurable: true },
              write: { value: clipboard.write, configurable: true }
            });
            else Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
          } catch {
            // Keep the browser clipboard if its properties cannot be overridden.
          }

          function notify(title, options = {}) {
            const { body, tag, data } = options ?? {};
            send({
              type: "notification.show", title: String(title),
              body: body === undefined ? undefined : String(body),
              tag: tag === undefined ? undefined : String(tag),
              payload: data
            });
          }
          class NativeNotification extends EventTarget {
            static get permission() { return "granted"; }
            static get maxActions() { return 0; }
            static requestPermission(callback) {
              return Promise.resolve("granted").then((permission) => {
                callback?.(permission);
                return permission;
              });
            }
            constructor(title, options = {}) {
              super();
              this.title = String(title);
              this.body = String(options?.body ?? "");
              this.tag = String(options?.tag ?? "");
              this.data = options?.data ?? null;
              notify(title, options);
            }
            close() {}
          }
          window.Notification = NativeNotification;

          // Thyra prefers its service worker for task notifications on secure origins.
          const registration = window.ServiceWorkerRegistration?.prototype;
          if (typeof registration?.showNotification === "function") {
            const showNotification = registration.showNotification;
            registration.showNotification = async function (title, options) {
              const script = this.active?.scriptURL;
              if (!script || new URL(script).pathname !== "/task-notifications-sw.js")
                return showNotification.call(this, title, options);
              notify(title, options);
            };
          }

          let previousTitle;
          const reportTitle = () => {
            if (document.title === previousTitle) return;
            previousTitle = document.title;
            send({ type: "tab.status", title: previousTitle });
          };
          document.addEventListener("DOMContentLoaded", () => {
            if (document.head) {
              new MutationObserver(reportTitle).observe(document.head, {
                childList: true, characterData: true, subtree: true
              });
            }
            reportTitle();
          }, { once: true });
          send({ type: "host.ready" });
        })();
        """;
}
