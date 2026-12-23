import { useSyncExternalStore } from "react";
import {
  composerImageUrl,
  readComposerImages,
  subscribeComposerImages,
  type ComposerImage,
} from "../terminalComposer";
import "./ComposerImages.css";

export function useComposerImages(draftKey: string) {
  return useSyncExternalStore(
    (notify) => subscribeComposerImages(draftKey, notify),
    () => readComposerImages(draftKey),
  );
}

export function ComposerImages({
  images,
  imageUrl,
}: {
  images: readonly ComposerImage[];
  imageUrl?: (source: string) => string | null;
}) {
  if (!images.length) return null;
  return (
    <div className="composer-images">
      {images.map((image) => (
        <img
          key={image.id}
          src={
            image.file
              ? composerImageUrl({ file: image.file })
              : (image.path && imageUrl?.(image.path)) || undefined
          }
          alt={image.file?.name ?? image.path ?? ""}
          title={image.path ?? image.file?.name}
          data-uploading={!image.path || undefined}
        />
      ))}
    </div>
  );
}
