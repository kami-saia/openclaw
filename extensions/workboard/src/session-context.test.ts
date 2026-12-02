import { describe, expect, it } from "vitest";
import { createLedgerSessionContext, LEDGER_BOARD_ID, ledgerOwnerKey } from "./session-context.js";
import { toolsByName } from "./test/interaction-fixtures.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

const ME = "agent:main:dashboard:me";
const OTHER = "agent:main:dashboard:other";

async function ledgerStore(requireDoneProof = true) {
  const store = createWorkboardSqliteTestStore();
  await store.upsertBoard({
    id: LEDGER_BOARD_ID,
    name: "Ledger",
    orchestration: { requireDoneProof },
  });
  return store;
}

describe("ledger done-proof gate", () => {
  it("rejects move to done without proof and accepts complete with proof", async () => {
    const store = await ledgerStore();
    const card = await store.create({ title: "Ship it", boardId: LEDGER_BOARD_ID, tenant: ME });
    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(/requires proof/);
    await expect(store.update(card.id, { status: "done" })).rejects.toThrow(/requires proof/);
    const tools = toolsByName(
      createWorkboardTools({ store, context: { sessionKey: ME, agentId: "main" } }),
    );
    const claimed = (await tools.get("workboard_claim")!.execute("c", { id: card.id })) as {
      details: { token: string };
    };
    const done = (await tools.get("workboard_complete")!.execute("d", {
      id: card.id,
      token: claimed.details.token,
      summary: "shipped",
      proof: { status: "passed", label: "commit", command: "git log -1" },
    })) as { details: { card: { status: string; metadata: { proof: unknown[] } } } };
    expect(done.details.card.status).toBe("done");
    expect(done.details.card.metadata.proof).toHaveLength(1);
  });

  it("lets the tenant complete its unclaimed card, and rejects hollow or create-time done", async () => {
    const store = await ledgerStore();
    const tools = toolsByName(
      createWorkboardTools({ store, context: { sessionKey: ME, agentId: "main" } }),
    );
    const card = await store.create({ title: "Owned", boardId: LEDGER_BOARD_ID, tenant: ME });
    await expect(
      tools.get("workboard_complete")!.execute("e", { id: card.id, summary: "x", proof: {} }),
    ).rejects.toThrow(/requires proof/);
    await expect(
      tools.get("workboard_complete")!.execute("f", {
        id: card.id,
        proof: { status: "failed", command: "pnpm test" },
      }),
    ).rejects.toThrow(/requires proof/);
    const done = (await tools.get("workboard_complete")!.execute("d", {
      id: card.id,
      proof: { status: "passed", note: "Damon: looks good" },
    })) as { details: { card: { status: string } } };
    expect(done.details.card.status).toBe("done");

    await expect(
      store.create({ title: "Born done", boardId: LEDGER_BOARD_ID, status: "done" }),
    ).rejects.toThrow(/requires proof/);
    const theirs = await store.create({ title: "Theirs", boardId: LEDGER_BOARD_ID, tenant: OTHER });
    await expect(
      tools.get("workboard_complete")!.execute("o", {
        id: theirs.id,
        proof: { status: "passed", note: "x" },
      }),
    ).rejects.toThrow(/must be claimed/);
  });

  it("lets a cron run complete its job's unclaimed card", async () => {
    const store = await ledgerStore();
    const cron = "agent:main:cron:job1";
    const tools = toolsByName(
      createWorkboardTools({ store, context: { sessionKey: `${cron}:run:r1`, agentId: "main" } }),
    );
    const card = await store.create({ title: "Cron card", boardId: LEDGER_BOARD_ID, tenant: cron });
    const done = (await tools.get("workboard_complete")!.execute("c", {
      id: card.id,
      proof: { status: "passed", note: "checked" },
    })) as { details: { card: { status: string } } };
    expect(done.details.card.status).toBe("done");
  });

  it("keeps a decomposed parent open on proof-gated boards", async () => {
    const store = await ledgerStore();
    const parent = await store.create({ title: "Parent", boardId: LEDGER_BOARD_ID, tenant: ME });
    const result = await store.decompose(parent.id, { children: [{ title: "Child" }] });
    expect(result.parent.status).not.toBe("done");
  });

  it("leaves boards without the setting unaffected", async () => {
    const store = await ledgerStore(false);
    const card = await store.create({ title: "Free", boardId: LEDGER_BOARD_ID });
    expect((await store.move(card.id, "done", undefined)).status).toBe("done");
  });

  it("claims by session key, not agent id", async () => {
    const store = await ledgerStore();
    const card = await store.create({ title: "Mine", boardId: LEDGER_BOARD_ID });
    const tools = toolsByName(
      createWorkboardTools({ store, context: { sessionKey: ME, agentId: "main" } }),
    );
    await tools.get("workboard_claim")!.execute("c", { id: card.id });
    const claimed = await store.requireCardByIdOrPrefix(card.id);
    expect(claimed.metadata?.claim?.ownerId).toBe(ME);
  });

  it("updates tenant and sourceUrl through workboard_update", async () => {
    const store = await ledgerStore();
    const card = await store.create({ title: "Move me", boardId: LEDGER_BOARD_ID });
    const tools = toolsByName(createWorkboardTools({ store, context: { sessionKey: ME } }));
    await tools
      .get("workboard_update")!
      .execute("u", { id: card.id, tenant: ME, sourceUrl: "msg-1" });
    const updated = await store.requireCardByIdOrPrefix(card.id);
    expect(updated.metadata?.automation?.tenant).toBe(ME);
    expect(updated.sourceUrl).toBe("msg-1");
  });
});

describe("ledger session context", () => {
  it("skips non-participants and maps cron runs to their job key", async () => {
    expect(ledgerOwnerKey("agent:main:subagent:abc")).toBeUndefined();
    expect(ledgerOwnerKey("agent:main:cron:job1:run:r1")).toBe("agent:main:cron:job1");
    expect(ledgerOwnerKey(ME)).toBe(ME);
    const bare = createWorkboardSqliteTestStore();
    expect(await createLedgerSessionContext(bare).buildTurnContext(ME)).toBeUndefined();
    const store = await ledgerStore();
    const context = createLedgerSessionContext(store);
    expect(await context.buildTurnContext("agent:main:subagent:abc")).toBeUndefined();
    expect((await context.buildTurnContext(ME))?.context).toBeUndefined();
    const cron = "agent:main:cron:job1";
    await store.create({ title: "Cron owned", boardId: LEDGER_BOARD_ID, tenant: cron });
    expect((await context.buildTurnContext(`${cron}:run:r1`))?.context).toContain("Cron owned");
  });

  it("lists only this session's open cards and links replies to owned root cards", async () => {
    const store = await ledgerStore();
    const mine = await store.create({
      title: "Mine open",
      boardId: LEDGER_BOARD_ID,
      tenant: ME,
      sourceUrl: "src-mine",
    });
    await store.create({
      title: "Theirs",
      boardId: LEDGER_BOARD_ID,
      tenant: OTHER,
      sourceUrl: "src-other",
    });
    const context = createLedgerSessionContext(store);

    const plain = (await context.buildTurnContext(ME))?.context;
    expect(plain).toContain("Mine open");
    expect(plain).not.toContain("Theirs");
    expect(
      (await context.buildTurnContext("agent:main:dashboard:nobody"))?.context,
    ).toBeUndefined();

    context.recordReply(ME, "src-mine");
    const reply = (await context.buildTurnContext(ME))?.context;
    expect(reply).toContain(`ledger card ${mine.id.slice(0, 8)}`);
    expect((await context.buildTurnContext(ME))?.context).not.toContain("replies to the source");

    context.recordReply(ME, "src-other");
    expect((await context.buildTurnContext(ME))?.context).not.toContain("Theirs");
  });
});
