import { describe, expect, it, vi } from "vitest";
import { pollOnce } from "../src/poller.js";
import { bodyText } from "../src/processor.js";
import { silentLogger } from "../src/types.js";
import { makeMessage, memoryOpenStore } from "./helpers/memory.js";
import { makeHarness } from "./helpers/harness.js";

describe("polling and the ledger", () => {
  it("sets the cursor to the newest message on first start and never replies to old mail", async () => {
    const h = makeHarness();
    h.api.add(makeMessage());
    h.api.add(makeMessage());
    const r = await pollOnce(h.api, 1001, h.ledger);
    expect(r).toEqual({ initialized: true, enqueued: 0 });
    await h.runtime.drain();
    expect(h.api.replies).toHaveLength(0);
    expect(h.turns).toHaveLength(0);
    expect(await h.ledger.inStates("dropped")).toHaveLength(2);
  });

  it("never answers old mail even when it shares the newest message's timestamp", async () => {
    const h = makeHarness();
    const a = h.api.add(makeMessage({ received_at: "2026-11-09T12:00:00.000Z" }));
    const b = h.api.add(makeMessage({ received_at: "2026-11-09T12:00:00.000Z" }));
    await pollOnce(h.api, 1001, h.ledger);
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(0);
    expect((await h.ledger.get(a.id))?.reason).toBe("before-first-start");
    expect((await h.ledger.get(b.id))?.reason).toBe("before-first-start");
  });

  it("starts from an empty inbox with cursor 0 so the first message is new", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    expect(await h.ledger.getCursor()).toEqual({ id: "", receivedAt: "1970-01-01T00:00:00.000Z" });
    h.api.add(makeMessage());
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(1);
  });

  it("enqueues only messages newer than the cursor, across pages, oldest first", async () => {
    const h = makeHarness();
    h.api.pageSize = 2;
    h.api.add(makeMessage());
    await pollOnce(h.api, 1001, h.ledger);
    const fresh = [makeMessage(), makeMessage(), makeMessage(), makeMessage(), makeMessage()].map((m) => h.api.add(m));
    const r = await pollOnce(h.api, 1001, h.ledger);
    expect(r.enqueued).toBe(5);
    const queued = await h.ledger.inStates("queued");
    expect(queued.map((i) => i.id)).toEqual(fresh.map((m) => m.id));
    expect((await h.ledger.getCursor())?.id).toBe(fresh[4]!.id);
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(0);
  });

  it("picks up mail beyond one poll's 50 pages, and new mail, on the next poll instead of skipping it", async () => {
    const h = makeHarness();
    h.api.pageSize = 1;
    const old = h.api.add(makeMessage());
    await pollOnce(h.api, 1001, h.ledger);
    const backlog = Array.from({ length: 52 }, () => h.api.add(makeMessage()));
    const log = { ...silentLogger, warn: vi.fn() };

    expect((await pollOnce(h.api, 1001, h.ledger, "poll", log)).enqueued).toBe(50);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("the next poll continues"), expect.objectContaining({ pages: 50 }));
    expect((await h.ledger.getCursor())?.id).toBe(old.id);

    const arrivedMeanwhile = h.api.add(makeMessage());
    log.warn.mockClear();
    expect((await pollOnce(h.api, 1001, h.ledger, "poll", log)).enqueued).toBe(3);
    expect(log.warn).not.toHaveBeenCalled();
    expect(await h.ledger.getCursor()).toEqual({ id: arrivedMeanwhile.id, receivedAt: arrivedMeanwhile.received_at });

    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(0);
    const queued = new Set((await h.ledger.inStates("queued")).map((i) => i.id));
    for (const m of [...backlog, arrivedMeanwhile]) expect(queued.has(m.id)).toBe(true);
    expect(queued.has(old.id)).toBe(false);
  });

  it("keeps the newest message of a backlog that takes more than two polls", async () => {
    const h = makeHarness();
    h.api.pageSize = 1;
    await pollOnce(h.api, 1001, h.ledger);
    const backlog = Array.from({ length: 120 }, () => h.api.add(makeMessage()));

    await pollOnce(h.api, 1001, h.ledger);
    await pollOnce(h.api, 1001, h.ledger);
    expect((await h.ledger.getCursor())?.backlog?.newest.id).toBe(backlog[119]!.id);

    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(21);
    expect(await h.ledger.getCursor()).toEqual({ id: backlog[119]!.id, receivedAt: backlog[119]!.received_at });
    expect(await h.ledger.inStates("queued")).toHaveLength(120);
  });

  it("repeats a backlog poll whose cursor write was lost without enqueuing twice", async () => {
    const h = makeHarness();
    h.api.pageSize = 1;
    await pollOnce(h.api, 1001, h.ledger);
    const backlog = Array.from({ length: 120 }, () => h.api.add(makeMessage()));
    await pollOnce(h.api, 1001, h.ledger);
    const beforeCrash = await h.ledger.getCursor();

    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(49);
    await h.ledger.setCursor(beforeCrash!);
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(0);
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(21);
    expect((await h.ledger.getCursor())?.id).toBe(backlog[119]!.id);
  });

  it("reads the inbox again from the top when Mailtrap refuses the saved page position", async () => {
    const h = makeHarness();
    h.api.pageSize = 1;
    await pollOnce(h.api, 1001, h.ledger);
    const backlog = Array.from({ length: 52 }, () => h.api.add(makeMessage()));
    await pollOnce(h.api, 1001, h.ledger);
    const list = h.api.listMessages.bind(h.api);
    let refused = false;
    vi.spyOn(h.api, "listMessages").mockImplementation(async (inbox, lastId) => {
      if (lastId && !refused) {
        refused = true;
        throw Object.assign(new Error("bad cursor"), { statusCode: 400 });
      }
      return list(inbox, lastId);
    });
    const log = { ...silentLogger, warn: vi.fn() };

    expect((await pollOnce(h.api, 1001, h.ledger, "poll", log)).enqueued).toBe(0);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("page position was refused"));
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(2);
    expect(await h.ledger.getCursor()).toEqual({ id: backlog[51]!.id, receivedAt: backlog[51]!.received_at });
  });

  it("does not answer webhook mail again after its ledger row expired during a backlog", async () => {
    const h = makeHarness();
    h.api.pageSize = 1;
    await pollOnce(h.api, 1001, h.ledger);
    Array.from({ length: 120 }, () => h.api.add(makeMessage()));
    await pollOnce(h.api, 1001, h.ledger);
    const viaWebhook = h.api.add(makeMessage());
    await h.ledger.enqueue(viaWebhook.id, "webhook");

    await pollOnce(h.api, 1001, h.ledger);
    for (const [ns, store] of h.openStore.stores) if (ns.startsWith("items-")) store.data.delete(`m:${viaWebhook.id}`);
    while ((await h.ledger.getCursor())?.backlog) await pollOnce(h.api, 1001, h.ledger);

    expect((await h.ledger.getCursor())?.id).toBe(viaWebhook.id);
    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(0);
    expect(await h.ledger.get(viaWebhook.id)).toBeUndefined();
  });

  it("reads a second flood that arrives during a backlog without skipping either", async () => {
    const h = makeHarness();
    h.api.pageSize = 1;
    await pollOnce(h.api, 1001, h.ledger);
    const first = Array.from({ length: 52 }, () => h.api.add(makeMessage()));
    await pollOnce(h.api, 1001, h.ledger);
    const second = Array.from({ length: 51 }, () => h.api.add(makeMessage()));

    expect((await pollOnce(h.api, 1001, h.ledger)).enqueued).toBe(50);
    const backlog = (await h.ledger.getCursor())?.backlog;
    expect(backlog?.newest.id).toBe(second[50]!.id);
    expect(backlog?.gaps).toHaveLength(2);

    for (let i = 0; i < 5 && (await h.ledger.getCursor())?.backlog; i++) await pollOnce(h.api, 1001, h.ledger);
    const queued = new Set((await h.ledger.inStates("queued")).map((m) => m.id));
    for (const m of [...first, ...second]) expect(queued.has(m.id)).toBe(true);
    expect(await h.ledger.getCursor()).toEqual({ id: second[50]!.id, receivedAt: second[50]!.received_at });
  });

  it("does not enqueue an id twice and leaves a cursor behind a crash harmless", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage());
    await h.ledger.enqueue(m.id, "webhook"); // webhook got there first
    const r = await pollOnce(h.api, 1001, h.ledger);
    expect(r.enqueued).toBe(0);
    expect((await h.ledger.get(m.id))?.source).toBe("webhook");
  });
});

describe("poll -> ledger -> agent turn -> reply", () => {
  it("answers a new message from an allowed sender in the same conversation", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage({ text_body: "Ping" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();

    expect(h.turns).toHaveLength(1);
    expect(h.turns[0]).toMatchObject({ messageId: m.id, conversationKey: m.id, sender: { email: "alex@example.test", name: "Alex Example" }, body: "Ping" });
    expect(h.api.replies).toHaveLength(1);
    expect(h.api.replies[0]!.messageId).toBe(m.id);
    expect(h.api.replies[0]!.params).toEqual({ to: [{ email: "alex@example.test" }], text: "echo: Ping" }); // hosted inbox: no `from`
    const item = await h.ledger.get(m.id);
    expect(item).toMatchObject({ state: "done", sentMessageIds: ["00000000-0000-4000-8000-000000000001"] });
  });

  it("marks the item `sending` before it calls reply", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage());
    let stateDuringReply: string | undefined;
    h.api.replyImpl = async () => {
      stateDuringReply = (await h.ledger.get(m.id))?.state;
      return { message_ids: ["u1"] };
    };
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(stateDuringReply).toBe("sending");
  });

  it("never replies twice to the same message", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    h.api.add(makeMessage());
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.api.replies).toHaveLength(1);
  });

  it("stays silent when the agent returns nothing", async () => {
    const h = makeHarness({ runAgentTurn: async () => null });
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage());
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.api.replies).toHaveLength(0);
    expect(await h.ledger.get(m.id)).toMatchObject({ state: "dropped", reason: "no-reply" });
  });

  it("never replies to its own address (loop guard)", async () => {
    const h = makeHarness({ allowFrom: ["agent-test@inbound-mailtrap.io"] });
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage({ from: "agent-test@inbound-mailtrap.io" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.api.replies).toHaveLength(0);
    expect((await h.ledger.get(m.id))?.reason).toBe("own-address");
  });

  it("gives up on a message it can't fetch after the fetch attempt cap", async () => {
    let clock = Date.UTC(2026, 10, 9, 12, 0);
    const h = makeHarness({ now: () => clock });
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage());
    h.api.getMessageImpl = async () => {
      throw new Error("boom");
    };
    await pollOnce(h.api, 1001, h.ledger);
    for (let i = 0; i < 8; i++) {
      await h.runtime.drain();
      clock += 31 * 60_000;
    }
    expect(await h.ledger.get(m.id)).toMatchObject({ state: "dropped", reason: "fetch-failed", attempts: 8 });
  });
});

describe("bodyText", () => {
  it("decodes an escaped entity once: &amp;lt; is the text &lt;, not a <", () => {
    const body = (html_body: string) => bodyText(makeMessage({ text_body: null, html_body }));
    expect(body("<p>&amp;lt;b&amp;gt; &amp;quot;x&amp;quot; &amp;#39;y&amp;#39; a&amp;nbsp;b</p>")).toBe("&lt;b&gt; &quot;x&quot; &#39;y&#39; a&nbsp;b");
    expect(body("<p>Tom &amp; Ann &lt;3</p>")).toBe("Tom & Ann <3");
  });
});

describe("sessions", () => {
  it("joins a follow-up that references a reply we sent, even though Mailtrap gives it a new thread_id", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    const first = h.api.add(makeMessage({ thread_id: "T1" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    const sentUuid = (await h.ledger.get(first.id))!.sentMessageIds![0]!;

    const followUp = h.api.add(
      makeMessage({ thread_id: "T2-new", in_reply_to: `<${sentUuid}@inbound-mailtrap.io>`, references: [`<${sentUuid}@inbound-mailtrap.io>`] })
    );
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.turns[1]!.conversationKey).toBe(first.id);
    expect((await h.ledger.get(followUp.id))?.conversationKey).toBe(first.id);
  });

  it("joins by thread_id when a message in a known thread has no usable references", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    const first = h.api.add(makeMessage({ thread_id: "T1" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    h.api.add(makeMessage({ thread_id: "T1" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.turns[1]!.conversationKey).toBe(first.id);
  });

  it("starts a new session for an unrelated message", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    h.api.add(makeMessage());
    const second = makeMessage();
    h.api.add(second);
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.turns[1]!.conversationKey).toBe(second.id);
  });

  it("keeps accounts apart: the same references in another account's ledger join nothing", async () => {
    const openStore = memoryOpenStore();
    const a = makeHarness({ openStore });
    const b = makeHarness({ openStore, accountId: "other" });
    await pollOnce(a.api, 1001, a.ledger);
    await pollOnce(b.api, 1001, b.ledger);
    const first = a.api.add(makeMessage());
    await pollOnce(a.api, 1001, a.ledger);
    await a.runtime.drain();
    const m = b.api.add(makeMessage({ in_reply_to: first.rfc_message_id, references: [first.rfc_message_id!] }));
    await pollOnce(b.api, 1001, b.ledger);
    await b.runtime.drain();
    expect(b.turns[0]!.conversationKey).toBe(m.id);
  });
});

describe("AccountRuntime", () => {
  it("polls on start, drains, reschedules, and stops when aborted", async () => {
    const h = makeHarness();
    h.api.add(makeMessage()); // old mail
    const ac = new AbortController();
    await h.runtime.start(ac.signal);
    expect(await h.ledger.getCursor()).not.toBeUndefined();
    ac.abort();
    await h.runtime.stop();
    const callsAfterStop = h.api.calls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(h.api.calls.length).toBe(callsAfterStop);
  });
});

describe("reply identity", () => {
  it("replies to the checked From address, not to a different Reply-To", async () => {
    const h = makeHarness();
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage({ reply_to: "Someone Else <else@other.test>" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.api.replies.map((r) => [r.messageId, r.params.to])).toEqual([[m.id, [{ email: "alex@example.test" }]]]);
  });

  it("sends the configured from on a custom-domain inbox, and records both candidate Message-IDs for session joining", async () => {
    const h = makeHarness({ customFrom: "agent@mail.example.test" });
    await pollOnce(h.api, 1001, h.ledger);
    const first = h.api.add(makeMessage());
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect(h.api.replies[0]!.params.from).toEqual({ email: "agent@mail.example.test" });
    const uuid = (await h.ledger.get(first.id))!.sentMessageIds![0]!;
    const follow = h.api.add(makeMessage({ in_reply_to: `<${uuid}@mail.example.test>`, references: [`<${uuid}@mail.example.test>`] }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect((await h.ledger.get(follow.id))?.conversationKey).toBe(first.id);
  });

  it("drops mail from its own custom-domain from address", async () => {
    const h = makeHarness({ customFrom: "agent@mail.example.test", allowFrom: ["agent@mail.example.test"] });
    await pollOnce(h.api, 1001, h.ledger);
    const m = h.api.add(makeMessage({ from: "agent@mail.example.test" }));
    await pollOnce(h.api, 1001, h.ledger);
    await h.runtime.drain();
    expect((await h.ledger.get(m.id))?.reason).toBe("own-address");
  });
});
