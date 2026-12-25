import type { ConnectionClient } from "./api";
import { connectionHttpPath } from "./connectionHttp";
import { t } from "./i18n";

/**
 * Uploads an image through the connection's HTTP endpoint and returns the
 * server-side path. Callers decide when (or whether) that path reaches a
 * terminal; uploading here never writes to a PTY by itself.
 */
export interface UploadTerminalImageOptions {
  /**
   * Keep a successful HTTP response even if the user switched away from this
   * connection while the POST was in flight (for persistent cross-connection
   * drafts bound to `client.connectionId`).
   */
  allowBackgroundCompletion?: boolean;
}

export async function uploadTerminalImage(
  client: ConnectionClient,
  file: File,
  options?: UploadTerminalImageOptions,
): Promise<string> {
  if (!client.isCurrent())
    throw new Error(t("connection changed during upload"));
  const ext = (file.type.split("/")[1] || "png").toLowerCase();
  const uploadUrl = new URL(
    connectionHttpPath(
      client.connectionId,
      "/upload-image",
      client.serverRuntimeGeneration,
    ),
    window.location.origin,
  );
  if (uploadUrl.origin !== window.location.origin) {
    throw new Error(t("invalid upload origin"));
  }
  const res = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "x-image-ext": ext,
      "content-type": file.type || "image/png",
    },
    body: file,
  });
  if (!res.ok) {
    const body = (await res.text()).trim();
    if (!client.isCurrent()) {
      throw new Error(t("connection changed during upload"));
    }
    let detail = body;
    if (body) {
      try {
        const payload: unknown = JSON.parse(body);
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const error = (payload as { error?: unknown }).error;
          if (typeof error === "string" && error) detail = error;
        }
      } catch {
        // Auth proxies and generic HTTP servers commonly return plain text or
        // HTML errors. The response is already a failure, so preserve its body.
      }
    }
    throw new Error(
      detail ||
        res.statusText ||
        t("Image upload failed ({status})", { status: res.status }),
    );
  }

  const data: unknown = await res.json();
  if (!options?.allowBackgroundCompletion && !client.isCurrent())
    throw new Error(t("connection changed during upload"));
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(t("image upload response was not an object"));
  }
  const payload = data as { path?: unknown };
  if (typeof payload.path !== "string" || payload.path.length === 0) {
    throw new Error(t("image upload response did not include a path"));
  }
  return payload.path;
}

export async function uploadPaneImage(
  client: ConnectionClient,
  paneId: string,
  file: File,
) {
  if (!client.isCurrent())
    throw new Error(t("connection changed during upload"));
  // Keep large base64 messages off the ordered keystroke/ack channel.
  // Use the same generation-scoped raw HTTP path as the composer.
  if (file.size > 16 * 1024)
    return quotedPanePath(await uploadTerminalImage(client, file));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += 8192)
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  const image_base64 = btoa(binary);
  const result = (await client.call("pane.attach_image", {
    pane_id: paneId,
    image_base64,
  })) as { path: string };
  if (!client.isCurrent())
    throw new Error(t("connection changed during upload"));
  return quotedPanePath(result.path);
}

function quotedPanePath(path: string) {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    /[\r\n\0]/.test(path)
  )
    throw new Error(t("image upload response did not include a path"));
  return /^[\w./-]+$/.test(path)
    ? path
    : "'" + path.replace(/'/g, "'\\''") + "'";
}
