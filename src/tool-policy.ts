import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUserPath } from "openclaw/plugin-sdk/account-resolution";
import { getMediaDir } from "openclaw/plugin-sdk/media-runtime";
import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { RECEIVED_MEDIA_FOLDER, generatedMediaRoots, inside } from "./attachments.js";
import { CHANNEL_ID } from "./config.js";

/** Key of the MCP server in openclaw.plugin.json. OpenClaw exposes its tools as `<key>__<tool>`. */
export const MCP_SERVER_KEY = "mailtrap";

/**
 * Tools of mcp-mailtrap that can send, forward or reply to real recipients, or
 * set up something that does. Email-triggered turns may not call them:
 * the channel is reply-only, and the only reply path is the
 * channel's own `reply` call. On email turns they are blocked anyway, because
 * they are not in `ALLOWED_MCP_TOOLS`; this list is what `resolveEmailToolPolicy`
 * gives OpenClaw's group tool policy. Names are checked against the server's
 * real `tools/list` in test/tool-policy.test.ts.
 */
export const DENIED_MCP_TOOLS = [
  // sending
  "send-email",
  "batch-send-transactional-email",
  "batch-send-bulk-email",
  // Inbound reply / forward
  "reply-to-inbound-message",
  "reply-all-to-inbound-message",
  "forward-inbound-message",
  // Sandbox forward goes to real addresses
  "forward-sandbox-message",
  // hardening beyond the send tools: these cause mail to real recipients later or elsewhere
  "start-email-campaign",
  "schedule-email-campaign",
  "create-inbound-forward-rule",
  "update-inbound-forward-rule",
  "send-domain-setup-instructions"
] as const;

/**
 * The only mcp-mailtrap tools an email turn may call: reads, and sending into a Sandbox (no real
 * delivery). Everything else on that server is blocked. These are names, not a `list-*`/`get-*`
 * pattern, so a tool added by a later server version stays blocked until it is added here. Reads
 * left out on purpose: `get-sandbox` (prints the SMTP password) and those that describe API
 * tokens, accounts, permissions, billing and webhooks.
 */
export const ALLOWED_MCP_TOOLS = [
  // Inbound
  "list-inbound-folders",
  "get-inbound-folder",
  "list-inbound-inboxes",
  "get-inbound-inbox",
  "list-inbound-messages",
  "get-inbound-message",
  "list-inbound-threads",
  "get-inbound-thread",
  "list-inbound-forward-rules",
  "get-inbound-forward-rule",
  // Sandbox
  "list-sandbox-projects",
  "get-sandbox-project",
  "list-sandboxes",
  "get-sandbox-messages",
  "show-sandbox-email-message",
  "get-sandbox-message-eml",
  "get-sandbox-message-headers",
  "get-sandbox-message-html",
  "get-sandbox-message-html-analysis",
  "get-sandbox-message-html-source",
  "get-sandbox-message-raw",
  "get-sandbox-message-spam-score",
  "get-sandbox-message-text",
  "list-sandbox-attachments",
  "get-sandbox-attachment",
  "send-sandbox-email",
  "batch-send-sandbox-email",
  // templates
  "list-templates",
  "get-template",
  // contacts
  "get-contact",
  "list-contact-fields",
  "get-contact-field",
  "list-contact-lists",
  "get-contact-list",
  "get-contact-import",
  "get-contact-export",
  // domains
  "list-domains",
  "get-domain",
  "get-company-info",
  // campaigns, logs and statistics
  "list-email-campaigns",
  "get-email-campaign",
  "get-email-campaign-stats",
  "get-marketing-stats",
  "get-sending-stats",
  "list-email-logs",
  "get-email-log-message",
  "list-suppressions",
  "list-tracking-opt-outs"
] as const;

export function deniedToolNames(): string[] {
  return DENIED_MCP_TOOLS.map((t) => `${MCP_SERVER_KEY}__${t}`);
}

/** Shape returned to OpenClaw's `group.resolveToolPolicy`. OpenClaw does not consult it for direct messages, so email turns rely on `guardToolCall`; kept for group-style routes. */
export function resolveEmailToolPolicy(): { deny: string[] } {
  return { deny: deniedToolNames() };
}

/**
 * Every tool an email turn may call besides the Mailtrap tools in `ALLOWED_MCP_TOOLS`; anything
 * else is blocked, including a tool that a later OpenClaw, another plugin or another MCP server
 * adds. Names as OpenClaw registers them, checked against the installed package in
 * test/allow-list.test.ts, and matched exactly: another plugin's `web-search` is not `web_search`.
 * Some of them get a parameter check as well: `exec` (no shell command, and Code Mode only where
 * `allowCodeMode` is on), `dispatch_action` (the tool it calls), and the tools that open media files
 * (`MEDIA_INPUT_FIELDS`). `message` is left out: on email turns the reply is the agent's final text,
 * and `checkCall` refuses `message` with its own reason. Left out because they start model
 * turns on their own: the tools that set or change a goal (OpenClaw keeps pursuing an active goal
 * after every turn) and `image_generate`, `video_generate` and `music_generate` (OpenClaw wakes the
 * session for a new turn when one finishes in the background, and that turn can generate again).
 */
export const ALLOWED_TOOLS = [
  // tool plumbing
  "tool_search",
  "tool_describe",
  "dispatch_action",
  "sessions_yield",
  "structured_output",
  // planning inside the email session, read only for goals
  "get_goal",
  "progress_card",
  // skills, read only
  "skills_read",
  "skills_search",
  // web search (no page fetching or browsing)
  "web_search",
  "x_search",
  // media
  "view_image",
  "pdf",
  "tts",
  // memory and wiki, read only
  "memory_search",
  "memory_get",
  "wiki_search",
  "wiki_get",
  "wiki_status",
  // Codex code mode, and OpenClaw's Code Mode where `allowCodeMode` is on
  "exec"
] as const;

/** OpenClaw's Code Mode tools: `exec` carries this `toolKind` (dist/code-mode-control-tools-*.mjs), `wait` resumes a cell. */
export const CODE_MODE_EXEC_TOOL_KIND = "code_mode_exec";
const CODE_MODE_WAIT_TOOL = "wait";

/**
 * The one shell name on the allow list. Under Codex `exec` is also Code Mode, whose nested
 * `tools.*` calls reach this guard one by one (confirmed live 10.11.2026), so it is blocked only
 * when the call carries a shell command (`command`, or Codex's `cmd`). OpenClaw's own Code Mode
 * copies its `code` into `command` before this guard sees it, so that one is blocked.
 */
const EXEC_TOOL = "exec";

function carriesShellCommand(params: unknown): boolean {
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  const p = params as Record<string, unknown>;
  const given = (v: unknown) => (typeof v === "string" && v.trim() !== "") || (Array.isArray(v) && v.length > 0);
  return given(p.command) || given(p.cmd);
}

/**
 * Canonical form of a tool name, so one rule covers every harness spelling: lower case, a leading
 * `mcp__` (Codex passes MCP names as `mcp__<server>__<tool>`) and the `mailtrap__` server key
 * (OpenClaw's own form is `mailtrap__<tool>`) stripped, and `-` equal to `_`.
 */
export function normalizeToolName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^mcp__/, "")
    .replace(new RegExp(`^${MCP_SERVER_KEY}__`), "")
    .replace(/-/g, "_");
}

const allowed = new Set<string>(ALLOWED_TOOLS);

/** Codex puts `openclaw` or `openclaw_direct` directly in front of most tool names it gets from OpenClaw, plugin tools included. A name not on the list is kept as it is. */
function withoutCodexNamespace(name: string): string {
  const bare = name.replace(/^openclaw(_direct)?/, "");
  return allowed.has(bare) ? bare : name;
}

const allowedMcp = new Set(ALLOWED_MCP_TOOLS.map((t) => normalizeToolName(t)));

/** A tool of the Mailtrap MCP server, in either harness spelling. Checked on the raw name: `normalizeToolName` strips the prefix. */
const MAILTRAP_MCP_PREFIX = new RegExp(`^(mcp__)?${MCP_SERVER_KEY}__`, "i");

/** True for a tool on the allow lists: a Mailtrap tool under any harness spelling, any other tool by its exact name. */
export function isAllowedToolName(name: string): boolean {
  return MAILTRAP_MCP_PREFIX.test(name.trim()) ? allowedMcp.has(normalizeToolName(name)) : allowed.has(name);
}

/**
 * True for the session key of an email conversation. The agent turn runs under
 * `agent:<id>:mailtrap:<account>:direct:<sender>:thread:<conversation>` (built in
 * agent-turn.ts), and OpenClaw passes `sessionKey` to `before_tool_call`.
 * `ctx.channelId` can't be used: for a direct message OpenClaw fills it with the
 * conversation target (the sender's address), not the channel name.
 */
export function isEmailSessionKey(sessionKey: string | undefined): boolean {
  return /^agent:[^:]+:mailtrap:/i.test(sessionKey ?? "");
}

/** `{account, peer}` of an email session key, or undefined when it is not one. */
function emailKeyParts(sessionKey: string | undefined): { account: string; peer: string } | undefined {
  const m = /^agent:[^:]+:mailtrap:([^:]+):direct:([^:]+)(?::|$)/i.exec(sessionKey ?? "");
  return m ? { account: m[1]!.toLowerCase(), peer: m[2]!.toLowerCase() } : undefined;
}

const sameValue = (v: unknown, want: string | undefined): boolean => typeof v === "string" && want !== undefined && v.trim().toLowerCase() === want;

/**
 * The `message` tool is the agent's reply path, so it is on the allow list. It can also address another
 * conversation or channel, so on an email turn it is held to the current one: a call may carry no
 * routing fields (the host then uses this turn's conversation) or fields that name this channel,
 * account and sender; anything else, and `broadcast`, is blocked. Routing fields are `channel`,
 * `target`, `targets`, `to`, `channelId`, `accountId` and `conversationRef` (OpenClaw's message
 * tool schema: buildRoutingSchema and requireExplicitMessageTarget, dist/openclaw-tools-*.mjs).
 * Without an email session key (host only gave `requester.channel`) the peer is unknown, so any
 * explicit routing is blocked.
 */
function messageEscapesConversation(params: unknown, sessionKey: string | undefined): boolean {
  const p = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  if (typeof p.action === "string" && p.action.trim().toLowerCase() === "broadcast") return true;
  const key = emailKeyParts(sessionKey);
  const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
  if (present(p.channel) && !sameValue(p.channel, CHANNEL_ID)) return true;
  if (present(p.accountId) && !sameValue(p.accountId, key?.account)) return true;
  if (present(p.conversationRef)) return true;
  for (const field of ["target", "to", "channelId"] as const) {
    if (present(p[field]) && !sameValue(p[field], key?.peer)) return true;
  }
  if (present(p.targets)) {
    if (!Array.isArray(p.targets) || !p.targets.every((t) => sameValue(t, key?.peer))) return true;
  }
  return false;
}

/**
 * Fields that name a file to open, per tool: the documents and images the agent looks at. Compared
 * with the installed OpenClaw in test/media-tools.test.ts.
 */
export const MEDIA_INPUT_FIELDS: Record<string, readonly string[]> = {
  pdf: ["pdf", "pdfs"],
  view_image: ["path", "paths"]
};

function mediaSources(record: unknown, fields: readonly string[]): string[] {
  if (!record || typeof record !== "object" || Array.isArray(record)) return [];
  const r = record as Record<string, unknown>;
  return fields
    .flatMap((f) => [r[f], r[f.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()]])
    .flat()
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim());
}

/** Real path (symlinks followed) of a local media source, or undefined for anything that can't be resolved. */
function realMediaPath(source: string): string | undefined {
  try {
    const path = /^file:/i.test(source) ? fileURLToPath(source) : source.startsWith("~") ? resolveUserPath(source) : source;
    // OpenClaw resolves a relative path against the agent workspace or the sandbox, never against a folder allowed here.
    return isAbsolute(path) ? realpathSync(path) : undefined;
  } catch {
    return undefined;
  }
}

function realDir(dir: string): string | undefined {
  try {
    return realpathSync(dir);
  } catch {
    return undefined;
  }
}

/** True when a media source is a file inside one of `roots`. */
function isInside(roots: string[], source: string): boolean {
  const real = realMediaPath(source);
  if (!real) return false;
  return roots.some((root) => {
    const dir = realDir(root);
    return !!dir && inside(dir, real);
  });
}

/**
 * True when a media source is an email attachment this channel saved or media OpenClaw generated. The
 * rest of the media directory, `media://inbound/` included, holds other channels' and sessions' files.
 */
function isOwnMedia(source: string): boolean {
  const mediaDir = getMediaDir();
  return isInside([join(mediaDir, RECEIVED_MEDIA_FOLDER), ...generatedMediaRoots(mediaDir)], source);
}

/**
 * Where OpenClaw stages an inbound attachment for the agent: `media/inbound/openclaw-staged-<id>/` in
 * the agent workspace (dist/staged-inputs-*.mjs). The prompt names this copy, not the media store's.
 */
export const STAGED_INPUT_PREFIX = "openclaw-staged-";

/** True when a media source is a file OpenClaw staged in the agent's workspace for this turn's attachments. */
function isStagedInput(source: string, workspaceDir: string | undefined): boolean {
  const real = realMediaPath(source);
  const root = real && workspaceDir && realDir(join(workspaceDir, "media", "inbound"));
  if (!real || !root || !inside(root, real)) return false;
  const [folder, ...rest] = relative(root, real).split(sep);
  return folder!.startsWith(STAGED_INPUT_PREFIX) && rest.length > 0;
}

/**
 * True when a tool that opens media files is given one that is not an email attachment or generated media. The
 * agent could otherwise read a private file; a remote URL can
 * carry data out. Prefixes are dropped as OpenClaw drops them: a leading `@` (not for `pdf`) and `MEDIA:`.
 */
function opensForeignFile(tool: string, params: unknown, workspaceDir: string | undefined): boolean {
  return mediaSources(params, MEDIA_INPUT_FIELDS[tool] ?? []).some((given) => {
    const source = (tool === "pdf" ? given : given.replace(/^@\s*/, "")).replace(/^MEDIA\s*:\s*(?!\/\/)/i, "");
    return !isOwnMedia(source) && !isStagedInput(source, workspaceDir);
  });
}

/** Keys of `dispatch_action` that name the tool to call (OpenClaw's TOOL_SEARCH_SELECTOR_KEYS). */
const DISPATCH_SELECTOR_KEYS = ["id", "toolId", "name"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const selectorOf = (r: Record<string, unknown>): unknown => r.id ?? r.toolId ?? r.name;

/**
 * The tool a `dispatch_action` call runs and the input it passes, read as OpenClaw reads them
 * (dist/tool-search-*.mjs: prepareToolSearchDispatcherArguments, then readToolSearchCallArgs). The
 * outer `id`, `toolId` or `name` names the tool; only when the outer call names none does a
 * selector inside `args` (or `input`) name it. A selector is a tool name or a catalog id
 * `<source>:<sourceName>:<name>`. OpenClaw can also match a flattened call's selectors against its
 * catalog; this reads the first one, and OpenClaw's own hook on the inner call sees the tool it runs.
 */
function dispatchedCall(params: unknown): { name: string; input: unknown } | undefined {
  let p = isRecord(params) ? params : {};
  const wrapped = p.args ?? p.input;
  if (!DISPATCH_SELECTOR_KEYS.some((k) => Object.hasOwn(p, k)) && isRecord(wrapped)) {
    const selector = selectorOf(wrapped);
    if (typeof selector === "string" && selector.trim() !== "") {
      const { args: _args, input: _input, ...outer } = p;
      p = { ...outer, ...wrapped, id: selector };
    }
  }
  const dotted = Object.fromEntries(Object.entries(p).filter(([k]) => k.startsWith("args.") && k.length > 5).map(([k, v]) => [k.slice(5), v]));
  const nested = p.args ?? p.input;
  let selector: unknown;
  let input: unknown;
  if (nested != null && !(isRecord(nested) && Object.keys(nested).length === 0)) {
    selector = selectorOf(p);
    input = isRecord(nested) ? { ...dotted, ...nested } : nested;
  } else {
    const key = DISPATCH_SELECTOR_KEYS.find((k) => p[k] != null);
    selector = key ? p[key] : undefined;
    input = { ...dotted, ...Object.fromEntries(Object.entries(p).filter(([k]) => k !== "args" && k !== "input" && k !== key && !k.startsWith("args."))) };
  }
  if (typeof selector !== "string" || selector.trim() === "") return undefined;
  return { name: selector.trim().replace(/^[^:]+:[^:]*:/, ""), input };
}

/**
 * Fields of the `message` tool that name a file to attach, at the top level and inside
 * `attachments[]` (OpenClaw's dist/message-action-params-*.mjs). Compared with the installed
 * OpenClaw in test/message-media.test.ts. OpenClaw also reads each one in snake_case.
 */
export const MESSAGE_MEDIA_FIELDS = ["media", "mediaUrl", "mediaUrls", "path", "filePath", "fileUrl", "image"] as const;
export const ATTACHMENT_MEDIA_FIELDS = ["media", "mediaUrl", "path", "filePath", "fileUrl", "url"] as const;

/**
 * True when a `message` call names a file that `loadOutboundAttachments` would leave off the reply.
 * That check is the one that holds; this one tells the agent early, so it can answer without the file.
 */
function messageAttachesForeignFile(params: unknown): boolean {
  const attachments = (params as { attachments?: unknown } | null | undefined)?.attachments;
  const sources = [
    ...mediaSources(params, MESSAGE_MEDIA_FIELDS),
    ...(Array.isArray(attachments) ? attachments.flatMap((a) => mediaSources(a, ATTACHMENT_MEDIA_FIELDS)) : [])
  ];
  return sources.some((source) => !isInside(generatedMediaRoots(getMediaDir()), source));
}

type GuardResult = { block: true; blockReason: string } | undefined;

export interface GuardHost {
  /** The agent's workspace, where OpenClaw stages inbound attachments for the turn. */
  workspaceDir?: (agentId: string) => string | undefined;
  /** The account's `allowCodeMode` setting. */
  allowCodeMode?: (accountId: string) => boolean;
}


/**
 * `before_tool_call` guard: in any turn that came in through this channel it blocks every tool
 * that is not on `ALLOWED_TOOLS` or, for the Mailtrap server, `ALLOWED_MCP_TOOLS` (matched by
 * normalized name, see `normalizeToolName`). Of the allowed tools it also blocks a `message` call
 * aimed at another conversation or attaching a file that OpenClaw did not generate, an `exec` that
 * carries a shell command, a `dispatch_action` whose tool would be blocked, and a media tool given
 * a file that is neither an email attachment nor generated media. Either match
 * identifies an email turn: the email session key, or the host's `ctx.requester.channel` (set for
 * message turns); a `channelId` equal to the channel name is kept as a harmless third.
 */
export function guardToolCall(
  event: { toolName: string; params?: unknown; toolKind?: string },
  ctx: { agentId?: string; channelId?: string; sessionKey?: string; requester?: { channel?: string } },
  host: GuardHost = {}
): GuardResult {
  if (!isEmailSessionKey(ctx.sessionKey) && ctx.requester?.channel !== CHANNEL_ID && ctx.channelId !== CHANNEL_ID) return undefined;
  // The account is known only from the email session key; without it Code Mode stays off.
  const account = emailKeyParts(ctx.sessionKey)?.account;
  const codeMode = account !== undefined && host.allowCodeMode?.(account) === true;
  if (codeMode && event.toolName === CODE_MODE_WAIT_TOOL) return undefined;
  const toolName = withoutCodexNamespace(event.toolName);
  if (toolName === EXEC_TOOL && event.toolKind === CODE_MODE_EXEC_TOOL_KIND) {
    if (codeMode) return undefined;
    return { block: true, blockReason: "Mailtrap email turns can't use OpenClaw's Code Mode: it is off for this email channel. Answer the email in plain text in your reply. The owner can turn Code Mode off for this agent (tools.codeMode: false) or allow it on email turns (allowCodeMode)." };
  }
  return checkCall(toolName, event.params, ctx, host, false);
}

function checkCall(toolName: string, params: unknown, ctx: Parameters<typeof guardToolCall>[1], host: GuardHost, dispatched: boolean): GuardResult {
  // The reply is the agent's final text (agent-turn.ts asks for automatic delivery). OpenClaw would send a
  // `message` call through the channel's outbound path, which this channel doesn't have, and lose the text.
  // So the routing and attachment checks for `message` further down no longer run on email turns.
  if (toolName === "message") {
    return { block: true, blockReason: "On email turns the reply is your final answer: write it as your final text. The message tool isn't used on email." };
  }
  if (!isAllowedToolName(toolName) || (dispatched && toolName === "dispatch_action")) {
    return { block: true, blockReason: "Mailtrap email turns can use only a short list of tools: the reply, Mailtrap reads, web search, read-only skills and memory, and media tools. This one is not on it. Answer in your reply text instead." };
  }
  const name = MAILTRAP_MCP_PREFIX.test(toolName.trim()) ? undefined : toolName;
  if (name === "message" && messageEscapesConversation(params, ctx.sessionKey)) {
    return { block: true, blockReason: "Mailtrap email turns may use the message tool only for this conversation: leave out channel, target and other routing fields." };
  }
  if (name === "message" && messageAttachesForeignFile(params)) {
    return { block: true, blockReason: "Mailtrap email turns may attach only media that OpenClaw's image, music, video or speech tools generated. Send the message without this file." };
  }
  if (name === EXEC_TOOL && carriesShellCommand(params)) {
    return { block: true, blockReason: "Mailtrap email turns can't run shell commands: a shell could send email around the reply-only rule. Answer in your reply text instead." };
  }
  if (name && name in MEDIA_INPUT_FIELDS) {
    const agentId = ctx.agentId ?? /^agent:([^:]+):/i.exec(ctx.sessionKey ?? "")?.[1];
    if (opensForeignFile(name, params, agentId ? host.workspaceDir?.(agentId.toLowerCase()) : undefined)) {
      return { block: true, blockReason: "Mailtrap email turns may open only email attachments and media that OpenClaw's tools generated. Other files and web addresses are not available." };
    }
  }
  if (name === "dispatch_action") {
    const call = dispatchedCall(params);
    if (!call) return { block: true, blockReason: "Mailtrap email turns can't tell which tool this dispatch_action call runs. Call the tool by its exact id or name." };
    return checkCall(call.name, call.input, ctx, host, true);
  }
  return undefined;
}

/**
 * Startup warning for an account with `allowCodeMode` on. The executor is resolved as OpenClaw
 * resolves it (dist/code-mode-state-*.mjs, resolveCodeModeConfig): the agent's
 * `tools.codeMode.executor`, else the global `tools.codeMode.executor`, else `node`.
 */
export function codeModeWarning(cfg: unknown, agentId: string): string {
  const raw = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
  const global = raw(raw(raw(cfg).tools).codeMode);
  const agent = raw(raw(resolveAgentConfig(cfg as never, agentId)?.tools).codeMode);
  const executor = Object.hasOwn(agent, "executor") ? agent.executor : (global.executor ?? "node");
  const text =
    "mailtrap: allowCodeMode is on, so email can now steer code that OpenClaw runs in Code Mode. Tool calls made from that code are still limited by the email allow list.";
  if (executor === "quickjs") return text;
  return `${text} Agent "${agentId}" runs Code Mode with the node executor, and node:vm is not a security boundary: set tools.codeMode.executor: "quickjs" for this agent (agents.entries.${agentId}.tools.codeMode) or globally, or turn allowCodeMode off.`;
}
