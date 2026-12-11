import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    for (const dir of ["inbound", "tool-image-generation"]) mkdirSync(join(env.media, dir));
    mkdirSync(join(env.state, "workspace"));
    mkdirSync(join(env.home, "pictures"));
    received = join(env.media, "inbound", "scan.png");
    generated = join(env.media, "tool-image-generation", "cat.png");
    secret = join(env.home, "pictures", "passport.png");
    for (const f of [received, generated, secret, join(env.state, "workspace", "plan.png")]) writeFileSync(f, "x");
    symlinkSync(secret, join(env.media, "inbound", "link.png"));
    symlinkSync(join(env.home, "pictures"), join(env.media, "linked-dir"));
  });
  afterAll(() => env.restore());

  it("checks every file field the installed OpenClaw declares for these tools", () => {
    const core = openclawDistModule("openclaw-tools");
    // Parameters described as a path or a URL.
    const fileFields = (schemaStart: string) => {
      const from = core.indexOf(schemaStart);
      expect(from, schemaStart).toBeGreaterThan(-1);
      const schema = core.slice(from, core.indexOf("\n}", from));
      return [...schema.matchAll(/^\s*(\w+): Type\..*description: ["`](.*)$/gm)].filter(([, , text]) => /paths?\b|URL/i.test(text!)).map((m) => m[1]!);
    };
    const viewImage = core.slice(core.indexOf('name: "view_image"'));
    const viewFields = [...viewImage.slice(0, viewImage.indexOf("execute:")).matchAll(/^\s*(\w+): Type\..*description: "[^"]*(?:path|URL)/gm)].map((m) => m[1]!);
    expect(viewFields).toEqual(MEDIA_INPUT_FIELDS.view_image);
    expect(fileFields("const PdfToolSchema =")).toEqual(MEDIA_INPUT_FIELDS.pdf);
    expect(MEDIA_INPUT_FIELDS).toEqual(FIELDS);
    for (const tool of tools) expect(core).toContain(`name: "${tool}"`);
  });

  it("blocks a local file outside the media directory in every field", () => {
    for (const [tool, params] of everyWay(secret)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
  });

  it("blocks remote URLs and inline data", () => {
    for (const source of ["https://example.test/a.png?d=secret", "HTTP://example.test/a.png", "data:image/png;base64,AAAA"]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
    }
  });

  it("opens received and generated media, by path or media:// reference", () => {
    for (const source of [received, generated, "media://inbound/scan.png"]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toBeUndefined();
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
      join(env.media, "inbound", "link.png"),
      join(env.media, "linked-dir", "passport.png"),
      "plan.png",
      "./media/inbound/scan.png",
      `@${secret}`,
      `MEDIA:${secret}`,
      `MEDIA://${secret}`,
      "media://outbound/scan.png",
      join(env.media, "inbound", "missing.png"),
      env.media
    ]) {
      for (const [tool, params] of everyWay(source)) expect(run(tool, params), `${tool} ${JSON.stringify(params)}`).toMatchObject({ block: true });
    }
    for (const source of ["~/.openclaw/media/inbound/scan.png", pathToFileURL(received).href, ` ${received} `, `MEDIA: ${received}`]) {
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
