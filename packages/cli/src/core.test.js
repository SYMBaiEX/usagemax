import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { batchId, buildDeltaPlan, buildSessionPlan, buildSnapshotPlan, localModelCoverage, normalizeLinkCode, scanPolicy, sourceSummary, validHttpsUrl } from "./core.js";

const report = {
  daily: [{
    agent: "codex",
    period: "2026-09-14",
    totalCost: 0.75,
    modelBreakdowns: [{
      modelName: "gpt-5.6",
      inputTokens: 100,
      outputTokens: 40,
      cacheCreationTokens: 10,
      cacheReadTokens: 50,
      cost: 0.75,
    }],
  }],
};

test("validates one-use link code and secure endpoints", () => {
  assert.equal(normalizeLinkCode("umx-abcd-efgh-jkmn-pqrs"), "UMX-ABCD-EFGH-JKMN-PQRS");
  assert.equal(normalizeLinkCode("bad-code"), null);
  assert.ok(validHttpsUrl("https://example.com/v1/link"));
  assert.equal(validHttpsUrl("http://example.com/v1/link"), null);
  assert.ok(validHttpsUrl("http://localhost:3210/v1/link", { allowLocalhost: true }));
  assert.ok(validHttpsUrl("http://[::1]:3210/v1/link", { allowLocalhost: true }));
  assert.equal(validHttpsUrl("http://[::1]:3210/v1/link"), null);
  assert.equal(validHttpsUrl("https://name:pass@example.com/v1/link"), null);
  assert.equal(validHttpsUrl("http://name@localhost:3210/v1/link", { allowLocalhost: true }), null);
});

test("creates additive, idempotent usage deltas without content fields", () => {
  const first = buildDeltaPlan(report, {}, "device-1", "ccusage@20.0.51");
  assert.equal(first.plan.length, 1);
  assert.deepEqual(first.plan[0].event, {
    eventKey: first.plan[0].event.eventKey,
    agentId: "device-1:codex",
    agentName: "codex",
    eventType: "model_request",
    source: "codex",
    provider: "openai",
    model: "gpt-5.6",
    inputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
    totalTokens: 200,
    costMicros: 750000,
    costBasis: "estimated",
    pricingSource: "ccusage / LiteLLM",
    pricingVersion: "ccusage@20.0.51",
    status: "ok",
    state: "synced",
    occurredAt: "2026-09-14T00:00:00.000Z",
    completeness: "estimated",
  });
  assert.equal("prompt" in first.plan[0].event, false);
  const snapshots = { [first.plan[0].snapshotKey]: first.plan[0].snapshot };
  assert.equal(buildDeltaPlan(report, snapshots, "device-1").plan.length, 0);
  assert.equal(batchId("device-1", first.plan.map((item) => item.event)), batchId("device-1", first.plan.map((item) => item.event)));
});

test("reports detected local sources", () => {
  assert.deepEqual(sourceSummary({ daily: [{ agent: "codex" }, { agent: "claude" }, { agent: "codex" }] }), ["claude", "codex"]);
});

test("splits ccusage unified totals into their real agents", () => {
  const unified = {
    daily: [{
      agent: "all",
      period: "2026-09-14",
      totalTokens: 350,
      agents: [
        {
          agent: "codex",
          modelBreakdowns: [{
            modelName: "gpt-5.6",
            inputTokens: 100,
            outputTokens: 40,
            cacheCreationTokens: 10,
            cacheReadTokens: 50,
            cost: 0.75,
          }],
        },
        {
          agent: "claude",
          modelBreakdowns: [{
            modelName: "claude-sonnet-4-5",
            inputTokens: 80,
            outputTokens: 20,
            cacheCreationTokens: 0,
            cacheReadTokens: 50,
            cost: 0.5,
          }],
        },
      ],
    }],
  };
  const result = buildDeltaPlan(unified, {}, "device-1");
  assert.deepEqual(sourceSummary(unified), ["claude", "codex"]);
  assert.equal(result.plan.length, 2);
  assert.deepEqual(result.plan.map((item) => item.event.source).sort(), ["claude", "codex"]);
  assert.equal(result.plan.some((item) => item.event.source === "all"), false);
});

test("preserves ccusage totals that cannot be assigned to a model bucket", () => {
  const result = buildDeltaPlan({
    daily: [{
      agent: "droid",
      period: "2026-09-14",
      totalTokens: 150,
      totalCost: 0.25,
      modelBreakdowns: [{
        modelName: "gpt-5",
        inputTokens: 60,
        outputTokens: 20,
        cacheCreationTokens: 0,
        cacheReadTokens: 20,
        cost: 0.2,
      }],
    }],
  }, {}, "device-1");
  assert.equal(result.plan.length, 2);
  assert.equal(result.plan.reduce((sum, item) => sum + item.event.totalTokens, 0), 150);
  assert.equal(result.plan.reduce((sum, item) => sum + item.event.costMicros, 0), 250_000);
  assert.equal(result.plan.find((item) => item.event.model === "unattributed")?.event.totalTokens, 50);
});

test("classifies prefixed and bracketed model providers without changing model identity", () => {
  const fixture = {
    daily: [{
      agent: "all",
      period: "2026-09-14",
      agents: [
        { agent: "pi", modelBreakdowns: [{ modelName: "[pi] gpt-5", inputTokens: 1 }] },
        { agent: "openclaw", modelBreakdowns: [{ modelName: "[openclaw] qwen3-coder", inputTokens: 1 }] },
        { agent: "opencode", modelBreakdowns: [{ modelName: "openrouter/anthropic/claude-opus-5", inputTokens: 1 }] },
        { agent: "kimi", modelBreakdowns: [{ modelName: "kimi-k2.5", inputTokens: 1 }] },
      ],
    }],
  };
  const events = buildDeltaPlan(fixture, {}, "device-1").plan.map((item) => item.event);
  assert.equal(events.find((event) => event.model === "[pi] gpt-5")?.provider, "openai");
  assert.equal(events.find((event) => event.model === "[openclaw] qwen3-coder")?.provider, "alibaba");
  assert.equal(events.find((event) => event.model.startsWith("openrouter/"))?.provider, "openrouter");
  assert.equal(events.find((event) => event.model === "kimi-k2.5")?.provider, "moonshot");
});

test("classifies provider-prefixed OpenCode model IDs while preserving exact model labels", () => {
  const models = [
    ["opencode", "openai/gpt-6.1-terra", "openai"],
    ["opencode", "anthropic/claude-haiku-5-5", "anthropic"],
    ["opencode", "google/gemini-3.8-flash-high", "google"],
    ["opencode", "openrouter/anthropic/claude-sonnet-5-5#high", "openrouter"],
    ["opencode", "opencode/gpt-6-astra", "opencode"],
    ["opencode", "local/coder-v2", "local"],
    ["openclaw", "qwen/qwen3-coder", "alibaba"],
    ["pi", "[pi] o6-mini", "openai"],
  ];
  const fixture = {
    daily: [{
      agent: "all",
      period: "2026-11-15",
      agents: models.map(([agent, modelName]) => ({
        agent,
        modelBreakdowns: [{ modelName, inputTokens: 1 }],
      })),
    }],
  };
  const events = buildDeltaPlan(fixture, {}, "device-1").plan.map((item) => item.event);
  for (const [, modelName, provider] of models) {
    const event = events.find((item) => item.model === modelName);
    assert.equal(event?.provider, provider, modelName);
  }
});

test("new provider routes retain their exact IDs, including nested model families", () => {
  const daily = [
    { agent: "pi", period: "2026-11-10", modelBreakdowns: [
      { modelName: "[pi] edge-one/anthropic/claude-next#high", inputTokens: 30 },
      { modelName: "[pi] edge-two/anthropic/claude-next#high", inputTokens: 10 },
    ] },
    { agent: "codex", period: "2026-11-10", modelBreakdowns: [
      { modelName: "custom.ai/gpt-9", inputTokens: 25 },
      { modelName: "new-vendor/unknown-v1", inputTokens: 5 },
    ] },
  ];
  const result = buildSnapshotPlan({ daily }, {}, { complete: false });
  const rows = result.partitions.flatMap(p => p.rows);
  assert.deepEqual(rows.map(r => r.provider), ["custom.ai", "new-vendor", "edge-one", "edge-two"]);
  assert.equal(rows[2].model, "[pi] edge-one/anthropic/claude-next#high");
  assert.equal(result.modelCoverage.models, 4);
  assert.equal(rows.reduce((n, row) => n + row.current.totalTokens, 0), 70);
  assert.ok(rows.every(row => row.costBasis === "unknown"));
});

test("qualified catalog aliases map only new rows and keep existing provider checkpoints", () => {
  const period = "2026-11-10";
  for (const [prefix, provider] of [["moonshotai", "moonshot"], ["togetherai", "together"], ["fireworks-ai", "fireworks"]]) {
    const modelName = prefix + "/other/model-1";
    const fixture = { daily: [{ agent: "opencode", period, modelBreakdowns: [{ modelName, inputTokens: 20 }] }] };
    const fresh = buildSnapshotPlan(fixture, {});
    assert.equal(fresh.partitions[0].rows[0].provider, provider);
    const old = { [["opencode", period, prefix, modelName].join("\u001f")]: { inputTokens: 15 } };
    const update = buildSnapshotPlan(fixture, old, { complete: false });
    assert.equal(update.partitions[0].rows.length, 1);
    assert.equal(update.partitions[0].rows[0].provider, prefix);
    assert.equal(update.partitions[0].rows[0].previous.totalTokens, 15);
  }
});

test("a new provider classification cannot duplicate an existing collector checkpoint", () => {
  const modelName = "gateway-next/gpt-6";
  const daily = [{ agent: "codex", period: "2026-11-10", modelBreakdowns: [{ modelName, inputTokens: 150 }] }];
  for (const fields of [["codex", "2026-11-10", modelName], ["codex", "2026-11-10", "openai", modelName]]) {
    const old = { [fields.join("\u001f")]: { inputTokens: 110 } };
    const update = buildSnapshotPlan({ daily }, old, { complete: false });
    const [row] = update.partitions[0].rows;
    assert.equal(update.partitions[0].rows.length, 1);
    assert.equal(row.provider, "openai");
    assert.equal(row.previous.totalTokens, 110);
    assert.equal(row.current.totalTokens, 150);
    assert.equal(Object.keys(update.nextSnapshots).length, 1);
    assert.equal(buildSnapshotPlan({ daily }, update.nextSnapshots, { complete: false }).partitions.length, 0);
    const nextDay = buildSnapshotPlan({ daily: [{ ...daily[0], period: "2026-11-11" }] }, update.nextSnapshots, { complete: false });
    assert.equal(nextDay.partitions[0].rows[0].provider, "gateway-next");
  }
});

test("local pricing gaps distinguish explicit missing rates, unclassified counts and server estimates", () => {
  const period = "2026-11-29";
  const model = { modelName: "new-vendor/next-model", inputTokens: 10, outputTokens: 5, totalTokens: 18, missingPricing: true };
  const fixture = { daily: [
    { agent: "pi", period, totalTokens: 41, modelBreakdowns: [model, model] },
    { agent: "codex", period, modelBreakdowns: [{ ...model, missingPricing: false, cost: 0.25 }] },
    { agent: "devin", period, modelBreakdowns: [{ modelName: "swe-3.2-fast", inputTokens: 100, cost: 0 }] },
  ] };
  const parsed = buildSnapshotPlan(fixture, {}, { complete: false });
  assert.deepEqual(parsed.modelCoverage, {
    models: 2, missingPricingModels: 1, missingPricingTokens: 36, unattributedTokens: 5, unclassifiedTokens: 14,
  });
  assert.deepEqual(localModelCoverage(fixture), parsed.modelCoverage);
  assert.deepEqual(parsed.missingPricingDays, [period]);
  assert.doesNotMatch(JSON.stringify(parsed.partitions), /missingPricing|modelCoverage/);
  assert.doesNotMatch(JSON.stringify(parsed.modelCoverage), /new-vendor|swe-/);
  const devin = parsed.partitions.find(p => p.source === "devin").rows[0];
  assert.equal(devin.provider, "cognition");
  assert.equal(devin.costBasis, "unknown");
  const refreshed = structuredClone(fixture);
  refreshed.daily[0].modelBreakdowns = [{ ...model, missingPricing: false, cost: 0.03 }, { ...model, missingPricing: false, cost: 0.02 }];
  const priced = buildSnapshotPlan(refreshed, parsed.nextSnapshots, { complete: false });
  assert.equal(priced.partitions.length, 1);
  const row = priced.partitions[0].rows.find(r => r.model === model.modelName);
  assert.equal(row.current.totalTokens, row.previous.totalTokens);
  assert.equal(row.current.costMicros, 50_000);
  assert.equal(row.costBasis, "estimated");
  assert.equal(priced.modelCoverage.missingPricingModels, 0);
  assert.deepEqual(priced.missingPricingDays, []);
});

test("Codex tier evidence protects a whole day and changes only the pricing version", () => {
  const options = { complete: false, pricingVersion: "ccusage@20.1.3:bundled:direct-v1" };
  const standard = { tier: "standard", inputTokens: 100, outputTokens: 40, cacheCreationTokens: 10, cacheReadTokens: 50 };
  const baseline = buildSnapshotPlan(report, {}, options);
  assert.equal(baseline.partitions[0].pricingVersion, options.pricingVersion);
  const fixture = structuredClone(report);
  const model = fixture.daily[0].modelBreakdowns[0];
  model.tierBreakdowns = [standard];
  assert.equal(buildSnapshotPlan(fixture, {}, options).partitions[0].pricingVersion, options.pricingVersion);
  for (const tiers of [
    ...["fast", "priority", "ultrafast", "flex", "unknown", "future-tier"].map(tier => [{ ...standard, tier }]),
    [standard, { tier: "fast" }], [{ ...standard, inputTokens: 99 }], [], null,
  ]) {
    model.tierBreakdowns = tiers;
    const update = buildSnapshotPlan(fixture, baseline.nextSnapshots, options);
    assert.equal(update.partitions[0].pricingVersion, options.pricingVersion + ":tier-unverified");
    assert.deepEqual(update.partitions[0].rows[0].current, baseline.partitions[0].rows[0].current);
    assert.doesNotMatch(JSON.stringify(update.partitions), /tierBreakdowns|tierUnverified|tierEvidence/);
    assert.equal(buildSnapshotPlan(fixture, update.nextSnapshots, options).partitions.length, 0);
    const skipped = buildSnapshotPlan({ daily: [] }, update.nextSnapshots, options);
    assert.deepEqual(skipped.nextSnapshots, update.nextSnapshots);
    const omitted = buildSnapshotPlan(report, skipped.nextSnapshots, options);
    assert.equal(omitted.partitions.length, 0);
    assert.deepEqual(omitted.nextSnapshots, update.nextSnapshots);
    const recovered = buildSnapshotPlan({ daily: [{ ...fixture.daily[0], modelBreakdowns: [{ ...model, tierBreakdowns: [standard] }] }] }, omitted.nextSnapshots, options);
    assert.equal(recovered.partitions[0].pricingVersion, options.pricingVersion);
    assert.deepEqual(recovered.nextSnapshots, baseline.nextSnapshots);
  }
});

test("a single tier gap affects all chunks of its Codex day only", () => {
  const modelBreakdowns = Array.from({ length: 101 }, (_, i) => ({
    modelName: "gpt-" + i, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
  }));
  modelBreakdowns[0].tierBreakdowns = [{ ...modelBreakdowns[0], tier: "standard" }];
  const daily = [
    { period: "2026-11-01", agent: "codex", modelBreakdowns },
    { period: "2026-11-01", agent: "claude", modelBreakdowns: modelBreakdowns.slice(0, 2) },
    { period: "2026-11-02", agent: "codex", modelBreakdowns: modelBreakdowns.slice(0, 1) },
  ];
  const { partitions } = buildSnapshotPlan({ daily }, {}, { pricingVersion: "ccusage@20.1.3" });
  assert.equal(partitions.length, 4);
  for (const p of partitions) {
    const protectedDay = p.source === "codex" && p.day === "2026-11-01";
    assert.equal(p.pricingVersion.endsWith(":tier-unverified"), protectedDay);
    const { source, day, complete, pricingVersion, chunkIndex, chunkCount, rows } = p;
    assert.equal(p.payloadHash, createHash("sha256").update(JSON.stringify({ source, day, complete, pricingVersion, chunkIndex, chunkCount, rows })).digest("hex"));
  }
});

test("keeps current OpenAI and Anthropic model IDs separate in deltas and snapshots", () => {
  const models = [
    ...["gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"].map((modelName) => ({ agent: "codex", modelName, provider: "openai" })),
    ...[
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-sonnet-5",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ].map((modelName) => ({ agent: "claude", modelName, provider: "anthropic" })),
  ];
  const fixture = {
    daily: [{
      agent: "all",
      period: "2026-09-22",
      agents: ["codex", "claude"].map((agent) => ({
        agent,
        modelBreakdowns: models.filter((item) => item.agent === agent).map(({ modelName }) => ({
          modelName,
          inputTokens: 11,
          outputTokens: 7,
          cacheCreationTokens: 3,
          cacheReadTokens: 5,
          cost: 0.0001,
        })),
      })),
    }],
  };

  const events = buildDeltaPlan(fixture, {}, "device-1").plan.map((item) => item.event);
  assert.deepEqual(events.map(({ model }) => model).sort(), models.map(({ modelName }) => modelName).sort());
  for (const { modelName, provider } of models) {
    assert.equal(events.find((event) => event.model === modelName)?.provider, provider, modelName);
  }

  const snapshots = buildSnapshotPlan(fixture, {}, { full: true });
  const snapshotRows = snapshots.partitions.flatMap((partition) => partition.rows);
  assert.deepEqual(snapshotRows.map(({ model }) => model).sort(), models.map(({ modelName }) => modelName).sort());
});

test("builds authoritative partitions for decreases, deletions, and provider identity", () => {
  const first = buildSnapshotPlan(report, {}, { bootstrap: true, full: true, runId: "run-1", revision: 1 });
  assert.equal(first.partitions.length, 1);
  assert.equal("snapshotKey" in first.partitions[0].rows[0], false);
  assert.equal(
    first.partitions[0].payloadHash,
    createHash("sha256").update(JSON.stringify({
      source: first.partitions[0].source,
      day: first.partitions[0].day,
      complete: first.partitions[0].complete,
      pricingVersion: first.partitions[0].pricingVersion,
      chunkIndex: 0,
      chunkCount: 1,
      rows: first.partitions[0].rows,
    })).digest("hex"),
  );
  const previous = first.nextSnapshots;
  const changed = structuredClone(report);
  changed.daily[0].modelBreakdowns[0].inputTokens = 80;
  changed.daily[0].modelBreakdowns[0].cost = 0.5;
  const second = buildSnapshotPlan(changed, previous, { full: true, runId: "run-2", revision: 2 });
  assert.equal(second.regressions.length, 1);
  assert.deepEqual(second.regressionDetails, [{ source: "codex", day: "2026-09-14", provider: "openai", model: "gpt-5.6" }]);
  const corrected = second.partitions[0].rows.find((row) => row.model === "gpt-5.6");
  assert.equal(corrected.previous.inputTokens, 100);
  assert.equal(corrected.current.inputTokens, 80);
  assert.equal(corrected.provider, "openai");

  const removed = buildSnapshotPlan({ daily: [] }, previous, { full: true, runId: "run-3", revision: 3 });
  assert.equal(removed.partitions.length, 1);
  assert.equal(removed.partitions[0].rows[0].current.totalTokens, 0);
});

test("daily snapshot timestamps never land later in the current UTC day", () => {
  const morning = Date.parse("2026-09-15T04:00:00.000Z");
  const fixture = structuredClone(report);
  fixture.daily[0].period = "2026-09-15";
  const { partitions } = buildSnapshotPlan(fixture, {}, { revision: morning });
  assert.ok(partitions[0].rows.length > 0);
  for (const row of partitions[0].rows) {
    assert.equal(row.lastUsedAt, Date.parse("2026-09-15T00:00:00.000Z"));
    assert.ok(row.lastUsedAt <= morning);
  }
});

test("combines split session bounds once without leaking identity or depending on report order", () => {
  const part = metadata => ({ agent: "codex", period: "sensitive-path", metadata });
  const first = "2026-09-14T11:00:00.000Z";
  const last = "2026-09-15T02:00:00.000Z";
  const session = [part({ firstActivity: first }), part({ lastActivity: last }), part({ firstActivity: last, lastActivity: first }), part({})];
  const merged = buildSessionPlan({ session }, "device-1");
  assert.equal(merged.length, 1);
  assert.equal(merged[0].firstActivityAt, Date.parse(first));
  assert.equal(merged[0].lastActivityAt, Date.parse(last));
  assert.deepEqual(buildSessionPlan({ session: session.reverse() }, "device-1"), merged);
  assert.doesNotMatch(JSON.stringify(merged), /sensitive-path/);
});

test("uploads only opaque session identities", () => {
  const sessions = buildSessionPlan({ session: [{ agent: "codex", period: "/private/project/session.jsonl", metadata: { lastActivity: "2026-09-14T12:00:00.000Z" } }] }, "device-1");
  assert.equal(sessions.length, 1);
  assert.match(sessions[0].sessionKey, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(sessions).includes("/private/project"), false);
});

test("incomplete missing sources and explicit zeros cannot erase checkpoints", () => {
  const first = buildSnapshotPlan(report, {}, { full: true });
  for (const fixture of [{ daily: [] }, { daily: [{ agent: "codex", period: "2026-09-14", modelBreakdowns: [{ modelName: "gpt-5.6", inputTokens: 0 }] }] }]) {
    const next = buildSnapshotPlan(fixture, first.nextSnapshots, { complete: false, full: true });
    assert.deepEqual(next.nextSnapshots, first.nextSnapshots);
    for (const partition of next.partitions) {
      assert.equal(partition.complete, false);
      for (const row of partition.rows) assert.deepEqual(row.current, row.previous);
    }
  }
});

test("incomplete per-dimension regression retains whole vector through resume and recovery", () => {
  const first = buildSnapshotPlan(report, {}, { full: true });
  const partial = structuredClone(report);
  partial.daily[0].modelBreakdowns[0].inputTokens = 99;
  partial.daily[0].modelBreakdowns[0].outputTokens = 1000;
  const second = buildSnapshotPlan(partial, first.nextSnapshots, { complete: false, full: true });
  assert.equal(second.regressions.length, 1);
  assert.deepEqual(second.nextSnapshots, first.nextSnapshots);
  assert.deepEqual(second.partitions[0].rows[0].current, second.partitions[0].rows[0].previous);
  const recovered = buildSnapshotPlan(report, second.nextSnapshots, { complete: false });
  assert.equal(recovered.partitions.length, 0);
  const corrected = buildSnapshotPlan(partial, second.nextSnapshots, { complete: true });
  assert.equal(corrected.partitions[0].rows[0].current.inputTokens, 99);
});

test("a lower price preserves prior cost without suppressing newly observed tokens", () => {
  const first = buildSnapshotPlan(report, {});
  const cheaper = structuredClone(report);
  cheaper.daily[0].modelBreakdowns[0].inputTokens += 20;
  cheaper.daily[0].modelBreakdowns[0].cost = 0;
  cheaper.daily[0].totalCost = 0;
  const next = buildSnapshotPlan(cheaper, first.nextSnapshots, { complete: false });
  const [row] = next.partitions[0].rows;
  assert.equal(row.current.inputTokens, row.previous.inputTokens + 20);
  assert.equal(row.current.costMicros, row.previous.costMicros);
  assert.equal(row.costBasis, "estimated");
  const [unpriced] = buildSnapshotPlan(cheaper, {}).partitions[0].rows;
  assert.equal(unpriced.costBasis, "unknown");
});

test("incremental scan preserves old checkpoints for subsequent authoritative deletion", () => {
  const full = structuredClone(report);
  full.daily.push({ ...structuredClone(report.daily[0]), period: "2026-09-15" });
  const first = buildSnapshotPlan(full, {}, { full: true });
  const today = { daily: [full.daily[1]] };
  const incremental = buildSnapshotPlan(today, first.nextSnapshots);
  assert.deepEqual(incremental.nextSnapshots, first.nextSnapshots);
  const later = buildSnapshotPlan(today, incremental.nextSnapshots, { full: true });
  assert.equal(later.partitions.find((p) => p.day === "2026-09-14").rows[0].current.totalTokens, 0);
  assert.equal(Object.keys(later.nextSnapshots).length, 1);
});

test("fewer verified Devin request IDs preserve the prior count without hiding new tokens", () => {
  const report = (inputTokens, requests) => ({ daily: [{
    agent: "devin", period: "2026-11-29", modelBreakdowns: [{ modelName: "swe-2.1", inputTokens, requests }],
  }] });
  const { nextSnapshots } = buildSnapshotPlan(report(50, 2), {}, { complete: false });
  const key = Object.keys(nextSnapshots)[0];
  for (const requests of [undefined, 0, 1]) {
    const updated = buildSnapshotPlan(report(110, requests), nextSnapshots, { complete: false });
    assert.equal(updated.nextSnapshots[key].requests, 2);
    assert.equal(updated.nextSnapshots[key].totalTokens, 110);
    assert.deepEqual(updated.partitions[0].rows[0].current, updated.nextSnapshots[key]);
    assert.deepEqual(updated.regressions, [key]);
    assert.equal(buildSnapshotPlan(report(110, requests), updated.nextSnapshots, { complete: false }).partitions.length, 0);
  }
  assert.deepEqual(buildSnapshotPlan(report(10, 1), nextSnapshots, { complete: false }).nextSnapshots, nextSnapshots);
  assert.equal(buildSnapshotPlan(report(110, 1), nextSnapshots, { complete: true }).nextSnapshots[key].requests, 1);
});

test("every independent counter regression protects its checkpoint vector", () => {
  const first = buildSnapshotPlan(report, {}, { full: true });
  const key = Object.keys(first.nextSnapshots)[0];
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "unclassifiedTokens", "costMicros", "requests", "errors"]) {
    const prior = structuredClone(first.nextSnapshots);
    prior[key][field] += 10;
    if (field.endsWith("Tokens")) prior[key].totalTokens += 10;
    const next = buildSnapshotPlan(report, prior, { complete: false, full: true });
    assert.deepEqual(next.nextSnapshots[key], prior[key], field);
    assert.deepEqual(next.partitions[0].rows.find((r) => r.model === "gpt-5.6").current, prior[key], field);
  }
});

test("large partitions have ordered bounded chunks and stable receipts", () => {
  const fixture = { daily: [{ agent: "codex", period: "2026-09-15", modelBreakdowns: Array.from({ length: 201 }, (_, i) => ({ modelName: `gpt-${i}`, inputTokens: 1 })) }] };
  const opts = { full: true, runId: "fixed-run", revision: 123 };
  const first = buildSnapshotPlan(fixture, {}, opts);
  assert.deepEqual(first, buildSnapshotPlan(fixture, {}, opts));
  assert.deepEqual(first.partitions.map((p) => p.rows.length), [100, 100, 1]);
  assert.deepEqual(first.partitions.map((p) => p.chunkIndex), [0, 1, 2]);
  assert.equal(new Set(first.partitions.map((p) => p.partitionId)).size, 3);
  assert.equal(new Set(first.partitions.flatMap((p) => p.rows.map((r) => r.model))).size, 201);
  for (const p of first.partitions) {
    assert.equal(p.chunkCount, 3);
    const { source, day, complete, pricingVersion, chunkIndex, chunkCount, rows } = p;
    assert.equal(p.payloadHash, createHash("sha256").update(JSON.stringify({ source, day, complete, pricingVersion, chunkIndex, chunkCount, rows })).digest("hex"));
  }
});

test("repeated partial scans can no-op without bootstrapping or claiming deletion authority", () => {
  const config = { snapshotProtocolVersion: 2, sourceInventoryVersion: 3, knownSources: ["codex"], lastFullSyncAt: "2026-09-15T00:00:00Z", lastReconciledDay: "2026-09-15", lastSyncComplete: false, lastScanSucceeded: true, lastCoverage: "partial", sourceFingerprint: "same" };
  const inventory = { sources: ["codex"], complete: true, errors: 0, truncated: false, fingerprint: "same" };
  const options = { today: "2026-09-15", now: Date.parse("2026-09-15T01:00:00Z"), inventoryVersion: 3 };
  assert.deepEqual(scanPolicy(config, inventory, options), { bootstrap: false, full: false, skip: true, inventoryStable: true });
  assert.equal(config.lastCoverage, "partial");
  for (const change of [{ lastScanSucceeded: false }, { sourceFingerprint: "changed" }, { lastReconciledDay: "2026-09-14" }, { pendingSync: { runId: "pending" } }]) {
    const policy = scanPolicy({ ...config, ...change }, inventory, options);
    assert.equal(policy.skip, false);
    assert.equal(policy.bootstrap, false);
    assert.equal(policy.full, false);
  }
  for (const change of [{ complete: false }, { errors: 1 }, { truncated: true }]) {
    assert.equal(scanPolicy(config, { ...inventory, ...change }, options).skip, false);
  }
  for (const change of [{ requestedFull: true }, { requestedArchives: true }, { now: Date.parse("2026-09-23T00:00:00Z") }, { inventoryVersion: 4 }]) {
    const policy = scanPolicy(config, inventory, { ...options, ...change });
    assert.equal(policy.full, true);
    assert.equal(policy.skip, false);
  }
  assert.equal(scanPolicy({ ...config, snapshotProtocolVersion: 1 }, inventory, options).bootstrap, true);
  assert.equal(scanPolicy(config, { ...inventory, sources: ["codex", "claude"] }, options).full, true);
  assert.equal(scanPolicy(config, inventory, { ...options, inventoryVersion: 4 }).full, true);
  const pricingVersion = "ccusage@20.0.51:live-with-bundled-fallback";
  assert.equal(scanPolicy(config, inventory, { ...options, pricingVersion }).full, true);
  assert.equal(scanPolicy({ ...config, lastPricingVersion: pricingVersion }, inventory, { ...options, pricingVersion }).skip, true);
});
