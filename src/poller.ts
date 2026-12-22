import type { Ledger } from "./ledger.js";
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
 * A pass reads at most MAX_PAGES pages. When that is not enough to reach the
 * cursor, the cursor stays and records a backlog: the next pass resumes from
 * the last page read, and the cursor moves to the newest message only once a
 * pass reaches it, so no message between the two is skipped.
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

  const cursorTime = Date.parse(cursor.receivedAt);
  const fresh: Array<{ id: string; receivedAt: string }> = []; // newest first
  let backlog = cursor.backlog;
  let lastId = backlog?.lastId;
  let scannedAll = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    let res: MessagesPage;
    try {
      res = await api.listMessages(inboxId, lastId);
    } catch (err) {
      if (page > 0 || !backlog || httpStatus(err) !== 400) throw err;
      log?.warn("mailtrap: the saved page position was refused; reading the inbox again from the newest message");
      backlog = undefined;
      lastId = undefined;
      res = await api.listMessages(inboxId);
    }
    let reachedCursor = false;
    for (const m of res.data) {
      if (m.id === cursor.id || Date.parse(m.received_at) < cursorTime) {
        reachedCursor = true;
        break;
      }
      fresh.push({ id: m.id, receivedAt: m.received_at });
    }
    if (reachedCursor || res.data.length === 0 || !res.last_id) {
      scannedAll = true;
      break;
    }
    lastId = res.last_id;
  }
  let enqueued = 0;
  for (const m of [...fresh].reverse()) {
    if (await ledger.enqueue(m.id, source)) enqueued++;
  }

  const newest = backlog?.newest ?? fresh[0];
  if (!scannedAll && lastId && newest) {
    await ledger.setCursor({ id: cursor.id, receivedAt: cursor.receivedAt, backlog: { lastId, newest: { id: newest.id, receivedAt: newest.receivedAt } } });
    log?.warn("mailtrap: more new mail than one poll scans; the next poll continues with older pages", { pages: MAX_PAGES, scanned: fresh.length });
  } else if (newest) {
    await ledger.setCursor({ id: newest.id, receivedAt: newest.receivedAt });
  }
  return { initialized: false, enqueued };
}
