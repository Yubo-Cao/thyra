import type {
  TerminalGraphics,
  TerminalImageAsset,
} from "./protocol/generated";
export type {
  TerminalGraphics,
  TerminalImageAsset,
  TerminalImagePlacement,
} from "./protocol/generated";
/** Rehydrate on receipt, before presentation can coalesce intermediate frames. */
export class TerminalGraphicsStore {
  private assets = new Map<string, TerminalImageAsset>();
  update(scene?: TerminalGraphics): TerminalGraphics | undefined {
    if (!scene) {
      // Nearly every frame of a pane without images takes this path.
      if (this.assets.size > 0) this.assets.clear();
      return;
    }
    const live = new Set(scene.placements.map((p) => p.asset));
    for (const id of this.assets.keys())
      if (!live.has(id)) this.assets.delete(id);
    for (const asset of scene.assets)
      if (live.has(asset.id)) this.assets.set(asset.id, asset);
    return { placements: scene.placements, assets: [...this.assets.values()] };
  }
}
