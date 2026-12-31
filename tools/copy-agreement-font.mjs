import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const destination = path.join(root, "dist", "assets", "fonts");
await mkdir(destination, { recursive: true });
await copyFile(
  path.join(root, "assets", "fonts", "NotoSansLatinPeso.ttf"),
  path.join(destination, "NotoSansLatinPeso.ttf"),
);
