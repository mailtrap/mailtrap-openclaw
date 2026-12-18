import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import entry from "../src/index.js";
import { ALLOWED_TOOLS, guardToolCall } from "../src/tool-policy.js";
import { openclawDistFunction, openclawDistModule } from "./helpers/openclaw-dist.js";
import { tempOpenclawHome } from "./helpers/openclaw-home.js";

const email = { sessionKey: "agent:main:mailtrap:default:direct:alex@example.test:thread:conv1" };
const telegram = { sessionKey: "agent:main:main", requester: { channel: "telegram" } };
const run = (toolName: string, params?: unknown, ctx: Parameters<typeof guardToolCall>[1] = email, host?: Parameters<typeof guardToolCall>[2]) =>
  guardToolCall({ toolName, params }, ctx, host);

/** Tool names the installed OpenClaw registers: core tool descriptors, Tool Search's own tools, the installed-skill tools, and the tools bundled plugins declare. */
async function installedToolNames(): Promise<Set<string>> {
  const descriptors = await openclawDistFunction<() => Array<{ name: string }>>("tool-catalog", "listCoreToolFactoryDescriptors");
  const names = new Set(descriptors().map((d) => d.name));
  for (const module of ["tool-catalog", "tool-search-protocol"]) {
    for (const m of openclawDistModule(module).matchAll(/const TOOL_\w+_RAW_TOOL_NAME=`([a-z_]+)`/g)) names.add(m[1]!);
  }
  for (const m of openclawDistModule("installed-skill-tools").matchAll(/\bname:`([a-z_]+)`/g)) names.add(m[1]!);
  const extensions = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "openclaw", "dist", "extensions");
  for (const plugin of readdirSync(extensions)) {
    try {
      const manifest = JSON.parse(readFileSync(join(extensions, plugin, "openclaw.plugin.json"), "utf8")) as { contracts?: { tools?: string[] } };
      for (const t of manifest.contracts?.tools ?? []) names.add(t);
    } catch {
      // not a plugin folder
    }
  }
  return names;
}

describe("one allow list for every tool on email turns", () => {
  it("names only tools the installed OpenClaw registers", async () => {
    const installed = await installedToolNames();
    expect(installed.has("secrets")).toBe(true);
    for (const name of ALLOWED_TOOLS) expect(installed.has(name), `${name} is not an OpenClaw tool`).toBe(true);
  });

  it("lets the listed tools through", () => {
    for (const name of ALLOWED_TOOLS) expect(run(name, name === "dispatch_action" ? { id: "web_search", args: { query: "x" } } : {}), name).toBeUndefined();
  });

  it("blocks other core tools, unknown tools and other MCP servers' tools on email turns only", () => {
    for (const name of ["secrets", "session_status", "ask_user", "wiki_apply", "canvas", "personal_instructions", "github_publish", "some_new_tool", "other__create-thing", "mcp__other__create_thing", "mcp__other__web_search"]) {
      expect(run(name, {}), name).toMatchObject({ block: true });
      expect(run(name, {}, telegram), name).toBeUndefined();
    }
  });

  it("names the rule, not the tool list, when it blocks", () => {
    expect(run("secrets", {})!.blockReason).not.toMatch(/secrets|session_status/);
  });

  describe("dispatch_action", () => {
    it("blocks a call that wraps a blocked tool, however the tool is named", () => {
      for (const params of [
        { id: "secrets", args: { action: "list" } },
        { id: "openclaw:core:secrets" },
        { toolId: "session_status", args: {} },
        { name: "ask_user" },
        { args: { id: "secrets" } },
        { input: { name: "openclaw:core:session_status" } },
        { id: "mcp:mailtrap:mailtrap__send-email", args: { to: "x@example.test" } },
        { id: "mcp:other:other__create-thing" },
        { id: "dispatch_action", args: { id: "secrets" } }
      ]) expect(run("dispatch_action", params), JSON.stringify(params)).toMatchObject({ block: true });
    });

    it("blocks a call that names no tool", () => {
      for (const params of [{}, { args: { query: "x" } }, undefined]) expect(run("dispatch_action", params), JSON.stringify(params)).toMatchObject({ block: true });
    });

    it("lets an allowed tool through and checks its input as a direct call would be", () => {
      expect(run("dispatch_action", { id: "openclaw:core:web_search", args: { query: "weather" } })).toBeUndefined();
      expect(run("dispatch_action", { id: "mcp:mailtrap:mailtrap__list-templates", args: {} })).toBeUndefined();
      expect(run("dispatch_action", { id: "exec", args: { command: "ls" } })).toMatchObject({ block: true });
      expect(run("dispatch_action", { id: "exec", "args.command": "ls" })).toMatchObject({ block: true });
      expect(run("dispatch_action", { id: "exec", command: "ls" })).toMatchObject({ block: true });
      expect(run("dispatch_action", { id: "view_image", input: { path: "/etc/hostname" } })).toMatchObject({ block: true });
      expect(run("dispatch_action", { id: "message", args: { action: "send", target: "someone@example.test" } })).toMatchObject({ block: true });
    });
  });
});

describe("the sender's attachment as OpenClaw stages it in the workspace", () => {
  let env: ReturnType<typeof tempOpenclawHome>;
  let workspace: string;
  let staged: string;
  let sibling: string;
  const host = () => ({ workspaceDir: (agentId: string) => (agentId === "main" ? workspace : undefined) });

  beforeAll(() => {
    env = tempOpenclawHome();
    workspace = join(env.state, "workspace");
    const dir = join(workspace, "media", "inbound", "openclaw-staged-0b9e8c3e-6f1d-4c52-9a7e-1d2f3a4b5c6d");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(workspace, "media", "inbound", "notes"), { recursive: true });
    staged = join(dir, "input-scan.png");
    sibling = join(workspace, "plan.png");
    for (const f of [staged, sibling, join(workspace, "media", "inbound", "notes", "a.png"), join(workspace, "media", "inbound", "loose.png")]) writeFileSync(f, "x");
    symlinkSync(sibling, join(dir, "input-link.png"));
  });
  afterAll(() => env.restore());

  it("lets view_image and pdf open the staged copy", () => {
    for (const [tool, params] of [
      ["view_image", { path: staged }],
      ["view_image", { paths: [staged] }],
      ["pdf", { pdf: staged }]
    ] as const) {
      expect(run(tool, params, email, host()), tool).toBeUndefined();
      expect(run("dispatch_action", { id: tool, args: params }, email, host()), tool).toBeUndefined();
    }
  });

  it("blocks other files in the workspace, links out of the staging folder, and another agent's workspace", () => {
    for (const file of [sibling, join(dirname(staged), "input-link.png"), join(workspace, "media", "inbound", "notes", "a.png"), join(workspace, "media", "inbound", "loose.png"), `${dirname(staged)}/../../../plan.png`]) {
      expect(run("view_image", { path: file }, email, host()), file).toMatchObject({ block: true });
      expect(run("pdf", { pdf: file }, email, host()), file).toMatchObject({ block: true });
    }
    expect(run("view_image", { path: staged }, { sessionKey: "agent:other:mailtrap:default:direct:alex@example.test:thread:c" }, host())).toMatchObject({ block: true });
    expect(run("view_image", { path: staged }, email)).toMatchObject({ block: true });
  });

  it("finds the workspace from the running config when the plugin registers its hook", () => {
    let hook: ((event: unknown, ctx: unknown) => unknown) | undefined;
    const api = {
      registrationMode: "full",
      runtime: { config: { current: () => ({ agents: { defaults: { workspace: workspace } } }) } },
      registerChannel: () => {},
      registerCli: () => {},
      registerHttpRoute: () => {},
      on: (name: string, handler: typeof hook) => {
        if (name === "before_tool_call") hook = handler;
      }
    };
    entry.register(api as never);
    expect(hook!({ toolName: "view_image", params: { path: staged } }, email)).toBeUndefined();
    expect(hook!({ toolName: "view_image", params: { path: sibling } }, email)).toMatchObject({ block: true });
  });
});
