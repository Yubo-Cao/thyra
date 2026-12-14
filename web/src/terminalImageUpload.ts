import { AGENT_PROMPT_IMAGE_MAX_BYTES } from "../../shared/agentSession";
import type { ConnectionClient } from "./api";
import { connectionHttpPath } from "./connectionHttp";
import { t } from "./i18n";

/**
 * Uploads an image through the connection's HTTP endpoint and returns the
 * server-side path. Callers decide when (or whether) that path reaches a
 * terminal; uploading here never writes to a PTY by itself.
 */
export async function uploadTerminalImage(
  client: ConnectionClient,
  file: File,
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
  if (!client.isCurrent())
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
  if (file.size > AGENT_PROMPT_IMAGE_MAX_BYTES)
    throw new Error(t("Image upload failed ({status})", { status: 413 }));
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += 8192)
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  const image_base64 = btoa(binary);
  const result = (await client.call("pane.attach_image", {
    pane_id: paneId,
    image_base64,
  })) as { path: string };
  if (
    !client.isCurrent() ||
    !result.path.startsWith("/") ||
    /[\r\n\0]/.test(result.path)
  )
    throw new Error(t("image upload response did not include a path"));
  return /^[\w./-]+$/.test(result.path)
    ? result.path
    : "'" + result.path.replace(/'/g, "'\\''") + "'";
}
