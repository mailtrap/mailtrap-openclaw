import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveInboundMedia } from "../src/media-save.js";
import { MEDIA_INPUT_FIELDS, guardToolCall } from "../src/tool-policy.js";
import { openclawDistModule } from "./helpers/openclaw-dist.js";
import { tempOpenclawHome } from "./helpers/openclaw-home.js";

const email = { sessionKey: "agent:main:mailtrap:default:direct:alex@example.test:thread:conv1" };
const telegram = { sessionKey: "agent:main:main", requester: { channel: "telegram" } };
const run = (toolName: string, params: unknown, ctx: Parameters<typeof guardToolCall>[1] = email) => guardToolCall({ toolName, params }, ctx);

const FIELDS: Record<string, string[]> = {
  pdf: ["pdf", "pdfs"],
  view_image: ["path", "paths"]
};
const tools = Object.keys(FIELDS);
const PLURAL = /s$/;
/** Media folders that other channels, other sessions and paired devices fill. */
const OTHER_FOLDERS = ["inbound", "outbound", "browser", "outgoing/originals", "tool-file-transfer"];

/** One call per tool and per way to name `file`: each field, its snake_case alias, alone or in a list. */
const everyWay = (file: string): Array<[string, Record<string, unknown>]> =>
  tools.flatMap((tool) =>
    FIELDS[tool]!.flatMap((field) => [field].map((key): [string, Record<string, unknown>] => [tool, { prompt: "x", [key]: PLURAL.test(key) ? [file] : file }]))
  );

describe("tools that open media files on email turns", () => {
  let env: ReturnType<typeof tempOpenclawHome>;
  let received: string;
  let generated: string;
  let secret: string;

  beforeAll(() => {
    env = tempOpenclawHome();
    for (const dir of ["mailtrap", "tool-image-generation", ...OTHER_FOLDERS]) mkdirSync(join(env.media, dir), { recursive: true });
    for (const dir of OTHER_FOLDERS) writeFileSync(join(env.media, dir, "scan.png"), "x");
    mkdirSync(join(env.state, "workspace"));
    mkdirSync(join(env.home, "pictures"));
    received = join(env.media, "mailtrap", "scan.png");
    generated = join(env.media, "tool-image-generation", "cat.png");
    secret = join(env.home, "pictures", "passport.png");
    for (const f of [received, generated, secret, join(env.state, "workspace", "plan.png")]) writeFileSync(f, "x");
    symlinkSync(secret, join(env.media, "mailtrap", "link.png"));
    symlinkSync(join(env.media, "outbound", "scan.png"), join(env.media, "mailtrap", "link-inside.png"));
    symlinkSync(join(env.home, "pictures"), join(env.media, "mailtrap", "linked-dir"));
  });
  afterAll(() => env.restore());

  it("checks every file field the installed OpenClaw declares for these tools", () => {
    const core = openclawDistModule("openclaw-tools");
    // Parameters described as a path or a URL.
    const fileFields = (schemaStart: string) => {
      const from = core.indexOf(schemaStart);
      expect(from, schemaStart).toBeGreaterThan(-1);
      const schema = core.slice(from, core.indexOf("});const ", from));
      return [...schema.matchAll(/\b(\w+):Type\.(?:(?!:Type\.).)*?description:`([^`]*)`/g)].filter(([, , text]) => /paths?\b|URL/i.test(text!)).map((m) => m[1]!);
    };
    const viewImage = core.slice(core.indexOf("name:`view_image`"));
    expect(viewImage.slice(0, viewImage.indexOf("execute:"))).toMatch(/parameters:\w\?NativeVisionImageToolSchema:ImageToolSchema,$/);
    expect(core).toContain("const NativeVisionImageToolSchema=Type.Omit(ImageToolSchema,[`model`])");
    expect(fileFields("const ImageToolSchema=")).toEqual(MEDIA_INPUT_FIELDS.view_image);
    expect(fileFields("const PdfToolSchema=")).toEqual(MEDIA_INPUT_FIELDS.pdf);
    expect(MEDIA_INPUT_FIELDS).toEqual(FIELDS);
    for (const tool of tools) expect(core).toContain(`name:\`${tool}\``);
  });

  it("blocks a local file outside the media directory in every field", () => {
    for (const [tool, params] of everyWay(secret)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
  });

  it("blocks remote URLs and inline data", () => {
    for (const source of ["https://example.test/a.png?d=secret", "HTTP://example.test/a.png", "data:image/png;base64,AAAA"]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
    }
  });

  it("opens received and generated media", () => {
    for (const source of [received, generated]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toBeUndefined();
    }
  });

  it("opens an attachment where the plugin saves it", async () => {
    const saved = await saveInboundMedia(Buffer.from("x"), { filename: "report.pdf", contentType: "application/pdf", maxBytes: 1000 });
    for (const [tool, params] of everyWay(saved.path)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toBeUndefined();
  });

  it("blocks the rest of the media directory, which holds other conversations' files", () => {
    const loose = join(env.media, "loose.png");
    writeFileSync(loose, "x");
    for (const source of [...OTHER_FOLDERS.map((dir) => join(env.media, dir, "scan.png")), loose, "media://inbound/scan.png", join(env.media, "mailtrap", "link-inside.png")]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
    }
  });

  it("checks the file under the names Codex gives these tools", () => {
    for (const prefix of ["openclaw", "openclaw_direct"]) {
      for (const [tool, params] of everyWay(received)) expect(run(prefix + tool, params), prefix + tool).toBeUndefined();
      for (const source of [secret, join(env.media, "inbound", "scan.png"), "https://example.test/a.png"]) {
        for (const [tool, params] of everyWay(source)) {
          expect(run(prefix + tool, params), `${prefix}${tool} ${source}`).toMatchObject({ block: true });
          expect(run(prefix + tool, params, telegram), `${prefix}${tool} ${source}`).toBeUndefined();
        }
      }
    }
  });

  it("blocks the call when only one of several files is outside", () => {
    expect(run("pdf", { pdf: received, pdfs: [generated, secret] })).toMatchObject({ block: true });
    expect(run("view_image", { path: received, paths: [generated, secret] })).toMatchObject({ block: true });
  });

  it("means the same file as OpenClaw: ~, file://, .., symlinks, relative paths and the @ and MEDIA: prefixes", () => {
    for (const source of [
      "~/pictures/passport.png",
      pathToFileURL(secret).href,
      `${env.media}/../../pictures/passport.png`,
      join(env.media, "mailtrap", "link.png"),
      join(env.media, "mailtrap", "linked-dir", "passport.png"),
      "plan.png",
      "./media/inbound/scan.png",
      `@${secret}`,
      `MEDIA:${secret}`,
      `MEDIA://${secret}`,
      "media://outbound/scan.png",
      join(env.media, "mailtrap", "missing.png"),
      env.media
    ]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
    }
    for (const source of ["~/.openclaw/media/mailtrap/scan.png", pathToFileURL(received).href, ` ${received} `, `MEDIA: ${received}`]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toBeUndefined();
    }
    // `pdf` keeps a leading @ as part of a relative name; the others drop it.
    for (const [tool, params] of everyWay(`@${received}`)) {
      if (tool === "pdf") expect(run(tool, params)).toMatchObject({ block: true });
      else expect(run(tool, params), tool).toBeUndefined();
    }
  });

  it("leaves other channels' turns alone", () => {
    for (const [tool, params] of everyWay(secret)) expect(run(tool, params, telegram)).toBeUndefined();
  });
});
