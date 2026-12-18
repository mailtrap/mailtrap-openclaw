# Mailtrap for OpenClaw

An [OpenClaw](https://openclaw.ai) plugin that gives your agent [Mailtrap](https://mailtrap.io): it can send email, use templates, manage contacts, and read Inbound and Sandbox inboxes. People can also email the agent and get a reply (the [email channel](#email-channel)).

The package carries three things:

- **Skills.** An unmodified copy of [`mailtrap-skills`](https://github.com/mailtrap/mailtrap-skills) that teaches the agent how to use Mailtrap.
- **The Mailtrap MCP server.** [`mcp-mailtrap`](https://www.npmjs.com/package/mcp-mailtrap), pinned to an exact version and started over stdio. It provides the tools the agent calls.
- **The email channel.** People email a Mailtrap Inbound address; the agent replies in the same conversation. Reply-only, sender-checked, durable, with attachments.

Requires OpenClaw `2026.11.1` or newer and the Node.js versions it supports: `>=24.16.0 <25` or `>=26.1.0`.

Mailtrap EU accounts (`eu.mailtrap.io`) aren't supported yet: the MCP server and the email channel connect only to Mailtrap's global region.

## Install

```bash
openclaw plugins install clawhub:@mailtrap/openclaw
openclaw plugins enable mailtrap
openclaw gateway restart
```

In a terminal, `plugins install` asks `Proceed with installation? [y/N]` once. Non-interactive installs (scripts, Docker, CI) fail with `requires capability consent` unless you pass `--accept-capabilities`:

```bash
openclaw plugins install clawhub:@mailtrap/openclaw --accept-capabilities
```

ClawHub installs currently show a `provenance-invalid` trust warning (also in `openclaw plugins inspect` and `openclaw plugins doctor`). The plugin still loads and works.

## Credentials

The plugin embeds no credentials. OpenClaw starts the MCP server with a minimal environment (`HOME`, `PATH`, `USER` and a few more), so the gateway's own `MAILTRAP_*` variables do **not** reach it. Instead, the plugin's launcher reads `~/.openclaw/.env` and copies only `MAILTRAP_API_TOKEN`, `MAILTRAP_ACCOUNT_ID` and `MAILTRAP_SANDBOX_ID` into the server's environment. No other key in that file reaches the server. A value already present in the server's environment wins over the file.

1. Put the secrets in `~/.openclaw/.env`:

   ```bash
   MAILTRAP_API_TOKEN=...
   MAILTRAP_ACCOUNT_ID=...
   # optional: the default Sandbox inbox
   MAILTRAP_SANDBOX_ID=...
   ```

2. Restart the gateway: `openclaw gateway restart`.

### Fallback: `mcp.servers.mailtrap`

The launcher reads only `~/.openclaw/.env`, resolved from the server's `HOME`. If you set a custom `OPENCLAW_STATE_DIR` or `OPENCLAW_HOME`, OpenClaw's own `.env` lives elsewhere and the launcher does not see it. Pass the variables through an `mcp.servers.mailtrap` entry in `openclaw.json` instead. An operator entry replaces the plugin's default entry of the same name, so it restates `command`, `args` and `cwd`.

- **Where the secrets go.** `${VAR}` in `env` is expanded from OpenClaw's own environment, which includes the `.env` of the active state dir. Put the secrets in `$OPENCLAW_STATE_DIR/.env` (with `OPENCLAW_HOME`, that is `$OPENCLAW_HOME/.openclaw/.env`; the `OPENCLAW_HOME` path is not tested here), or in the gateway's own environment. Don't leave them only in `~/.openclaw/.env`: the `${VAR}` entries below would not resolve, and their literal text would beat the launcher's copy.
- **Unresolved values fail silently.** A `${VAR}` that does not resolve reaches the server as the literal text `${VAR}`, for every key, and it beats the real value in the launcher's `.env`. `mcp doctor --probe` still prints `ok`, so check that the variables are set before you rely on it.
- **`<install dir>` must be an absolute path.** Take it from `openclaw plugins inspect mailtrap` and expand any `~` or `$OPENCLAW_HOME` by hand. OpenClaw does not expand them, and such a path fails with `stdio cwd does not exist`.
- **Keep `cwd` at the install dir.** `mcp-mailtrap` also loads a `.env` from its working directory, with every key in it. A `cwd` pointing at your state dir would hand all of that file's secrets to the server.

```json5
{
  mcp: {
    servers: {
      mailtrap: {
        command: "node",
        args: ["<install dir>/bin/mailtrap-mcp.mjs"],
        cwd: "<install dir>",
        env: {
          MAILTRAP_API_TOKEN: "${MAILTRAP_API_TOKEN}",
          MAILTRAP_ACCOUNT_ID: "${MAILTRAP_ACCOUNT_ID}",
          // only if you set it; an unset ${VAR} reaches the server as the literal text "${VAR}"
          // MAILTRAP_SANDBOX_ID: "${MAILTRAP_SANDBOX_ID}"
        }
      }
    }
  }
}
```

Which variables are needed:

| Variable | Needed for |
| --- | --- |
| `MAILTRAP_API_TOKEN` | Everything. Required. |
| `MAILTRAP_ACCOUNT_ID` | Templates, Sandbox list and show, logs, domains, suppressions. |
| `MAILTRAP_SANDBOX_ID` | Default Sandbox inbox for the Sandbox tools. |

To turn the MCP server off and keep the skills, set `mcp.servers.mailtrap.enabled` to `false`.

## Verify

```bash
openclaw plugins inspect mailtrap --runtime
openclaw skills list
openclaw mcp doctor mailtrap --probe
```

- `plugins inspect mailtrap --runtime` shows `Status: loaded` (OpenClaw 2026.12.12 prints `CLI status: loaded` and `Gateway status: active`) and lists the `mailtrap` MCP server under `MCP servers`. It does not list the skills.
- `skills list` shows the eight skills below with status `ready`.
- `mcp doctor mailtrap --probe` connects to the server and prints only a status line, `- mailtrap: ok`, never the tool list or any credential. It checks `mcp.servers` entries in `openclaw.json` only, so it finds `mailtrap` when you use the fallback above and reports `No MCP server named "mailtrap"` otherwise. `ok` means the server started, not that the credentials arrived. The real proof is an agent turn that calls a Mailtrap tool, for example "list my Mailtrap sandboxes".

## Email channel

The channel id is `mailtrap`. Someone emails your Inbound address, the agent answers that message with Mailtrap's `reply` call, and the follow-ups of the conversation stay in one OpenClaw session. The channel never starts a new thread, replies to all, or forwards. The reply is the agent's final answer, sent as one email with any allowed attachments, such as speech from `tts`. Email turns ask OpenClaw to deliver the final answer automatically, also when `messages.visibleReplies` is `message_tool` or the agent harness (Codex, for example) defaults to tool-only replies. The `message` tool is refused on email turns: OpenClaw would send such a call through an outbound path this channel doesn't have, and its text would be lost.

### Set up (automatic part first)

1. Create an Inbound inbox in Mailtrap (hosted `...@inbound-mailtrap.io`, or a custom domain). Note its ID.
2. Add the channel to `openclaw.json`:

   ```json5
   {
     channels: {
       mailtrap: {
         apiToken: "...",            // the channel's own token, see "Token scope" below
         inboxId: 12345,
         allowFrom: ["you@example.com", "@yourcompany.com"],
         // from: "agent@mail.yourdomain.com",   // custom-domain inboxes only
       }
     }
   }
   ```

3. Decide about Code Mode. OpenClaw turns Code Mode on by itself for the models whose catalog entry prefers it (`tools.codeMode` defaults to `"auto"`). Email turns refuse Code Mode by default, so on such a model the agent that answers email could only reply in plain text. Either set `tools.codeMode: false` for that agent (`agents.entries.<id>.tools.codeMode`; recommended), or set `allowCodeMode: true` on the channel and accept the risk described under "Reply-only and token scope".
4. Restart the gateway: `openclaw gateway restart`. The channel polls the inbox every 30 seconds. Mail that was already in the inbox at the first start is ignored.
5. Optional, faster and lighter: receive by webhook. Expose the gateway over https (for example `cloudflared tunnel --url http://localhost:<port>`), put an account-level token in `MAILTRAP_API_TOKEN` and the account id in `MAILTRAP_ACCOUNT_ID`, then run:

   ```bash
   openclaw mailtrap webhook connect --url https://<your-public-host>
   openclaw mailtrap webhook disconnect     # back to polling
   ```

   `connect` creates the `inbound_receiving` webhook for your inbox (or updates the URL of the one it created), and stores the signing secret in the plugin's state store. The broad token is used once and not kept. With a webhook the channel still polls once at every gateway start (to catch mail that arrived while it was down) and every 10 minutes (to catch lost webhooks). Use `--account <id>` for a non-default account and `--replace` to take over an existing webhook whose secret is unknown.

### Manual setup, in full

| Setting (`channels.mailtrap`) | Meaning |
| --- | --- |
| `apiToken` | Token the channel uses to read and reply. Required. |
| `inboxId` | Inbound inbox ID. Required. |
| `allowFrom` | Exact addresses and `@domain` entries (that exact domain, not subdomains). **Default deny**: an empty list drops everything. |
| `from` | Reply From address. **Required** on a custom-domain inbox, on that domain. **Must be omitted** on a hosted inbox (Mailtrap rejects it). The inbox type is detected at start from the inbox address. |
| `mediaMaxMb` | Largest inbound attachment downloaded. Default 20. Bigger files are skipped and the agent is told. |
| `outboundMaxMb` | Largest attachment sent back, per file. Default 10. |
| `pollIntervalSec` | Poll interval without a webhook. Default 30, minimum 5, maximum 86400 (one day). |
| `allowUnauthenticated` | **Testing only.** Turns the DKIM check off. The allowlist still applies. |
| `allowCodeMode` | Lets OpenClaw's Code Mode run on email turns of this account. Default `false`. See "Reply-only and token scope". |
| `accounts.<id>` | More inboxes. Each account has its own token, inbox, allowlist, `from`, webhook, cursor and state. Only `mediaMaxMb`, `outboundMaxMb` and `pollIntervalSec` fall back to the top level. An empty id means `default`. |

Webhook by hand: create a webhook with `webhook_type: "inbound_receiving"`, `inbound_inbox_id` and the URL `https://<host>/mailtrap/webhook/<account id>`, then store its `signing_secret`. The CLI is the supported way to store it.

### Sender check

A message must pass both layers, or it is dropped and logged with a reason (no reply, no bounce):

1. **Allowlist.** Default deny.
2. **DKIM, verified by the plugin.** Mailtrap Inbound does not expose `Authentication-Results`, so the plugin downloads the raw message (the link expires after about an hour; it asks for a fresh one when needed) and verifies the DKIM signature itself with `mailauth`. It requires a passing signature whose domain is aligned (relaxed: same organizational domain) with the From domain, and a From that matches what the API reported. A forged `From` has no valid signature and is dropped.

Automatic replies and bulk or list mail (`Auto-Submitted` other than `no`, `Precedence: bulk|junk|list`, `X-Autoreply`, `X-Autorespond`) are ignored.

Replies always go to the From address that passed this check. A `Reply-To` header is ignored, also a legitimate one, because nothing checked that address.

Limits: DKIM proves the message was signed by the sender's domain, not that it is fresh; a signature that covers only part of the body (`l=` tag) is rejected, but a previously signed message that is replayed to your inbox still verifies. Senders on domains that do not sign with DKIM cannot be used.

### Reply-only and token scope

- The channel calls only `inbound.messages.reply`. It has no code path for reply-all, forward or new mail.
- On turns that came in by email, the agent can call only an explicit list of Mailtrap MCP tools; every other tool of that server is blocked, including one added by a later version. The list holds the read tools (Inbound, Sandbox, templates, contacts, domains, campaigns, logs and statistics) and Sandbox sending (`mailtrap__send-sandbox-email`, `mailtrap__batch-send-sandbox-email`). So an email cannot send, forward, reply, create API tokens, change permissions or webhooks, or edit templates. A few reads are blocked too: `mailtrap__get-sandbox` (it prints the SMTP password) and the ones that describe API tokens, accounts, permissions, billing and webhooks. Inbound messages, contacts and email logs stay readable, so a sender on your allowlist can ask the agent about them. The plugin can't see which plugin or MCP server a tool belongs to: it recognises Mailtrap tools by the `mailtrap__` (or `mcp__mailtrap__`) prefix, so a tool from another plugin or MCP server that uses that prefix with a name on this list is treated as the Mailtrap tool on email turns. Don't install plugins or MCP servers with such tool names next to this channel.
- The same goes for every other tool: on email turns a tool is blocked unless it is on the plugin's allow list, so one that a later OpenClaw, another plugin or another MCP server adds is blocked too, and your other plugins' and MCP servers' tools can't be used from email turns. The list (the reply itself is the agent's final answer, so `message` is not on it):
  - the Mailtrap tools above;
  - tool plumbing: `tool_search`, `tool_describe`, `dispatch_action`, `sessions_yield`, `structured_output`;
  - reading the session's goal and the progress card: `get_goal`, `progress_card`;
  - skills, read only: `skills_read`, `skills_search`;
  - web search: `web_search`, `x_search`;
  - media: `view_image`, `pdf`, `tts`;
  - memory and wiki, read only: `memory_search`, `memory_get`, `wiki_search`, `wiki_get`, `wiki_status`;
  - `exec`, only without a shell command, and `wait` only with `allowCodeMode` (see below).

  The plugin can't see which plugin or MCP server a tool comes from: OpenClaw passes only the tool's name, and before the plugin sees it OpenClaw lower-cases the name and maps aliases (`bash` to `exec`, `tool_call` to `dispatch_action`, `apply-patch` to `apply_patch`, `cron` to `automations`). So a tool from another plugin or MCP server whose name comes out equal to a name on this list, for example a plugin tool called `WEB_SEARCH`, `Bash` or `Tool_Call`, is treated as that allowed tool on email turns, and so is one that uses the `mailtrap__` prefix (see above). Codex puts `openclaw` or `openclaw_direct` directly in front of the names of most tools it gets from OpenClaw, plugin tools included, so `openclawpdf` is treated as `pdf`, whichever plugin it comes from. Don't install plugins or MCP servers with such tool names next to this channel. A tool called through `dispatch_action` is checked as if it were called directly. Tools that start model turns on their own are left out, so one email can't start an endless run of turns: `create_goal` and `update_goal`, because OpenClaw keeps pursuing an active goal after every turn, and `image_generate`, `video_generate` and `music_generate`, because OpenClaw wakes the session for a new turn when a generation finishes in the background, and that turn can generate again. Generated images, video and music come back to email in a later version that delivers them. For the same reason the plugin tells OpenClaw never to read an email body as a slash command (`/goal` and the others), even when `commands.allowFrom` names the sender. Everything else is blocked, for example: file tools (`read`, `write`, `edit`, `ls`), because OpenClaw lets `read` leave the workspace by default, so it could reach `~/.openclaw/.env`, and a file written into the workspace could plant instructions for your main session; shell tools, because a shell inherits the gateway's environment, including `MAILTRAP_API_TOKEN`, so a `curl` to the Send API would get around every tool rule; `web_fetch` and `browser`, which can carry data to an outside server; sub-agents and all session tools, so an email turn cannot send to, read or change another session, such as your main session, where the send tools are not guarded; `secrets`, `session_status`, `create_goal`, `update_goal`, `image_generate`, `video_generate`, `music_generate`, `skill_workshop`, `ask_user` (it would hold the mail queue until it times out), `automations` (also known as `cron`; a scheduled job would run later outside the email session), `gateway`, `openclaw`, `nodes` and `plugins`.
- How the guard works: a `before_tool_call` hook, not a tool-policy route (OpenClaw does not apply group tool policy to direct messages). It blocks when either match holds: the turn's session key is an email session key (`agent:<id>:mailtrap:...`), or the host's `ctx.requester.channel` is `mailtrap`. Mailtrap tools are matched by normalized name (lower case, a leading `mcp__` and the `mailtrap__` server key stripped, `-` equal to `_`), so `mailtrap__send-email` (OpenClaw harness) and `mcp__mailtrap__send_email` (Codex harness) are the same rule. The `message` tool is refused on email turns, also through `dispatch_action` and from Code Mode: the reply is the agent's final answer. Codex's own code mode (`exec` running `tools.mcp__...`) calls tools inside the Codex app-server; each nested call reaches `before_tool_call` on its own and is checked like a direct call (confirmed on a live host).
- `exec` is refused when the call carries a shell command; a Codex code-mode `exec` without one is let through, and its nested tool calls are checked one by one. OpenClaw's own Code Mode (`exec` and `wait`, which OpenClaw marks as Code Mode on the call) is refused on email turns unless the account sets `allowCodeMode: true`. With it on, a Code Mode cell runs, every tool it calls still reaches the plugin and is checked against this allow list, and a shell `exec` is still refused. The risk is the code itself: email can then steer JavaScript that OpenClaw runs, and OpenClaw's default `node` executor (`node:vm`) is not a security boundary. If you turn it on, set `tools.codeMode.executor: "quickjs"` for the agent that answers email. The plugin logs a warning at start for every account with `allowCodeMode` on, and says so when that agent's executor is not `quickjs`.
- The tools that open media files get only files from these folders of OpenClaw's media directory: `mailtrap`, where this channel saves email attachments, and the four generation folders that replies can attach from (see Attachments out below); and the copy of the sender's attachments that OpenClaw stages for the turn in the agent workspace (`media/inbound/openclaw-staged-*/`), which is the path the agent is shown. The rest of the media directory is blocked: files sent through other channels, copies OpenClaw made for other sessions, and files copied from paired devices. The allowed folders still hold more than this email's files: other senders' email attachments and media generated in other sessions. They are stored under random names, so the agent has to know such a name to open one. `pdf` and `view_image` are checked on each call: every file must have its real path (symlinks and `..` resolved) inside one of those folders. Any other local file, a `media://inbound/` reference, a relative path, a remote URL or inline data blocks the call, because a private file could otherwise be read, and a URL can carry data out.
- What that costs: the agent cannot create a file to attach, and it cannot open a skill's files with `read`. The only generated media an email reply can carry is speech from `tts`. A skill whose instructions OpenClaw loads with its own `skills_read` tool still works as long as it needs no other file and no script, so `converting-email-templates`, for example, does not run on email turns. The text and images that OpenClaw extracts from inbound attachments still reach the agent.
- The allow list is a guard on tool calls, not a sandbox. For an agent that answers email from people you don't fully trust, also run it with exec approvals or in a sandbox, and keep the broad `MAILTRAP_API_TOKEN` out of its environment if it doesn't need the MCP server (see OpenClaw's tool permissions docs). Your notes are not private from senders on your allowlist: `MEMORY.md` and `USER.md` are part of the agent's prompt and memory and wiki search are allowed, so the agent can quote them in a reply.
- **Token scope.** A Mailtrap API token can be scoped to one Inbound folder (resource `inbound_folder`). Reading needs viewer and replying needs admin, so give the channel's `apiToken` admin on the folder that holds the inbox. A hosted inbox needs nothing else, and such a token cannot use the Send API, Sandbox, templates or other folders, which limits the damage if it leaks (it is a plain string in `openclaw.json`). A custom-domain inbox also needs admin on its sending domain to reply, and that lets the token send from that domain through the Send API, so keep it as private as any sending token. It does not limit who a reply or forward goes to, and it is no layer against prompt injection: the channel token is used only by plugin code, while the agent's tools run on the MCP server's `MAILTRAP_API_TOKEN`. The `before_tool_call` guard above is the one against that.

### Crash safety, sessions and attachments

- Every message ID is written to a durable ledger first. Before a reply is sent the item is marked `sending`; after a restart the plugin checks the inbound message's thread for an outbound reply and does not send twice. If the thread cannot be read it resends, which can in rare cases duplicate a reply but never loses one. An item left mid-turn is re-run under a fresh dispatch id (`<messageId>:retry-<n>`): OpenClaw drops a dispatch whose message id it already admitted (`skipped:duplicate`), also across a restart, and its own restart recovery finishes the interrupted turn into a delivery callback that died with the old process; the fresh id makes the re-run produce the one reply. The recovered turn may add an extra turn to the session transcript. When OpenClaw's restart recovery is still running the session, the re-run's dispatch returns with no agent run and no payloads (the turn is queued behind the recovery); the plugin does not treat that as "no reply": it retries later under a new dispatch id (60 s, doubling up to 5 min, for at most 45 min), so the one reply is sent once the session is free. These busy retries do not count against the three tries a failing turn gets; only after 45 min of a busy session is the item marked `failed`. An item is dropped as `no-reply` only when OpenClaw reports a run that finished (terminal outcome) before the dispatch returned and it produced nothing, or a queued follow-up that completed with nothing to say. If the run did not finish inline, the plugin waits up to 5 min for OpenClaw to admit the turn as a queued follow-up; if none is admitted, it is retried the same way. An admitted follow-up is never run again: the plugin waits up to 10 min for it to settle and sends what it delivered. If it does not settle in time, settles with nothing delivered and no completed run, or the account stops (a config reload or a gateway shutdown) while waiting, the item is marked `failed` (`turn-outcome-timeout`, `turn-outcome-unknown` or `turn-interrupted`); after a shutdown mid follow-up that email gets no reply. Ledger entries expire after about a week.
- One OpenClaw session per conversation. The agent id comes from OpenClaw's routing on your config, which is left untouched. The session key is always built with `per-account-channel-peer`, whatever `session.dmScope` says (the default `main` would merge email into your main session), and honours `session.identityLinks`: `agent:<agent>:mailtrap:<account>:direct:<sender>:thread:<conversation>`. A reply from the sender joins the session through `In-Reply-To`/`References` (Mailtrap also keeps the `thread_id`, unless the reply's `References` leaves out the earlier inbound message).
- Recovery matches a reply to its message by `in_reply_to`, so two messages in one thread each get their own reply. A reply too large for OpenClaw's 1 MiB store value limit is not sent and the item is marked `failed` (`reply-too-large`); the agent turn is not rerun.
- Attachments in: downloaded into OpenClaw's media store at once. Attachments out: the paths in the agent's reply (`mediaUrls`/`mediaUrl`) are attached only when their real path (symlinks and `..` resolved) is inside one of the four folders where OpenClaw's own tools save what they generate: `tool-image-generation`, `tool-music-generation`, `tool-video-generation` and `tool-speech-synthesis` in its media directory. Each file is capped by `outboundMaxMb`. The rest of the media directory does not count, because OpenClaw copies any local file the agent names in a `MEDIA:` line of its final text into it before the plugin sees the reply. This also means the agent cannot send a file back to the person who attached it. A file named in both `mediaUrls` and `mediaUrl`, or reached through two paths, is attached once; the recipient sees the name without the media store's `---<uuid>` suffix (`summary.txt`), and the content type comes from the extension (`application/octet-stream` only for an unknown one); anything else is left off and named in the reply text. The exception is an image that OpenClaw adds by itself because a Codex tool showed it to the agent (folder `tool-output-images`): it is left off without a note.

## Included skills

| Skill | Purpose |
| --- | --- |
| `authorizing-api-requests` | API tokens and request authorization |
| `converting-email-templates` | Turn HTML into Mailtrap-ready templates |
| `managing-contacts` | Contacts and lists |
| `receiving-emails` | Inbound inboxes and messages |
| `sending-emails` | Transactional and bulk sending |
| `setting-up-sending-domain` | Domain verification |
| `testing-with-sandbox` | Sandbox inboxes |
| `using-email-templates` | Sending with templates |

## Updating skills

`skills/` is a committed copy of `mailtrap-skills/skills/` at the commit pinned in `skills-source.json`. Never edit files under `skills/` by hand. If a skill is wrong, fix it upstream in `mailtrap-skills`, then:

```bash
# set "commit" in skills-source.json to the new upstream SHA
npm run skills:sync    # replaces skills/ with the pinned copy
npm run skills:check   # exits 1 if skills/ differs from the pin (CI runs this)
```

## Develop

```bash
npm install
npm run build
openclaw plugins install --link .
openclaw plugins enable mailtrap
```

Checks:

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Type-check `src/`. |
| `npm test` | Channel, manifest, skills, packaging and launcher tests. No network. |
| `npm run skills:check` | Verify `skills/` against the pin. |
| `npm run pack:verify` | Pack the tarball and check its contents and size. |
| `npm run gate` | The whole release gate, ending with the ClawHub dry run. |

## Releasing

1. Actions → **Draft OpenClaw Release** → pick `patch`, `minor` or `major`. It bumps `package.json` and `openclaw.plugin.json`, adds a `CHANGELOG.md` section and opens a release PR with a draft GitHub release.
2. Merge the release PR. The merge starts a **Release** run, which runs `npm run gate`, then waits for approval in the `release` environment.
3. Once approved, it publishes the gate's tarball to ClawHub (trusted publishing, no token) and publishes the GitHub release.

The workflow publishes the tarball, not the folder: publishing a folder runs `npm pack --ignore-scripts`, which skips `prepack` and ships no `dist/`.

## License

MIT. See [LICENSE](LICENSE).
