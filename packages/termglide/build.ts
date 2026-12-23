import { copyFileSync, rmSync } from "node:fs";
import manifest from "./package.json";

process.chdir(import.meta.dir);
rmSync("dist", { recursive: true, force: true });
await Bun.$`tsc -p tsconfig.json`;
for (const file of ["README.md", "LICENSE"]) copyFileSync(file, "dist/" + file);
const { name, description, version, license, type } = manifest;
const entries = Object.entries(manifest.exports).map(([path, source]) => {
  const base = source.replace("./src/", "./").slice(0, -3);
  return [path, { types: base + ".d.ts", default: base + ".js" }];
});
await Bun.write(
  "dist/package.json",
  JSON.stringify(
    {
      name,
      description,
      version,
      license,
      type,
      exports: Object.fromEntries(entries),
    },
    null,
    2,
  ) + "\n",
);
