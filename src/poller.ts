import type { Ledger, SeenMessage } from "./ledger.js";
import { EPOCH_CURSOR } from "./ledger.js";
import { httpStatus } from "./http-status.js";
import type { InboundApi, Logger, MessagesPage } from "./types.js";

const MAX_PAGES = 50;

export interface PollResult {
  /** True on the very first poll of an account, which only sets the cursor. */
  initialized: boolean;
  enqueued: number;
}

/**
 * One pass over the inbox. The list is newest first, so a pass
 * pages back until it reaches the cursor message or anything received before
 * it, enqueues everything newer (the ledger de-duplicates), and only then
 * moves the cursor. A crash between the two leaves the cursor behind, which
 * re-enqueues nothing new. Message ids are treated as opaque; recency is the
 * list order and `received_at`.
 *
 * A pass reads at most MAX_PAGES pages. When that is not enough, the cursor
 * stays and records a backlog: the newest message read and the gaps of unread
 * mail, each with the page to resume from. Every pass first reads the new mail
 * at the top down to the newest message read, then spends the pages left on
 * the gaps, and the cursor moves to the newest message once no gap is left.
 * So no message is skipped, new mail is not held up by the backlog, and the
 * cursor never ends up older than mail that was already answered.
 *
 * On the first ever pass the cursor is set to the newest message, and every
 * message on that first page is recorded as ignored, so the channel never
 * replies to mail that was already there.
 */
export async function pollOnce(
  api: InboundApi,
  inboxId: number,
  ledger: Ledger,
  source: "poll" | "webhook" = "poll",
  log?: Logger
): Promise<PollResult> {
  const cursor = await ledger.getCursor();
  if (cursor === undefined) {
    const first = await api.listMessages(inboxId);
    for (const m of first.data) await ledger.enqueueIgnored(m.id, "before-first-start");
    const newest = first.data[0];
    await ledger.setCursor(newest ? { id: newest.id, receivedAt: newest.received_at } : EPOCH_CURSOR);
    log?.info("mailtrap: first start, cursor set; existing mail is ignored", { ignored: first.data.length });
    return { initialized: true, enqueued: 0 };
  }

  const readUntil: SeenMessage = cursor.backlog?.newest ?? cursor;
  const top = await scan(api, inboxId, readUntil, undefined, MAX_PAGES);
  const newest = top.fresh[0] ?? cursor.backlog?.newest;
  const gaps = [...(top.reached || !top.lastId ? [] : [{ lastId: top.lastId, until: readUntil }]), ...(cursor.backlog?.gaps ?? [])];

  let pagesLeft = MAX_PAGES - top.pages;
  const fresh = [...top.fresh];
  const unread: typeof gaps = [];
  for (const gap of gaps) {
    if (pagesLeft === 0) {
      unread.push(gap);
      continue;
    }
    const read = await readGap(api, inboxId, gap, pagesLeft, log);
    pagesLeft -= read.pages;
    fresh.push(...read.fresh);
    if (!read.reached && read.lastId) unread.push({ lastId: read.lastId, until: gap.until });
  }

  let enqueued = 0;
  for (const m of fresh.reverse()) {
    if (await ledger.enqueue(m.id, source)) enqueued++;
  }

  if (unread.length > 0 && newest) {
    await ledger.setCursor({ id: cursor.id, receivedAt: cursor.receivedAt, backlog: { newest: { id: newest.id, receivedAt: newest.receivedAt }, gaps: unread } });
    log?.warn("mailtrap: more new mail than one poll scans; the next poll continues with older pages", { pages: MAX_PAGES, scanned: fresh.length, gaps: unread.length });
  } else if (newest) {
    await ledger.setCursor({ id: newest.id, receivedAt: newest.receivedAt });
  }
  return { initialized: false, enqueued };
}

interface Scan {
  fresh: SeenMessage[]; // newest first
  lastId: string | undefined;
  reached: boolean;
  pages: number;
}

/** Pages back from the page after `from` (the newest page when unset) until it reaches `until` or the end of the list. */
async function scan(api: InboundApi, inboxId: number, until: SeenMessage, from: string | undefined, maxPages: number): Promise<Scan> {
  const untilTime = Date.parse(until.receivedAt);
  const fresh: SeenMessage[] = [];
  let lastId = from;
  for (let page = 1; page <= maxPages; page++) {
    const res: MessagesPage = await api.listMessages(inboxId, lastId);
    for (const m of res.data) {
      if (m.id === until.id || Date.parse(m.received_at) < untilTime) return { fresh, lastId, reached: true, pages: page };
      fresh.push({ id: m.id, receivedAt: m.received_at });
    }
    if (res.data.length === 0 || !res.last_id) return { fresh, lastId, reached: true, pages: page };
    lastId = res.last_id;
  }
  return { fresh, lastId, reached: false, pages: maxPages };
}

async function readGap(api: InboundApi, inboxId: number, gap: { lastId: string; until: SeenMessage }, maxPages: number, log?: Logger): Promise<Scan> {
  try {
    return await scan(api, inboxId, gap.until, gap.lastId, maxPages);
  } catch (err) {
    if (httpStatus(err) !== 400) throw err;
    log?.warn("mailtrap: the saved page position was refused; reading the inbox again from the newest message");
    return scan(api, inboxId, gap.until, undefined, maxPages);
  }
}
