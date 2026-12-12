import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const day = new Date().toISOString().slice(0, 10);
const month = day.slice(0, 7);
const page = { cursor: null, numItems: 20 };
const fields = {
  provider: "anthropic",
  account: "research",
  day,
  currency: "USD",
  amountMicros: 3_500_000,
  kind: "usage" as const,
  basis: "billed" as const,
  note: "Manual bill",
};
const budget = {
  name: "Monthly cap",
  limitMicros: 5_000_000,
  currency: "USD",
  source: "ledger" as const,
  basis: "billed" as const,
  thresholdPercent: 80,
  enabled: true,
};

async function owner(t: ReturnType<typeof convexTest>, name = "finances") {
  const subject = `user_${name}`;
  const issuer = "https://api.workos.com/";
  const session = t.withIdentity({ subject, issuer, tokenIdentifier: `${issuer}|${subject}` });
  await session.mutation(api.account.ensureProfile, { handle: name });
  return session;
}

test("manual correction preserves allocation and identity while moving rollups and clearing an invoice", async () => {
  const t = convexTest(schema, modules);
  const session = await owner(t);
  const projectId = await session.mutation(api.workspaces.saveProject, {
    name: "Research", key: "research", costCenter: "r", archived: false,
  });
  const entry = { ...fields, externalKey: "bill-1", model: "model-1", person: "Alex", invoiceId: "invoice" };
  await session.mutation(api.finance.record, { entries: [entry], createOnly: true });
  const args = { startDay: day, endDay: day, paginationOpts: page };
  const [prior] = (await session.query(api.finance.entries, args)).page;
  const entryId = prior._id;
  await session.mutation(api.finance.allocate, { entryId, projectId });
  expect(await session.mutation(api.finance.record, {
    entries: [entry], createOnly: true,
  })).toMatchObject({ changed: 0 });
  await expect(session.mutation(api.finance.record, {
    entries: [{ ...entry, currency: "EUR" }], createOnly: true,
  })).rejects.toThrow("LEDGER_ID_IN_USE");
  await expect(session.mutation(api.finance.record, {
    entries: [{ ...entry, externalKey: " " }],
  })).rejects.toThrow("INVALID_ENTRY");

  const [allocated] = (await session.query(api.finance.entries, args)).page;
  const correction = {
    entryId, expectedUpdatedAt: allocated.updatedAt,
    fields: { ...fields, currency: "EUR", amountMicros: 1_000_000 },
  };
  await expect(session.mutation(api.finance.correct, {
    ...correction, expectedUpdatedAt: prior.updatedAt,
  })).rejects.toThrow("LEDGER_ENTRY_CHANGED");
  const other = await owner(t, "elsewhere");
  await expect(other.mutation(api.finance.correct, correction)).rejects.toThrow("MANUAL_ENTRY_NOT_FOUND");
  expect(await session.mutation(api.finance.correct, correction)).toEqual({ id: entryId, replay: false });
  const [corrected] = (await session.query(api.finance.entries, args)).page;
  expect(corrected).toMatchObject({
    ...correction.fields, _id: entryId, externalKey: "manual:bill-1", projectId, model: "model-1", person: "Alex",
  });
  expect(corrected.invoiceId).toBeUndefined();
  const summary = await session.query(api.finance.summary, { month });
  expect(summary.totals).toMatchObject([{ entries: 1, currency: "EUR", amountMicros: 1_000_000 }]);
  await expect(session.mutation(api.finance.correct, correction)).rejects.toThrow("LEDGER_ENTRY_CHANGED");
  await t.run(ctx => ctx.db.patch(entryId, { source: "provider" }));
  await expect(session.mutation(api.finance.correct, {
    ...correction, expectedUpdatedAt: corrected.updatedAt,
  })).rejects.toThrow("MANUAL_ENTRY_NOT_FOUND");
});

test("paused or edited budgets never report evidence from a previous currency or cost source", async () => {
  const t = convexTest(schema, modules);
  const session = await owner(t);
  await session.mutation(api.finance.record, { entries: [{ ...fields, externalKey: "bill-2" }] });
  const id = await session.mutation(api.budgets.save, budget);
  const read = () => t.run(ctx => ctx.db.get(id));
  expect(await read()).toMatchObject({ observedMicros: fields.amountMicros, lastEvaluatedMonth: month });
  await session.mutation(api.budgets.save, { ...budget, id, currency: "EUR", enabled: false });
  expect((await read())?.observedMicros).toBeUndefined();
  expect((await read())?.lastEvaluatedMonth).toBeUndefined();
  await session.mutation(api.budgets.save, { ...budget, id, currency: "EUR" });
  expect((await read())?.observedMicros).toBeUndefined();
  await session.mutation(api.budgets.save, { ...budget, id });
  expect((await read())?.observedMicros).toBe(fields.amountMicros);
  await session.mutation(api.budgets.save, { ...budget, id, source: "tracked", basis: "estimated" });
  expect((await read())?.observedMicros).toBeUndefined();
});

test("tracked budgets distinguish unpriced tokens from reported zero even with multiple thresholds", async () => {
  const t = convexTest(schema, modules);
  const session = await owner(t);
  const total = await t.run(async ctx => {
    const profile = (await ctx.db.query("profiles").unique())!;
    return ctx.db.insert("profileDailyTotals", {
      workspaceId: profile.workspaceId, profileId: profile._id, day, totalTokens: 10, outputTokens: 10,
      costMicros: 0, costBasis: "unknown", sessions: 0, requests: 0, errors: 0, updatedAt: Date.now(),
    });
  });
  for (const thresholdPercent of [50, 90])
    await session.mutation(api.budgets.save, { ...budget, source: "tracked", basis: "estimated", thresholdPercent });
  const costs = async () => (await session.query(api.budgets.list, {})).map(row => row.observedMicros);
  expect(await costs()).toEqual([undefined, undefined]);
  await t.run(ctx => ctx.db.patch(total, { costBasis: "reported" }));
  await t.mutation(internal.budgets.evaluateAll, {});
  expect(await costs()).toEqual([0, 0]);
  await t.run(ctx => ctx.db.patch(total, { costMicros: fields.amountMicros }));
  await t.mutation(internal.budgets.evaluateAll, {});
  await t.mutation(internal.budgets.evaluateAll, {});
  expect(await costs()).toEqual([fields.amountMicros, fields.amountMicros]);
  const notices = await t.run(ctx => ctx.db.query("notifications").take(5));
  expect(notices.filter(row => row.kind === "budget")).toHaveLength(1);
});

test("clearing a draft measurement removes obsolete baseline, observed amount and result evidence", async () => {
  const t = convexTest(schema, modules);
  const session = await owner(t);
  const proposal = {
    title: "Cache", description: "Cache results", evidence: "Invoice", currency: "EUR", potentialMicros: 100,
  };
  const id = await session.mutation(api.savings.save, { ...proposal, state: "proposed" });
  await session.mutation(api.savings.save, {
    ...proposal, id, state: "measuring", baseline: "Before", observedMicros: 0, resultEvidence: "After",
  });
  await session.mutation(api.savings.save, { ...proposal, id, state: "measuring" });
  const [row] = (await session.query(api.savings.list, { paginationOpts: page })).page;
  expect(row.baseline).toBeUndefined();
  expect(row.observedMicros).toBeUndefined();
  expect(row.resultEvidence).toBeUndefined();
  await expect(session.mutation(api.savings.save, {
    ...proposal, id, state: "verified",
  })).rejects.toThrow("MEASUREMENT_AND_BASELINE_REQUIRED");
});
