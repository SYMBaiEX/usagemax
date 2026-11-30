import assert from "node:assert/strict";
import test from "node:test";
import { cursorUsage, devinUsage, windsurfUsage } from "./provider-usage.js";

const range = { since: "2026-11-01", until: "2026-11-02" };
const devinEnv = { DEVIN_API_KEY: "devin-fixture-key", DEVIN_ORG_ID: "org-fixture" };
const seconds = (date) => Date.parse(date) / 1000;

test("Devin session reports paginate and keep ACUs, overage spend, and missing spend distinct", async () => {
  const session = (id, date, acus, usd) => ({ session_id: id, created_at: seconds(date), acus_consumed: acus, on_demand_usage: usd, title: "private session title" });
  const first = session("one", "2026-11-01T00:00:00Z", 1.25, 0);
  let requests = 0;
  const fetchImpl = async (url, request) => {
    requests += 1;
    assert.equal(`${url.origin}${url.pathname}`, "https://api.devin.ai/v3/organizations/org-fixture/sessions");
    assert.equal(request.headers.authorization, "Bearer devin-fixture-key");
    assert.equal(request.redirect, "error");
    assert.equal(url.searchParams.get("created_after"), String(seconds("2026-11-01T00:00:00Z") - 1));
    assert.equal(url.searchParams.get("created_before"), String(seconds("2026-11-03T00:00:00Z")));
    if (requests === 1) return Response.json({ items: [first], has_next_page: true, end_cursor: "next" });
    assert.equal(url.searchParams.get("after"), "next");
    return Response.json({ items: [first, session("two", "2026-11-01T01:00:00Z", 2, 0.5),
      session("three", "2026-11-02T23:59:59Z", 0.5), session("four", "2026-11-03T00:00:00Z", 1)], has_next_page: false });
  };
  const report = await devinUsage(range, { env: devinEnv, fetchImpl });
  assert.equal(requests, 2);
  assert.equal(report.totalAcus, 3.75);
  assert.equal(report.onDemandUsd, 0.5);
  assert.equal(report.sessions, 3);
  assert.deepEqual(report.days, [
    { day: "2026-11-01", sessions: 2, acus: 3.25, onDemandUsd: 0.5, sessionsWithOnDemandUsd: 2 },
    { day: "2026-11-02", sessions: 1, acus: 0.5, onDemandUsd: null, sessionsWithOnDemandUsd: 0 },
  ]);
});

test("Devin Enterprise consumption preserves billing days and product availability", async () => {
  const fetchImpl = async (url) => {
    assert.equal(url.pathname, "/v3/organizations/org-explicit/consumption/daily");
    assert.equal(url.searchParams.get("time_after"), String(seconds("2026-11-01T08:00:00Z")));
    assert.equal(url.searchParams.get("time_before"), String(seconds("2026-11-03T08:00:00Z")));
    return Response.json({ total_acus: 8, consumption_by_date: [
      { date: seconds("2026-11-02T08:00:00Z"), acus: 3.5, acus_by_product: { devin: 1, automation: null, cascade: 0.5, terminal: 0, review: 2 } },
      { date: seconds("2026-11-03T08:00:00Z"), acus: 4.5, acus_by_product: { devin: 4.5, cascade: 0, terminal: 0 } },
    ] });
  };
  const report = await devinUsage({ ...range, org: "org-explicit", daily: true }, { env: devinEnv, fetchImpl });
  assert.equal(report.totalAcus, 3.5);
  assert.equal(report.timezone, "UTC-08:00");
  assert.deepEqual(report.days, [{ day: "2026-11-02", acus: 3.5, devin: 1, automation: null, cascade: 0.5, terminal: 0, review: 2 }]);
});

test("Cursor groups paged usage events and keeps charges for requests without token data", async () => {
  const fetchImpl = async (url, request) => {
    assert.equal(url, "https://api.cursor.com/teams/filtered-usage-events");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, `Basic ${Buffer.from("team-fixture-key:").toString("base64")}`);
    const body = JSON.parse(request.body);
    assert.equal(body.startDate, Date.parse("2026-11-01T00:00:00Z"));
    assert.equal(body.endDate, Date.parse("2026-11-03T00:00:00Z") - 1);
    assert.equal(body.email, "member@example.com");
    const usage = { inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3, cacheReadTokens: 4, totalCents: 42 };
    const event = { timestamp: String(body.endDate), userEmail: "member@example.com" };
    const usageEvents = body.page === 1 ? [{ ...event, tokenUsage: usage, chargedCents: 3.25 }] : [{ ...event, chargedCents: 1 }];
    return Response.json({ usageEvents, pagination: { currentPage: body.page, hasNextPage: body.page === 1 } });
  };
  const report = await cursorUsage({ ...range, email: "member@example.com" }, { env: { CURSOR_API_KEY: "team-fixture-key" }, fetchImpl });
  assert.equal(report.totalTokens, 10);
  assert.equal(report.events, 2);
  assert.equal(report.eventsWithTokens, 1);
  assert.equal(report.chargedCents, 4.25);
  assert.doesNotMatch(JSON.stringify(report), /member@example.com|team-fixture-key/);
});

test("Windsurf preserves each billing strategy's usage units", async () => {
  for (const [strategy, consumption, tokens, totals] of [
    ["ACU", { billed_acus: 4.5 }, undefined, { acus: 4.5 }],
    ["CREDITS", { prompt_credits: 5, flex_credits: 2 }, undefined, { promptCredits: 5, flexCredits: 2 }],
    ["DOLLARS", {}, { input_tokens: 10, output_tokens: 5, cache_read_tokens: 20, cache_write_tokens: 1 },
      { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 1, totalTokens: 36 }],
  ]) {
    const fetchImpl = async (url, request) => {
      assert.equal(`${url.origin}${url.pathname}`, "https://server.codeium.com/api/v2beta/analytics/consumption");
      assert.equal(url.searchParams.get("product"), "agent");
      assert.equal(url.searchParams.get("granularity"), "daily");
      assert.equal(url.searchParams.get("start_date"), range.since);
      assert.equal(url.searchParams.get("end_date"), range.until);
      assert.equal(request.headers.authorization, "Bearer windsurf-fixture-key");
      const next = url.searchParams.get("page_cursor");
      if (next === null) return Response.json({ data: [], pagination: { next_page_cursor: "next" }, metadata: { billing_strategy: strategy } });
      assert.equal(next, "next");
      return Response.json({ data: [{ timestamp: range.until, consumption: { message_count: 5, user_message_count: null, ...consumption }, tokens }],
        pagination: { next_page_cursor: null }, metadata: { billing_strategy: strategy, team_id: "private-team" } });
    };
    const report = await windsurfUsage(range, { env: { WINDSURF_API_KEY: "windsurf-fixture-key" }, fetchImpl });
    assert.equal(report.billingStrategy, strategy);
    assert.equal(report.days[0].userMessages, null);
    assert.deepEqual(report.totals, totals);
    assert.doesNotMatch(JSON.stringify(report), /private-team|windsurf-fixture-key/);
  }
});

test("reports reject invalid dates, API errors, and pagination loops without exposing upstream data", async () => {
  await assert.rejects(devinUsage({ since: "2026-02-30" }, { env: devinEnv }), /valid YYYY-MM-DD/);
  await assert.rejects(devinUsage(range, { env: devinEnv, fetchImpl: async () => new Response("devin-fixture-key", { status: 403 }) }),
    { message: "Devin usage request failed (HTTP 403). Check account access and API credential permissions." });
  await assert.rejects(devinUsage(range, { env: devinEnv, fetchImpl: async () => Response.json({ items: [], has_next_page: true, end_cursor: "same" }) }),
    /unexpected usage response/);
});
