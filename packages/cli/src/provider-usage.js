import { postCollectorJson } from "./transport.js";

const DAY_MS = 86_400_000;
const DEVIN_DAY_OFFSET_MS = 8 * 3_600_000;
const MAX_PAGES = 50;

function dateMs(value, option) {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(timestamp)
    || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new Error(`${option} requires a valid YYYY-MM-DD date.`);
  }
  return timestamp;
}

function reportRange({ since, until }, now, dayOffset = 0) {
  const today = Math.floor((now - dayOffset) / DAY_MS) * DAY_MS;
  const last = until === undefined ? today : dateMs(until, "--until");
  const first = since === undefined ? last - 29 * DAY_MS : dateMs(since, "--since");
  if (first > last || last - first >= 31 * DAY_MS) {
    throw new Error("Choose a date range of 1–31 days with --since and --until.");
  }
  return {
    since: new Date(first).toISOString().slice(0, 10),
    until: new Date(last).toISOString().slice(0, 10),
    start: first + dayOffset,
    end: last + DAY_MS + dayOffset,
  };
}

function validAmount(value) {
  return Number.isFinite(value) && value >= 0;
}

function invalidResponse(provider) {
  return new Error(`${provider} returned an unexpected usage response.`);
}

async function providerJson(provider, url, options, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error(`Could not reach the ${provider} usage API.`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const hint = response.status === 429 ? " Try again later."
      : response.status === 401 || response.status === 403 ? " Check account access and API credential permissions." : "";
    throw new Error(`${provider} usage request failed (HTTP ${response.status}).${hint}`);
  }
  try {
    return await response.json();
  } catch {
    throw invalidResponse(provider);
  }
}

function pageLimit(provider) {
  return new Error(`${provider} usage exceeded the page limit. Choose a shorter date range.`);
}

function sum(rows, field) {
  return rows.reduce((total, row) => total + row[field], 0);
}

async function devinDaily(url, headers, range, fetchImpl) {
  url.searchParams.set("time_after", String(range.start / 1000));
  url.searchParams.set("time_before", String(range.end / 1000));
  const result = await providerJson("Devin", url, { headers }, fetchImpl);
  if (!Array.isArray(result?.consumption_by_date) || !validAmount(result.total_acus)) throw invalidResponse("Devin");
  const days = new Map();
  for (const row of result.consumption_by_date) {
    if (!Number.isSafeInteger(row?.date) || !validAmount(row.acus)) throw invalidResponse("Devin");
    const timestamp = row.date * 1000;
    if (timestamp < range.start || timestamp >= range.end) continue;
    const day = new Date(timestamp).toISOString().slice(0, 10);
    const products = row.acus_by_product;
    if (days.has(day) || !products || ![products.devin, products.cascade, products.terminal].every(validAmount)) {
      throw invalidResponse("Devin");
    }
    if ([products.automation, products.review].some((value) => value != null && !validAmount(value))) {
      throw invalidResponse("Devin");
    }
    days.set(day, {
      day, acus: row.acus, devin: products.devin, automation: products.automation ?? null,
      cascade: products.cascade, terminal: products.terminal, review: products.review ?? null,
    });
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

async function devinSessions(url, headers, range, fetchImpl) {
  url.searchParams.set("created_after", String(range.start / 1000 - 1));
  url.searchParams.set("created_before", String(range.end / 1000));
  url.searchParams.set("first", "200");
  const sessions = new Set();
  const cursors = new Set();
  const days = new Map();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await providerJson("Devin", url, { headers }, fetchImpl);
    if (!Array.isArray(result?.items) || typeof result.has_next_page !== "boolean") throw invalidResponse("Devin");
    for (const row of result.items) {
      if (typeof row?.session_id !== "string" || !row.session_id || !Number.isSafeInteger(row.created_at)
        || !validAmount(row.acus_consumed) || (row.on_demand_usage != null && !validAmount(row.on_demand_usage))) {
        throw invalidResponse("Devin");
      }
      const timestamp = row.created_at * 1000;
      if (timestamp < range.start || timestamp >= range.end || sessions.has(row.session_id)) continue;
      sessions.add(row.session_id);
      const day = new Date(timestamp).toISOString().slice(0, 10);
      const totals = days.get(day) ?? { day, sessions: 0, acus: 0, onDemandUsd: null, sessionsWithOnDemandUsd: 0 };
      totals.sessions += 1;
      totals.acus += row.acus_consumed;
      if (row.on_demand_usage != null) {
        totals.onDemandUsd = (totals.onDemandUsd ?? 0) + row.on_demand_usage;
        totals.sessionsWithOnDemandUsd += 1;
      }
      days.set(day, totals);
    }
    if (!result.has_next_page) return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
    if (typeof result.end_cursor !== "string" || !result.end_cursor || cursors.has(result.end_cursor)) throw invalidResponse("Devin");
    cursors.add(result.end_cursor);
    url.searchParams.set("after", result.end_cursor);
  }
  throw pageLimit("Devin");
}

export async function devinUsage(options, { env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const key = env.DEVIN_API_KEY?.trim();
  if (!key) throw new Error("Set DEVIN_API_KEY to a Devin v3 service user key or personal access token.");
  const org = options.org ?? env.DEVIN_ORG_ID;
  if (!org || !/^org-[a-zA-Z0-9_-]+$/.test(org)) throw new Error("Supply a Devin organization ID with --org or DEVIN_ORG_ID.");
  const range = reportRange(options, now, options.daily ? DEVIN_DAY_OFFSET_MS : 0);
  const url = new URL(`https://api.devin.ai/v3/organizations/${org}/${options.daily ? "consumption/daily" : "sessions"}`);
  const headers = { authorization: `Bearer ${key}`, accept: "application/json" };
  const days = await (options.daily ? devinDaily : devinSessions)(url, headers, range, fetchImpl);
  const result = {
    provider: "devin", scope: options.daily ? "organization-daily-consumption" : "organization-sessions-by-created-date",
    timezone: options.daily ? "UTC-08:00" : "UTC", since: range.since, until: range.until, totalAcus: sum(days, "acus"), days,
  };
  if (!options.daily) {
    result.sessions = sum(days, "sessions");
    result.sessionsWithOnDemandUsd = sum(days, "sessionsWithOnDemandUsd");
    result.onDemandUsd = result.sessionsWithOnDemandUsd ? sum(days, "onDemandUsd") : null;
  }
  return result;
}

export async function cursorUsage(options, { env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const key = env.CURSOR_API_KEY?.trim();
  if (!key) throw new Error("Set CURSOR_API_KEY to a Cursor Team Admin API key.");
  if (options.email !== undefined && !/^[^@\s]+@[^@\s]+$/.test(options.email)) {
    throw new Error("--email requires a Cursor team member's email address.");
  }
  const range = reportRange(options, now);
  const headers = { authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, "content-type": "application/json" };
  const days = new Map();
  const tokenFields = ["inputTokens", "outputTokens", "cacheWriteTokens", "cacheReadTokens"];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = JSON.stringify({ startDate: range.start, endDate: range.end - 1, page, pageSize: 1000,
      ...(options.email ? { email: options.email } : {}) });
    const result = await providerJson("Cursor", "https://api.cursor.com/teams/filtered-usage-events", { method: "POST", headers, body }, fetchImpl);
    const events = result?.usageEvents ?? result?.usageEventsDisplay;
    const pagination = result?.pagination;
    if (!Array.isArray(events) || pagination?.currentPage !== page || typeof pagination.hasNextPage !== "boolean") throw invalidResponse("Cursor");
    for (const event of events) {
      const timestamp = typeof event?.timestamp === "string" && /^\d+$/.test(event.timestamp) ? Number(event.timestamp) : event?.timestamp;
      if (!Number.isSafeInteger(timestamp) || timestamp < range.start || timestamp >= range.end || !validAmount(event.chargedCents)) {
        throw invalidResponse("Cursor");
      }
      const day = new Date(timestamp).toISOString().slice(0, 10);
      const totals = days.get(day) ?? { day, events: 0, eventsWithTokens: 0, chargedCents: 0,
        inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
      totals.events += 1;
      totals.chargedCents += event.chargedCents;
      if (event.tokenUsage != null) {
        totals.eventsWithTokens += 1;
        for (const field of tokenFields) {
          const value = event.tokenUsage[field];
          if (!Number.isSafeInteger(value) || value < 0) throw invalidResponse("Cursor");
          totals[field] += value;
        }
      }
      days.set(day, totals);
    }
    if (!pagination.hasNextPage) {
      const daily = [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
      return {
        provider: "cursor", scope: options.email ? "team-member" : "team", timezone: "UTC", since: range.since, until: range.until,
        events: sum(daily, "events"), eventsWithTokens: sum(daily, "eventsWithTokens"),
        chargedCents: sum(daily, "chargedCents"), totalTokens: tokenFields.reduce((total, field) => total + sum(daily, field), 0), days: daily,
      };
    }
  }
  throw pageLimit("Cursor");
}

export async function windsurfUsage(options, { env = process.env, fetchImpl = fetch, now = Date.now() } = {}) {
  const key = env.WINDSURF_API_KEY?.trim();
  if (!key) throw new Error("Set WINDSURF_API_KEY to a Windsurf Analytics Read key or a Devin Use Local Analytics API service key.");
  const range = reportRange(options, now);
  const url = new URL("https://server.codeium.com/api/v2beta/analytics/consumption");
  url.search = new URLSearchParams({ start_date: range.since, end_date: range.until, product: "agent", granularity: "daily" });
  const headers = { authorization: `Bearer ${key}`, accept: "application/json" };
  const meteredFields = {
    ACU: { acus: "billed_acus" },
    CREDITS: { promptCredits: "prompt_credits", flexCredits: "flex_credits" },
    DOLLARS: { inputTokens: "input_tokens", outputTokens: "output_tokens", cacheReadTokens: "cache_read_tokens", cacheWriteTokens: "cache_write_tokens" },
  };
  const days = new Map();
  const cursors = new Set();
  let billingStrategy;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await providerJson("Windsurf", url, { headers }, fetchImpl);
    const strategy = result?.metadata?.billing_strategy;
    if (!Array.isArray(result?.data) || !result.pagination || !Object.hasOwn(meteredFields, strategy)
      || (billingStrategy !== undefined && billingStrategy !== strategy)) throw invalidResponse("Windsurf");
    billingStrategy = strategy;
    const fields = Object.entries(meteredFields[strategy]);
    for (const row of result.data) {
      const day = row?.timestamp;
      const messages = row?.consumption?.message_count;
      const userMessages = row?.consumption?.user_message_count;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < range.since || day > range.until || days.has(day)
        || !validAmount(messages) || (userMessages != null && !validAmount(userMessages))) throw invalidResponse("Windsurf");
      const meter = strategy === "DOLLARS" ? row.tokens : row.consumption;
      if (!fields.every(([, field]) => validAmount(meter?.[field]))) throw invalidResponse("Windsurf");
      const units = Object.fromEntries(fields.map(([label, field]) => [label, meter[field]]));
      days.set(day, { day, messages, userMessages: userMessages ?? null, ...units });
    }
    const next = result.pagination.next_page_cursor;
    if (next == null) {
      const daily = [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
      const totals = Object.fromEntries(fields.map(([field]) => [field, sum(daily, field)]));
      if (strategy === "DOLLARS") totals.totalTokens = Object.values(totals).reduce((total, tokens) => total + tokens, 0);
      return { provider: "windsurf", scope: "team-agent-consumption", billingStrategy, since: range.since, until: range.until, totals, days: daily };
    }
    if (typeof next !== "string" || !next || cursors.has(next)) throw invalidResponse("Windsurf");
    cursors.add(next);
    url.searchParams.set("page_cursor", next);
  }
  throw pageLimit("Windsurf");
}

export function providerUsageUpload(result, account, observedAt) {
  const report = result.provider === "devin"
    ? (result.scope === "organization-daily-consumption" ? "devin-consumption" : "devin-sessions")
    : result.provider === "cursor" ? "cursor-team" : "windsurf-analytics";
  const days = result.days.map((row) => {
    let meters;
    if (result.provider === "devin") {
      meters = { acus: row.acus, chargeMicros: row.onDemandUsd == null ? undefined : Math.round(row.onDemandUsd * 1_000_000) };
    } else if (result.provider === "cursor") {
      meters = { chargeMicros: Math.round(row.chargedCents * 10_000),
        tokens: row.eventsWithTokens ? row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens : undefined };
    } else if (result.billingStrategy === "CREDITS") {
      meters = { promptCredits: row.promptCredits, flexCredits: row.flexCredits };
    } else if (result.billingStrategy === "ACU") {
      meters = { acus: row.acus };
    } else {
      meters = { tokens: row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens };
    }
    return { day: row.day, meters };
  });
  return { report, account, observedAt, days };
}

export async function syncProviderUsage(snapshotUrl, config, payload, fetchImpl = fetch) {
  const endpoint = new URL(snapshotUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback))
    || endpoint.username || endpoint.password || !endpoint.pathname.endsWith("/v2/usage/snapshots")) {
    throw new Error("Relink this computer to get a valid UsageMax API endpoint.");
  }
  endpoint.pathname = endpoint.pathname.replace(/\/snapshots$/, "/providers");
  endpoint.search = "";
  endpoint.hash = "";
  let response;
  try {
    response = await postCollectorJson(endpoint, config, JSON.stringify(payload), { timeout: 30_000, fetchImpl });
  } catch {
    throw new Error("The provider report could not reach UsageMax. Run the same command again to retry.");
  }
  const body = await response.json().catch(() => null);
  if (response.ok && body?.ok === true && Number.isSafeInteger(body.changed) && body.received === payload.days.length) {
    return { received: body.received, changed: body.changed };
  }
  const notes = {
    unauthorized: "Relink this computer and try again.",
    invalid_collector: "Relink this computer and try again.",
    device_identity_mismatch: "Relink this computer and try again.",
    device_id_mismatch: "Relink this computer and try again.",
    provider_feed_owned: "This account label is already in use by another workspace member.",
    provider_observation_conflict: "Repeat the provider report to fetch a new observation.",
    invalid_provider_usage: "Check the date range and your computer clock.",
  };
  const hint = typeof body?.error === "string" && Object.hasOwn(notes, body.error) ? ` ${notes[body.error]}` : "";
  throw new Error(`UsageMax did not confirm the provider upload (HTTP ${response.status}).${hint}`);
}
