import { createHash } from "node:crypto";
import type { AccountStore } from "../accounts/store";
import { imageMimeForPath } from "../../../shared/filePreview";
import { isUploadedImagePath } from "./image-upload";
import type { FileAccess } from "../authz/authorize";
import {
  connectionRoutingErrorResponse,
  type ParsedConnectionHttpRoute,
  publishConnectionHttpResponse,
  resolveConnectionHttpRoute,
} from "../connections/http-routing";
import type { ConnectionManager } from "../connections/manager";
import {
  ConnectionRoutingError,
  type LegacyRoutingLogger,
} from "../connections/protocol";
import type { LegacyConnectionRuntime } from "../connections/runtime";

/** The connection-scoped HTTP endpoints: Herdr info, uploads and files. */
export function createConnectionHttpHandler(deps: {
  connectionManager: ConnectionManager<LegacyConnectionRuntime>;
  legacyRoutingLogger: LegacyRoutingLogger;
  drafts: AccountStore["drafts"];
}) {
  const { connectionManager, legacyRoutingLogger } = deps;
  return async function handleConnectionHttpRequest(
    route: ParsedConnectionHttpRoute,
    url: URL,
    req: Request,
    previewDirectory?: string,
    input?: FileAccess,
    owner?: string,
  ): Promise<Response> {
    if (route.kind === "error") {
      return connectionRoutingErrorResponse(route.error);
    }

    let resolved: ReturnType<
      typeof resolveConnectionHttpRoute<LegacyConnectionRuntime>
    >;
    const generationText = route.rawFile
      ? route.rawFile.generation === "-"
        ? null
        : route.rawFile.generation
      : url.searchParams.get("connection_generation");
    const requestedGeneration =
      generationText === null
        ? undefined
        : /^(0|[1-9]\d*)$/.test(generationText)
          ? Number(generationText)
          : generationText;
    try {
      resolved = resolveConnectionHttpRoute({
        route,
        requestedGeneration,
        registry: connectionManager,
        legacyLogger: legacyRoutingLogger,
      });
    } catch (error) {
      if (error instanceof ConnectionRoutingError) {
        return connectionRoutingErrorResponse(error);
      }
      return Response.json(
        { error: "connection routing failed" },
        { status: 500 },
      );
    }

    const { runtime: connection, endpoint } = resolved;
    try {
      let response: Response;
      if (endpoint === "herdr-info") {
        response = await connection.handleHerdrInfo();
      } else if (endpoint === "upload-image") {
        response = await connection.handleImageUpload(req, (path, bytes) => {
          if (owner)
            deps.drafts.uploaded(owner, resolved.connectionId, path, bytes);
        });
      } else if (route.rawFile) {
        response = await connection.files.rawWorkspaceFile(
          route.rawFile,
          req,
          previewDirectory,
          input,
        );
      } else if (
        endpoint === "file-download" &&
        url.searchParams.get("scope") === "prompt-image"
      ) {
        response = await previewDraftImage(
          connection,
          resolved.connectionId,
          url.searchParams,
          deps.drafts,
          input,
          owner,
        );
      } else if (endpoint === "file-download") {
        try {
          response = await connection.files.downloadWorkspaceFile(
            {
              workspace_id: url.searchParams.get("workspace_id"),
              path: url.searchParams.get("path"),
              scope: url.searchParams.get("scope"),
              inline: url.searchParams.get("inline") === "1",
              pane_id: url.searchParams.get("pane_id"),
            },
            input,
          );
        } catch (error) {
          response = new Response((error as Error).message, { status: 400 });
        }
      } else if (endpoint === "file-thumbnail") {
        try {
          response = await connection.files.thumbnailWorkspaceFile(
            Object.fromEntries(url.searchParams),
            input,
          );
        } catch (error) {
          response = new Response((error as Error).message, { status: 400 });
        }
      } else if (endpoint === "file-upload") {
        try {
          const result = await connection.files.uploadWorkspaceFile(
            {
              workspace_id: url.searchParams.get("workspace_id"),
              directory: url.searchParams.get("directory"),
              filename: url.searchParams.get("filename"),
              scope: url.searchParams.get("scope"),
            },
            req,
            input,
          );
          response = Response.json(result);
        } catch (error) {
          response = Response.json(
            { error: (error as Error).message },
            {
              status: (error as Error).message.startsWith("file too large")
                ? 413
                : 400,
            },
          );
        }
      } else {
        try {
          const result = await connection.files.deleteWorkspaceFile(
            {
              workspace_id: url.searchParams.get("workspace_id"),
              path: url.searchParams.get("path"),
              scope: url.searchParams.get("scope"),
            },
            input,
          );
          response = Response.json(result);
        } catch (error) {
          response = Response.json(
            { error: (error as Error).message },
            { status: 400 },
          );
        }
      }
      return publishConnectionHttpResponse(resolved, response);
    } catch (error) {
      return publishConnectionHttpResponse(
        resolved,
        Response.json({ error: (error as Error).message }, { status: 500 }),
      );
    }
  };
}

// Temporary uploads are outside the checkout. For a non-admin, only serve
// the original uploader's bytes, even if the host file has been replaced.
export async function previewDraftImage(
  connection: Pick<LegacyConnectionRuntime, "files" | "herdr">,
  connectionId: string,
  query: URLSearchParams,
  drafts: AccountStore["drafts"],
  input?: FileAccess,
  owner?: string,
): Promise<Response> {
  const path = query.get("path");
  const pane_id = query.get("pane_id");
  const workspace_id = query.get("workspace_id");
  const unavailable = () => new Response("Image unavailable", { status: 404 });
  if (
    !owner ||
    !input?.write ||
    !pane_id ||
    !workspace_id ||
    !isUploadedImagePath(path)
  )
    return unavailable();
  const mime = imageMimeForPath(path);
  if (!mime) return unavailable();
  const digest = drafts.uploadDigest(owner, connectionId, path);
  if (!digest && !input.admin) return unavailable();
  try {
    const { pane } = await connection.herdr.call("pane.get", { pane_id });
    if (
      pane.pane_id !== pane_id ||
      pane.workspace_id !== workspace_id ||
      !input.canUsePane(pane_id)
    )
      return unavailable();
    const preview = await connection.files.downloadWorkspaceFile(
      { workspace_id, path, scope: "filesystem", inline: true },
      input,
    );
    if (!preview.ok) return unavailable();
    if (input.admin) return preview;
    const bytes = await preview.arrayBuffer();
    if (
      createHash("sha256").update(new Uint8Array(bytes)).digest("hex") !==
      digest
    )
      return unavailable();
    return new Response(bytes, {
      headers: {
        "content-type": mime,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
      },
    });
  } catch {
    return unavailable();
  }
}
