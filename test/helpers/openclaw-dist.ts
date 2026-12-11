import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "openclaw", "dist");

/** Source of the built module `name` of the installed OpenClaw, found without its hash, to pin facts the SDK does not export. */
export function openclawDistModule(name: string): string {
  const files = readdirSync(dist).filter((f) => f.startsWith(`${name}-`) && /^[\w-]{8}\.mjs$/.test(f.slice(name.length + 1)));
  if (!files.length) throw new Error(`openclaw/dist has no ${name}-*.mjs`);
  return files.map((f) => readFileSync(join(dist, f), "utf8")).join("\n");
}
