import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", "openclaw", "dist");

/** Source of the built module `name` of the installed OpenClaw, found without its hash, to pin facts the SDK does not export. */
export function openclawDistModule(name: string): string {
  const files = readdirSync(dist).filter((f) => f.startsWith(`${name}-`) && /^[\w-]{8}\.mjs$/.test(f.slice(name.length + 1)));
  if (!files.length) throw new Error(`openclaw/dist has no ${name}-*.mjs`);
  return files.map((f) => readFileSync(join(dist, f), "utf8")).join("\n");
}

/** A function of the installed OpenClaw that the SDK does not export, loaded from its built module by name. */
export async function openclawDistFunction<T extends (...args: never[]) => unknown>(name: string, fn: string): Promise<T> {
  const files = readdirSync(dist).filter((f) => f.startsWith(`${name}-`) && /^[\w-]{8}\.mjs$/.test(f.slice(name.length + 1)));
  for (const file of files) {
    const source = readFileSync(join(dist, file), "utf8");
    const alias = new RegExp(`\\b${fn} as (\\w+)\\b`).exec(source)?.[1];
    if (source.includes(`function ${fn}(`) && alias) return (await import(pathToFileURL(join(dist, file)).href))[alias] as T;
  }
  throw new Error(`openclaw/dist has no ${name}-*.mjs exporting ${fn}`);
}
