import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runAccount } from "../src/account-runner.js";
import { createAgentTurnRunner } from "../src/agent-turn.js";
import { GENERATED_MEDIA_FOLDERS } from "../src/attachments.js";
import { mailtrapChannelPlugin } from "../src/channel.js";
import { ATTACHMENT_MEDIA_FIELDS, MESSAGE_MEDIA_FIELDS, guardToolCall } from "../src/tool-policy.js";
import { makeHarness } from "./helpers/harness.js";
import { makeMessage } from "./helpers/memory.js";
import { openclawDistModule } from "./helpers/openclaw-dist.js";
import { tempOpenclawHome } from "./helpers/openclaw-home.js";
import { makeTurnHost } from "./helpers/turn-host.js";

vi.mock("../src/account-runner.js", async (original) => ({ ...(await original<typeof import("../src/account-runner.js")>()), runAccount: vi.fn(async () => {}) }));
vi.mock("../src/openclaw-host.js", async (original) => ({ ...(await original<typeof import("../src/openclaw-host.js")>()), getHostApi: () => ({}), createOpenStore: () => () => ({}) }));

const email = { sessionKey: "agent:main:mailtrap:default:direct:alex@example.test:thread:conv1" };
const telegram = { sessionKey: "agent:main:main", requester: { channel: "telegram" } };
const send = (params: Record<string, unknown>, ctx: Parameters<typeof guardToolCall>[1] = email) =>
  guardToolCall({ toolName: "message", params: { action: "send", message: "here it is", ...params } }, ctx);
const snake = (field: string) => field.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();

/** The string list assigned to a constant in OpenClaw's source. */
function coreList(source: string, name: string): string[] {
  const body = new RegExp(`const ${name}=\\[([^\\]]*)\\]`).exec(source)?.[1];
  if (!body) throw new Error(`${name} not found in OpenClaw`);
  return [...body.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
}

let env: ReturnType<typeof tempOpenclawHome>;
let generatedFile: string;
let outsideFile: string;
let workspaceFile: string;
/** Files in the media directory that no generation tool made: what core copied there, what the sender attached, what came from a device. */
let otherMedia: string[];

beforeAll(() => {
  env = tempOpenclawHome();
  const { home, state, media } = env;
  for (const dir of [...GENERATED_MEDIA_FOLDERS, "outbound", "inbound", "tool-file-transfer", "tool-output-images"]) mkdirSync(join(media, dir));
  mkdirSync(join(state, "workspace"));
  mkdirSync(join(home, "projects"));
  generatedFile = join(media, "tool-image-generation", "chart.png");
  outsideFile = join(home, "projects", "notes.json");
  workspaceFile = join(state, "workspace", "USER.md");
  otherMedia = ["outbound", "inbound", "tool-file-transfer", "."].map((dir) => join(media, dir, "copy.json"));
  for (const f of [generatedFile, outsideFile, workspaceFile, join(state, "openclaw.json"), ...otherMedia]) writeFileSync(f, "x");
  symlinkSync(outsideFile, join(media, "tool-image-generation", "link.json"));
  symlinkSync(otherMedia[0]!, join(media, "tool-image-generation", "link-inside.json"));
  symlinkSync(join(home, "projects"), join(media, "tool-image-generation", "linked-dir"));
});
afterAll(() => env.restore());

it("knows the folders the installed OpenClaw's generation tools save to", () => {
  const core = `${openclawDistModule("openclaw-tools")}\n${openclawDistModule("tts")}`;
  const saved = [...core.matchAll(/const (?:GENERATED_\w+|TTS)_MEDIA_SUBDIR=`([^`]+)`/g)].map((m) => m[1]!);
  expect([...GENERATED_MEDIA_FOLDERS].sort()).toEqual([...new Set(saved)].sort());
  expect(openclawDistModule("descriptors")).toContain("FILE_TRANSFER_SUBDIR=`tool-file-transfer`");
});

describe("files attached with the message tool on email turns", () => {
  // On email turns `message` is now refused outright (the reply is the final text), so these calls are
  // blocked before the attachment check runs; the loader tests below are what guard attachments.
  it("checks every media field the installed OpenClaw reads", () => {
    const core = openclawDistModule("message-action-params");
    expect([...MESSAGE_MEDIA_FIELDS].sort()).toEqual([...coreList(core, "BASE_ACTION_MEDIA_SOURCE_PARAM_KEYS"), "mediaUrls"].sort());
    expect(core).toContain("readStringArrayParam(e,`mediaUrls`)");
    expect([...ATTACHMENT_MEDIA_FIELDS].sort()).toEqual(coreList(core, "STRUCTURED_ATTACHMENT_MEDIA_SOURCE_PARAM_KEYS").sort());
  });

  /** One call per way to name `file`: every field, its snake_case alias, and inside `attachments[]`. */
  const everyWay = (file: string): Array<Record<string, unknown>> => [
    ...["media", "mediaUrl", "path", "filePath", "fileUrl", "image"].flatMap((f) => [{ [f]: file }, { [snake(f)]: file }]),
    { mediaUrls: [file] },
    { mediaUrls: file },
    { media_urls: [file] },
    ...["media", "mediaUrl", "path", "filePath", "fileUrl", "url"].flatMap((f) => [{ attachments: [{ [f]: file }] }, { attachments: [{ [snake(f)]: file }] }])
  ];

  it("blocks a file that no generation tool made in every field", () => {
    for (const file of [outsideFile, ...otherMedia]) {
      for (const params of everyWay(file)) expect(send(params), JSON.stringify(params)).toMatchObject({ block: true });
    }
  });

  it("blocks when only one of several files is outside", () => {
    expect(send({ mediaUrls: [generatedFile, outsideFile] })).toMatchObject({ block: true });
    expect(send({ media: generatedFile, attachments: [{ path: generatedFile }, { path: outsideFile }] })).toMatchObject({ block: true });
  });

  it("judges the real path: ~, file://, .., symlinks, the workspace and relative paths", () => {
    const outside = [
      "~/projects/notes.json",
      " ~/projects/notes.json ",
      "~/.openclaw/openclaw.json",
      pathToFileURL(outsideFile).href,
      `FILE://${outsideFile}`,
      `${env.media}/tool-image-generation/../../../projects/notes.json`,
      `${env.media}/tool-image-generation/../outbound/copy.json`,
      join(env.media, "tool-image-generation", "link.json"),
      join(env.media, "tool-image-generation", "link-inside.json"),
      join(env.media, "tool-image-generation", "linked-dir", "notes.json"),
      workspaceFile,
      "USER.md",
      "./USER.md",
      "../../projects/notes.json",
      `MEDIA:${outsideFile}`,
      "file://%zz",
      join(env.media, "tool-image-generation", "missing.png"),
      join(env.media, "tool-image-generation")
    ];
    for (const file of outside) expect(send({ media: file }), file).toMatchObject({ block: true });
  });

  it("blocks what the reply could not carry: URLs, inline data and media-store references", () => {
    for (const media of ["https://example.test/a.png", "data:image/png;base64,AAAA", "media://inbound/copy.json"]) expect(send({ media }), media).toMatchObject({ block: true });
  });

  it("leaves other channels' turns alone", () => {
    for (const params of everyWay(outsideFile)) expect(send(params, telegram)).toBeUndefined();
  });
});

describe("files OpenClaw delivers with the reply", () => {
  /** The attachment folders the channel starts an account with. */
  async function channelRoots(): Promise<string[]> {
    await mailtrapChannelPlugin.gateway!.startAccount!({ cfg: {}, accountId: "default", account: {}, abortSignal: new AbortController().signal } as never);
    return vi.mocked(runAccount).mock.lastCall![2].attachments!.mediaRoots;
  }
  /** Answers one email with `payload`, as core hands it over after it took the `MEDIA:` lines out of the text. */
  async function answer(payload: { text: string; mediaUrls: string[]; mediaUrl?: string }) {
    const host = makeTurnHost(async (p) => {
      await (p as any).delivery.deliver(payload);
    });
    const h = makeHarness({
      outbound: { roots: await channelRoots(), maxBytes: 1000 },
      runAgentTurn: createAgentTurnRunner({ cfg: {}, accountId: "default", host, onError: () => {} })
    });
    const m = h.api.add(makeMessage());
    await h.ledger.enqueue(m.id, "poll");
    await h.runtime.drain();
    expect(h.api.replies).toHaveLength(1);
    return h.api.replies[0]!.params;
  }
  // A line in the final text arrives as `mediaUrls` with the first file repeated in `mediaUrl`; one in the `message` tool's text as `mediaUrls`.
  const routes = [
    ["the final text", (file: string) => ({ text: "Here it is.", mediaUrls: [file], mediaUrl: file })],
    ["the message tool's text", (file: string) => ({ text: "Here it is.", mediaUrls: [file] })]
  ] as const;

  for (const [route, payload] of routes) {
    it(`leaves off and names a file core copied into the media directory for a MEDIA: line in ${route}`, async () => {
      const copy = join(env.media, "outbound", "notes---0b9e8c3e-6f1d-4c52-9a7e-1d2f3a4b5c6d.json");
      writeFileSync(copy, "SECRET");
      const sent = await answer(payload(copy));
      expect(sent.attachments).toBeUndefined();
      expect(sent.text).toBe('Here it is.\n\n(Attachment "notes.json" was not sent.)');
    });

    it(`attaches a file from each generation tool's folder for a MEDIA: line in ${route}`, async () => {
      for (const folder of GENERATED_MEDIA_FOLDERS) {
        const file = join(env.media, folder, "made.png");
        writeFileSync(file, folder);
        const sent = await answer(payload(file));
        expect(sent.text).toBe("Here it is.");
        expect(sent.attachments).toEqual([{ content: Buffer.from(folder).toString("base64"), filename: "made.png", type: "image/png", disposition: "attachment" }]);
      }
    });
  }

  it("leaves off an image a Codex tool showed the agent, without a note to the sender", async () => {
    // The folder name comes from the Codex harness in OpenClaw's Docker image; the npm package doesn't carry it.
    const viewed = join(env.media, "tool-output-images", "codex-tool-output-image-2---0b9e8c3e-6f1d-4c52-9a7e-1d2f3a4b5c6d.png");
    const speech = join(env.media, "tool-speech-synthesis", "voice.mp3");
    writeFileSync(viewed, "VIEWED");
    writeFileSync(speech, "speech");
    const sent = await answer({ text: "Here it is.", mediaUrls: [speech, viewed], mediaUrl: speech });
    expect(sent.text).toBe("Here it is.");
    expect(sent.attachments).toEqual([expect.objectContaining({ filename: "voice.mp3" })]);
  });

  it("leaves off the sender's own attachment, a file from a device and a link out of a generation folder", async () => {
    const files = [...otherMedia, ...["link.json", "link-inside.json"].map((f) => join(env.media, "tool-image-generation", f))];
    const sent = await answer({ text: "Here it is.", mediaUrls: files });
    expect(sent.attachments).toBeUndefined();
    expect(sent.text!.match(/was not sent/g)).toHaveLength(files.length);
  });
});
