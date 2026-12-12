import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, type Draft, type UserState } from "../src/state/user-state";
import { userState } from "../src/state/user-state-client";

// Step 11, prompt 6: an alarm clears a draft nobody has touched for 24 hours.
// The alarm wakes the object even if no request reaches it; these tests run
// it on demand with runDurableObjectAlarm instead of waiting a day.

const HOUR = 3_600_000;
const unique = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const fresh = () => userState({ orgId: `org${unique()}`, userId: `user${unique()}` });
const change = { product: "Copper wire 2.5mm (90m coil)", quantity: 2, replace: false };

/** Make the stored draft look `hoursAgo` old, and make sure an alarm is set. */
async function age(stub: DurableObjectStub<UserState>, hoursAgo: number): Promise<void> {
  await runInDurableObject(stub, async (_: UserState, state) => {
    const draft = state.storage.kv.get<Draft>("draft")!;
    state.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - hoursAgo * HOUR });
    await state.storage.setAlarm(Date.now() + HOUR);
  });
}

const stored = (stub: DurableObjectStub<UserState>) =>
  runInDurableObject(stub, async (_: UserState, state) => ({
    keys: [...state.storage.kv.list()].map(([key]) => key).sort(),
    alarm: await state.storage.getAlarm(),
  }));

describe("the draft's alarm", () => {
  it("is set 24 hours after every change to the draft", async () => {
    const { stub, owner } = fresh();
    const first = await stub.addToDraft(owner, change);
    expect(first.ok && first.draft).toBeTruthy();
    const afterFirst = await stored(stub);
    expect(afterFirst.alarm).toBe((first as { draft: Draft }).draft.updatedAt + DRAFT_TTL_MS);

    const second = (await stub.addToDraft(owner, change, Date.now() + 1000)) as { ok: true; draft: Draft };
    expect((await stored(stub)).alarm).toBe(second.draft.updatedAt + DRAFT_TTL_MS); // moved, not added
  });

  it("deletes a draft untouched for 24 hours, and then everything the object holds", async () => {
    const { stub, owner } = fresh();
    await stub.addToDraft(owner, change);
    await age(stub, 25);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // Nothing is left: not the draft, not the owner record, not the alarm.
    expect(await stored(stub)).toEqual({ keys: [], alarm: null });
    // The next request simply starts again with an empty draft.
    expect(await stub.getDraft(owner)).toEqual({ ok: true, draft: null });
  });

  it("keeps a draft changed since the alarm was set, and sets a new alarm for it", async () => {
    const { stub, owner } = fresh();
    await stub.addToDraft(owner, change);
    await age(stub, 23);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const draft = ((await stub.getDraft(owner)) as { draft: Draft }).draft;
    expect(draft.lines).toEqual([{ product: change.product, quantity: 2 }]);
    expect((await stored(stub)).alarm).toBe(draft.updatedAt + DRAFT_TTL_MS);
  });

  it("keeps recent rate-limit times (and so the owner) when it deletes an old draft", async () => {
    const { stub, owner } = fresh();
    await stub.addToDraft(owner, change);
    await stub.hitWriteLimit(owner, 20, 60_000);
    await age(stub, 30);
    await runDurableObjectAlarm(stub);
    expect((await stored(stub)).keys).toEqual(["owner", "writes"]);
    expect(await stub.getDraft(owner)).toEqual({ ok: true, draft: null });
  });

  it("is removed when the draft is cleared or submitted, since there is nothing left to clean", async () => {
    const { stub, owner } = fresh();
    await stub.addToDraft(owner, change);
    await stub.clearDraft(owner);
    expect((await stored(stub)).alarm).toBeNull();

    const added = (await stub.addToDraft(owner, change)) as { draft: Draft };
    await stub.finishSubmit(owner, added.draft.draftId);
    expect((await stored(stub)).alarm).toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(false); // no alarm to run
  });

  it("never shows, extends or submits an expired draft, even before a late alarm has run", async () => {
    const { stub, owner } = fresh();
    await stub.addToDraft(owner, change);
    await age(stub, 24);
    expect(await stub.getDraft(owner)).toEqual({ ok: true, draft: null });

    // Adding to an expired draft starts a NEW one (new draftId, quantity 2 not 4)
    // rather than reviving the old one, so submit can never save it.
    const old = (await stub.addToDraft(owner, change)) as { draft: Draft };
    await age(stub, 24);
    const next = (await stub.addToDraft(owner, change)) as { draft: Draft };
    expect(next.draft.draftId).not.toBe(old.draft.draftId);
    expect(next.draft.lines).toEqual([{ product: change.product, quantity: 2 }]);
  });
});
