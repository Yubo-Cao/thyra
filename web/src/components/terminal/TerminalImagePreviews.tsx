import { isInstanceAdmin } from "../../principal";
import { useEffect, useState } from "react";
import type { TerminalEngine } from "../../terminalEngine";
import type { ConnectionClient } from "../../api";
import type { FilePreview } from "../../types";
import { terminalImagePaths } from "../../terminalFileLinks";

export function TerminalImagePreviews({
  term,
  pastedImages,
  client,
  workspaceId,
  paneId,
  onOpen,
}: {
  term: TerminalEngine;
  pastedImages: ReadonlyMap<
    string,
    { paneId: string | undefined; src: string }
  >;
  client: ConnectionClient;
  workspaceId: string;
  paneId?: string;
  onOpen: (path: string) => void;
}) {
  const [images, setImages] = useState<{ path: string; src: string }[]>([]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let epoch = 0;
    let previous = "";
    const cache = new Map<string, { path: string; src: string }>();
    const scan = async () => {
      timer = undefined;
      const rows: string[] = [];
      const buffer = term.buffer.active;
      for (let y = 0; y < term.rows; y++) {
        const line = buffer.getLine(buffer.viewportY + y);
        const text = line?.translateToString(true) ?? "";
        if (line?.isWrapped && rows.length) rows[rows.length - 1] += text;
        else rows.push(text);
      }
      const local = new Map<string, string>();
      for (const [path, image] of pastedImages)
        if (image.paneId === paneId) local.set(path, image.src);
      const paths = terminalImagePaths(rows, local);
      const key = JSON.stringify(paths);
      if (key === previous) return;
      previous = key;
      const current = ++epoch;
      setImages((shown) => shown.filter((image) => paths.includes(image.path)));
      const next: { path: string; src: string }[] = [];
      for (const path of paths) {
        if (disposed || current !== epoch || !client.isCurrent()) return;
        // Reuse the local file instead of asking the bridge to download
        // an image it just received, or trying to read outside a workspace.
        const src = local.get(path);
        if (src) {
          next.push({ path, src });
          continue;
        }
        let image = cache.get(path);
        if (!image) {
          try {
            const preview = (await client.call("file.read", {
              workspace_id: workspaceId,
              path,
              pane_id: paneId,
              scope:
                isInstanceAdmin() && /^(?:~?\/)/.test(path)
                  ? "filesystem"
                  : undefined,
            })) as FilePreview;
            if (preview.image_data_url) {
              image = {
                path: preview.absolute_path ?? path,
                src: preview.image_data_url,
              };
              if (cache.size >= 12) cache.delete(cache.keys().next().value!);
              cache.set(path, image);
            }
          } catch {
            /* A printed path can name an image that does not exist yet. */
          }
        }
        if (image) next.push(image);
      }
      if (!disposed && current === epoch && client.isCurrent()) setImages(next);
    };
    const schedule = () => {
      timer ??= setTimeout(() => void scan(), 300);
    };
    schedule();
    const parsed = term.onWriteParsed(schedule);
    const scroll = term.onScroll(schedule);
    return () => {
      disposed = true;
      clearTimeout(timer);
      parsed.dispose();
      scroll.dispose();
    };
  }, [term, client, workspaceId, paneId, pastedImages]);
  if (!images.length) return null;
  return (
    <div className="terminal-image-previews">
      {images.map((image) => (
        <button
          key={image.path}
          type="button"
          title={image.path}
          onClick={() => onOpen(image.path)}
        >
          <img src={image.src} alt={image.path.split("/").pop()} />
        </button>
      ))}
    </div>
  );
}
