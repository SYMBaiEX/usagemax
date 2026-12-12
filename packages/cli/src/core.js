import { createHash } from "node:crypto";

const MAX_SAFE_COUNTER = 1_000_000_000_000;
const MAX_SAFE_COST_MICROS = 1_000_000_000_000_000;
const QUALIFIED_PROVIDER_ALIASES = new Map([
  ["moonshotai", "moonshot"], ["fireworks-ai", "fireworks"], ["togetherai", "together"],
]);
const MODEL_PROVIDER_PREFIXES = new Map([
  ["openrouter", "openrouter"], ["openai", "openai"], ["anthropic", "anthropic"], ["opencode", "opencode"],
  ["azure", "azure-openai"], ["azure-openai", "azure-openai"], ["aws", "aws-bedrock"], ["bedrock", "aws-bedrock"],
  ["amazon-bedrock", "aws-bedrock"], ["google", "google"], ["google-vertex", "google"], ["google-vertex-ai", "google"],
  ["google-vertex-anthropic", "google"], ["vertex", "google"], ["vertex_ai", "google"],
  ["xai", "xai"], ["deepseek", "deepseek"], ["moonshot", "moonshot"], ["kimi", "moonshot"],
  ["alibaba", "alibaba"], ["qwen", "alibaba"], ["zai", "zai"], ["z.ai", "zai"], ["glm", "zai"],
  ["mistral", "mistral"], ["codestral", "mistral"], ["meta", "meta"], ["meta-llama", "meta"], ["llama", "meta"],
  ["minimax", "minimax"], ["cohere", "cohere"], ["groq", "groq"], ["cerebras", "cerebras"],
  ["together", "together"], ["fireworks", "fireworks"], ["perplexity", "perplexity"], ["nvidia", "nvidia"],
  ["ollama", "ollama"], ["lmstudio", "lmstudio"], ["vllm", "vllm"],
]);

function number(value, maximum = MAX_SAFE_COUNTER) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(maximum, Math.max(0, Math.round(value)))
    : 0;
}

function moneyMicros(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(MAX_SAFE_COST_MICROS, Math.max(0, Math.round(value * 1_000_000)))
    : 0;
}

function text(value, fallback, maximum = 120) {
  if (typeof value !== "string") return fallback;
  const clean = value.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, maximum);
  return clean || fallback;
}

function providerFor(model, source, legacy = false) {
  const displayName = model.toLowerCase().replace(/^\[[^\]]+\]\s*/, "");
  const name = displayName.replace(/^api[-_:]/, "").split("#", 1)[0];
  const parts = name.split("/").filter(Boolean);
  const prefixProvider = MODEL_PROVIDER_PREFIXES.get(parts[0]);
  if (prefixProvider) return prefixProvider;
  if (!legacy && parts.length > 1 && QUALIFIED_PROVIDER_ALIASES.has(parts[0])) return QUALIFIED_PROVIDER_ALIASES.get(parts[0]);
  // OpenCode IDs are provider/model references. Preserve custom providers too,
  // so newly added catalog entries do not get collapsed into "opencode".
  if (source === "opencode" && parts.length > 1) return parts[0];
  // Other adapters can also emit qualified IDs. The route takes precedence
  // over the model family, e.g. a new gateway serving a Claude model.
  if (!legacy && /^[a-z0-9][a-z0-9._-]{0,59}\/[^/]/.test(name)) return parts[0];
  const modelId = parts.at(-1) || name;
  if (source === "devin" && /^swe-\d/.test(modelId)) return "cognition";
  if (modelId.includes("claude")) return "anthropic";
  if (/^(?:gpt(?:-|$)|o\d(?:[-._]|$)|codex(?:-|$))/.test(modelId) || modelId.includes("openai")) return "openai";
  if (modelId.includes("gemini")) return "google";
  if (modelId.includes("grok")) return "xai";
  if (modelId.includes("deepseek")) return "deepseek";
  if (modelId.includes("kimi") || modelId.includes("moonshot")) return "moonshot";
  if (modelId.includes("qwen")) return "alibaba";
  if (modelId.includes("glm") || modelId.includes("zai") || modelId.includes("z.ai")) return "zai";
  if (modelId.includes("mistral") || modelId.includes("codestral")) return "mistral";
  if (modelId.includes("llama") || modelId.includes("meta/")) return "meta";
  if (modelId.includes("minimax")) return "minimax";
  if (modelId.includes("command-r") || modelId.includes("cohere")) return "cohere";
  return source;
}

const snapshotCounterFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "unclassifiedTokens",
  "totalTokens",
  "costMicros",
  "requests",
  "errors",
];

function snapshotCounters(value = {}) {
  const inputTokens = number(value.inputTokens);
  const outputTokens = number(value.outputTokens);
  const cacheReadTokens = number(value.cacheReadTokens);
  const cacheWriteTokens = number(value.cacheWriteTokens);
  const reasoningTokens = number(value.reasoningTokens);
  const suppliedTotal = number(value.totalTokens);
  const classified = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
  const unclassifiedTokens = value.unclassifiedTokens === undefined
    ? Math.max(0, suppliedTotal - classified)
    : number(value.unclassifiedTokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    unclassifiedTokens,
    totalTokens: classified + unclassifiedTokens,
    costMicros: number(value.costMicros, MAX_SAFE_COST_MICROS),
    requests: number(value.requests),
    errors: number(value.errors),
  };
}

function sameCounters(left, right) {
  return snapshotCounterFields.every((field) => left[field] === right[field]);
}

function snapshotKey(source, period, provider, model) {
  return `${source}\u001f${period}\u001f${provider}\u001f${model}`;
}

function readSnapshotKey(key) {
  const parts = String(key).split("\u001f");
  if (parts.length === 4) return { source: parts[0], period: parts[1], provider: parts[2], model: parts[3] };
  if (parts.length === 3) return { source: parts[0], period: parts[1], provider: providerFor(parts[2], parts[0], true), model: parts[2] };
  return null;
}

export function normalizedSnapshotRows(report, priorRows) {
  const rows = new Map();
  for (const row of currentRows(report)) {
    let provider = providerFor(row.model, row.source);
    let key = snapshotKey(row.source, row.period, provider, row.model);
    // Incomplete scans cannot retire a previous identity. Keep the previous
    // provider for this exact source/day/label to avoid adding its tokens twice.
    if (priorRows && row.model.includes("/") && !priorRows.has(key)) {
      const oldProvider = providerFor(row.model, row.source, true);
      const oldKey = snapshotKey(row.source, row.period, oldProvider, row.model);
      if (priorRows.has(oldKey)) {
        provider = oldProvider;
        key = oldKey;
      }
    }
    const current = snapshotCounters({ ...row.current, requests: row.requests });
    const existing = rows.get(key);
    if (existing) {
      for (const field of snapshotCounterFields) existing.current[field] += current[field];
      existing.missingPricingTokens += row.missingPricingTokens ?? 0;
      if (existing.tierEvidence !== row.tierEvidence) existing.tierEvidence = "unverified";
    } else {
      rows.set(key, {
        key,
        source: row.source,
        period: row.period,
        provider,
        model: row.model,
        tierEvidence: row.tierEvidence,
        missingPricingTokens: row.missingPricingTokens ?? 0,
        current,
      });
    }
  }
  return rows;
}

function summarizeModels(rows) {
  const models = new Set();
  const gaps = new Set();
  const days = new Set();
  let missingPricingTokens = 0;
  let unattributedTokens = 0;
  let unclassifiedTokens = 0;
  for (const row of rows.values()) {
    const identity = row.provider + "\u001f" + row.model;
    unclassifiedTokens += row.current.unclassifiedTokens;
    if (["mixed", "unknown", "unattributed"].includes(row.model)) {
      unattributedTokens += row.current.totalTokens;
      continue;
    }
    models.add(identity);
    // A zero estimate alone is not evidence that ccusage lacks a rate.
    // Devin's local counters, for instance, are priced on the server.
    if (row.missingPricingTokens > 0) {
      gaps.add(identity);
      days.add(row.period);
      missingPricingTokens += row.missingPricingTokens;
    }
  }
  return {
    modelCoverage: {
      models: models.size, missingPricingModels: gaps.size, missingPricingTokens,
      unattributedTokens, unclassifiedTokens,
    },
    missingPricingDays: [...days].sort(),
  };
}

export function localModelCoverage(report) {
  return summarizeModels(normalizedSnapshotRows(report)).modelCoverage;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeLinkCode(value) {
  const compact = text(value, "", 64).toUpperCase().replace(/\s+/g, "-");
  return /^UMX-[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}$/.test(compact) ? compact : null;
}

export function validHttpsUrl(value, { allowLocalhost = false } = {}) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === "https:") return url.toString();
    if (allowLocalhost && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return url.toString();
    }
  } catch {}
  return null;
}

// ccusage records tier tokens separately from its model cost. Only a complete
// standard breakdown supports applying a standard comparison to that model.
function codexTierEvidence(model) {
  const tiers = model.tierBreakdowns;
  if (tiers === undefined) return undefined;
  if (!Array.isArray(tiers) || tiers.length !== 1 || tiers[0]?.tier !== "standard") return "unverified";
  const fields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"];
  const matches = fields.every(field => Number.isSafeInteger(tiers[0][field])
    && tiers[0][field] >= 0 && tiers[0][field] === model[field]);
  if (!matches || (model.totalTokens !== undefined
    && model.totalTokens !== fields.reduce((sum, field) => sum + model[field], 0))) return "unverified";
  return "standard";
}

function currentRows(report) {
  if (!report || typeof report !== "object" || !Array.isArray(report.daily)) {
    throw new Error("ccusage returned an unsupported report shape");
  }
  const rows = [];
  for (const rawRow of report.daily) {
    if (!rawRow || typeof rawRow !== "object") continue;
    const period = text(rawRow.period, "", 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(period)) continue;
    const agentRows = Array.isArray(rawRow.agents) && rawRow.agents.length ? rawRow.agents : [rawRow];
    for (const rawAgent of agentRows) {
      if (!rawAgent || typeof rawAgent !== "object") continue;
      const source = text(rawAgent.agent, "unknown", 60).toLowerCase();
      const breakdowns = Array.isArray(rawAgent.modelBreakdowns) && rawAgent.modelBreakdowns.length
        ? rawAgent.modelBreakdowns
        : [{
            modelName: Array.isArray(rawAgent.modelsUsed) && rawAgent.modelsUsed.length === 1 ? rawAgent.modelsUsed[0] : "mixed",
            inputTokens: rawAgent.inputTokens,
            outputTokens: rawAgent.outputTokens,
            cacheCreationTokens: rawAgent.cacheCreationTokens,
            cacheReadTokens: rawAgent.cacheReadTokens,
            cost: rawAgent.totalCost,
            missingPricing: rawAgent.missingPricing,
            tierBreakdowns: rawAgent.tierBreakdowns,
          }];
      let allocatedTokens = 0;
      let allocatedCostMicros = 0;
      for (const rawBreakdown of breakdowns) {
        if (!rawBreakdown || typeof rawBreakdown !== "object") continue;
        const model = text(rawBreakdown.modelName, "unknown", 120);
        const inputTokens = number(rawBreakdown.inputTokens);
        const outputTokens = number(rawBreakdown.outputTokens);
        const cacheWriteTokens = number(rawBreakdown.cacheCreationTokens);
        const cacheReadTokens = number(rawBreakdown.cacheReadTokens);
        const costMicros = moneyMicros(rawBreakdown.cost);
        const classifiedTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        const totalTokens = Math.max(classifiedTokens, number(rawBreakdown.totalTokens));
        allocatedTokens += totalTokens;
        allocatedCostMicros += costMicros;
        rows.push({
          key: `${source}\u001f${period}\u001f${model}`,
          source,
          period,
          model,
          // Only the native Devin reader can identify distinct requests. Keep
          // the additional evidence out of the legacy delta event identity.
          requests: source === "devin" ? rawBreakdown.requests : undefined,
          tierEvidence: source === "codex" ? codexTierEvidence(rawBreakdown) : undefined,
          missingPricingTokens: rawBreakdown.missingPricing === true ? totalTokens : 0,
          current: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            totalTokens,
            costMicros,
          },
        });
      }
      const residualTokens = Math.max(0, number(rawAgent.totalTokens) - allocatedTokens);
      const residualCostMicros = Math.max(0, moneyMicros(rawAgent.totalCost) - allocatedCostMicros);
      if (residualTokens > 0 || residualCostMicros > 0) {
        rows.push({
          key: `${source}\u001f${period}\u001funattributed`,
          source,
          period,
          model: "unattributed",
          current: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: residualTokens,
            costMicros: residualCostMicros,
          },
        });
      }
    }
  }
  return rows;
}

export function buildDeltaPlan(report, priorSnapshots, deviceId, pricingVersion = "ccusage") {
  const snapshots = priorSnapshots && typeof priorSnapshots === "object" ? priorSnapshots : {};
  const plan = [];
  const regressions = [];
  for (const row of currentRows(report)) {
    const prior = snapshots[row.key] && typeof snapshots[row.key] === "object" ? snapshots[row.key] : {};
    const delta = {
      inputTokens: Math.max(0, row.current.inputTokens - number(prior.inputTokens)),
      outputTokens: Math.max(0, row.current.outputTokens - number(prior.outputTokens)),
      cacheReadTokens: Math.max(0, row.current.cacheReadTokens - number(prior.cacheReadTokens)),
      cacheWriteTokens: Math.max(0, row.current.cacheWriteTokens - number(prior.cacheWriteTokens)),
      totalTokens: Math.max(0, row.current.totalTokens - number(prior.totalTokens)),
      costMicros: Math.max(0, row.current.costMicros - number(prior.costMicros, MAX_SAFE_COST_MICROS)),
    };
    if (Object.keys(delta).some((key) => row.current[key] < number(prior[key], key === "costMicros" ? MAX_SAFE_COST_MICROS : MAX_SAFE_COUNTER))) {
      regressions.push(row.key);
    }
    if (delta.totalTokens === 0 && delta.costMicros === 0) continue;
    const snapshot = Object.fromEntries(Object.keys(row.current).map((key) => [
      key,
      Math.max(
        row.current[key],
        number(prior[key], key === "costMicros" ? MAX_SAFE_COST_MICROS : MAX_SAFE_COUNTER),
      ),
    ]));
    const version = sha256(`${row.key}\u001f${JSON.stringify(snapshot)}`).slice(0, 24);
    plan.push({
      snapshotKey: row.key,
      snapshot,
      event: {
        eventKey: `ccusage-v1:${deviceId}:${version}`,
        agentId: `${deviceId}:${row.source}`,
        agentName: row.source,
        eventType: "model_request",
        source: row.source,
        provider: providerFor(row.model, row.source),
        model: row.model,
        inputTokens: delta.inputTokens,
        outputTokens: delta.outputTokens,
        cacheReadTokens: delta.cacheReadTokens,
        cacheWriteTokens: delta.cacheWriteTokens,
        totalTokens: delta.totalTokens,
        costMicros: delta.costMicros,
        costBasis: delta.costMicros > 0 ? "estimated" : "unknown",
        pricingSource: "ccusage / LiteLLM",
        pricingVersion,
        status: "ok",
        state: "synced",
        occurredAt: `${row.period}T00:00:00.000Z`,
        completeness: "estimated",
      },
    });
  }
  plan.sort((left, right) => left.event.occurredAt.localeCompare(right.event.occurredAt));
  return { plan, regressions };
}

export function buildSnapshotPlan(report, priorSnapshots, {
  bootstrap = false,
  complete = true,
  full = false,
  pricingVersion: basePricingVersion = "ccusage",
  revision = Date.now(),
  runId = randomPlanId(),
} = {}) {
  const priorRows = new Map();
  const snapshots = priorSnapshots && typeof priorSnapshots === "object" ? priorSnapshots : {};
  for (const [rawKey, rawValue] of Object.entries(snapshots)) {
    const identity = readSnapshotKey(rawKey);
    if (!identity || !/^\d{4}-\d{2}-\d{2}$/.test(identity.period)) continue;
    const key = snapshotKey(identity.source, identity.period, identity.provider, identity.model);
    priorRows.set(key, {
      key,
      ...identity,
      current: snapshotCounters(rawValue),
      tierUnverified: identity.source === "codex" && rawValue?.tierUnverified === true,
    });
  }

  const rows = normalizedSnapshotRows(report, priorRows);
  const currentPartitions = new Set([...rows.values()].map((row) => `${row.source}\u001f${row.period}`));
  const allKeys = new Set(rows.keys());
  for (const [key, prior] of priorRows) {
    if (full || currentPartitions.has(`${prior.source}\u001f${prior.period}`)) allKeys.add(key);
  }

  const grouped = new Map();
  // Carry forward history outside this scan's window. Only reconciled keys may
  // replace or remove a checkpoint, including legacy three-part identities.
  const nextSnapshots = Object.fromEntries([...priorRows].map(([key, row]) => [
    key, row.tierUnverified ? { ...row.current, tierUnverified: true } : row.current,
  ]));
  const regressions = [];
  const regressionDetails = [];
  for (const key of allKeys) {
    const currentRow = rows.get(key);
    const priorRow = priorRows.get(key);
    const identity = currentRow || priorRow;
    if (!identity) continue;
    const previous = priorRow?.current ?? snapshotCounters();
    let current = currentRow?.current ?? snapshotCounters();
    // Devin request counts depend on optional IDs. Losing IDs in a later
    // scan is not evidence that the independently metered tokens disappeared.
    const fewerRequestIds = identity.source === "devin" && current.requests < previous.requests;
    if (!complete && fewerRequestIds) current = { ...current, requests: previous.requests };
    const usageRegressed = snapshotCounterFields.some((field) => field !== "costMicros" && current[field] < previous[field]);
    const costRegressed = current.costMicros < previous.costMicros;
    const regressed = usageRegressed || costRegressed || fewerRequestIds;
    if (regressed) {
      regressions.push(key);
      regressionDetails.push({
        source: identity.source,
        day: identity.period,
        provider: identity.provider,
        model: identity.model,
      });
    }
    // Keep the prior usage vector if the scan lost a dimension. A cheaper
    // estimate can also come from a price refresh, so protect the existing
    // cost independently while allowing newly observed usage to reconcile.
    if (!complete && usageRegressed) current = { ...previous };
    else if (!complete && costRegressed) current = { ...current, costMicros: previous.costMicros };
    if (!sameCounters(current, snapshotCounters())) nextSnapshots[key] = current;
    else delete nextSnapshots[key];
    const partitionKey = `${identity.source}\u001f${identity.period}`;
    const rowsForPartition = grouped.get(partitionKey) ?? [];
    rowsForPartition.push({
      snapshotKey: key,
      provider: identity.provider,
      model: identity.model,
      tierEvidence: !complete && usageRegressed && currentRow?.tierEvidence ? "unverified" : currentRow?.tierEvidence,
      previous,
      current,
      costBasis: current.costMicros > 0 ? "estimated" : "unknown",
      contentHash: sha256(`${key}\u001f${JSON.stringify(current)}`),
      // A daily aggregate has no exact event time. Use the start of its UTC day
      // so today's partition is valid even when the collector runs before noon.
      lastUsedAt: Date.parse(`${identity.period}T00:00:00.000Z`),
    });
    grouped.set(partitionKey, rowsForPartition);
  }

  const partitions = [];
  for (const [partitionKey, partitionRows] of grouped) {
    const [source, day] = partitionKey.split("\u001f");
    // All chunks for the day share a pricing version. Keep this marker in
    // the local checkpoints so tier-only changes are uploaded exactly once.
    const wasUnverified = partitionRows.some(row => priorRows.get(row.snapshotKey)?.tierUnverified);
    const hasTiers = partitionRows.some(row => row.tierEvidence !== undefined);
    const unverified = source === "codex" && (hasTiers || (!complete && wasUnverified))
      && partitionRows.some(row => row.tierEvidence !== "standard");
    const pricingVersion = unverified ? basePricingVersion + ":tier-unverified" : basePricingVersion;
    if (unverified) {
      for (const { snapshotKey } of partitionRows) {
        if (nextSnapshots[snapshotKey]) nextSnapshots[snapshotKey] = { ...nextSnapshots[snapshotKey], tierUnverified: true };
      }
    }
    const changed = unverified !== wasUnverified || partitionRows.some((row) => !sameCounters(row.previous, row.current));
    if (!bootstrap && !full && !changed) continue;
    partitionRows.sort((left, right) => `${left.provider}/${left.model}`.localeCompare(`${right.provider}/${right.model}`));
    const wireRows = partitionRows.map(({ provider, model, previous, current, costBasis, contentHash, lastUsedAt }) => ({
      provider,
      model,
      previous,
      current,
      costBasis,
      contentHash,
      lastUsedAt,
    }));
    const chunkCount = Math.ceil(wireRows.length / 100);
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const rows = wireRows.slice(chunkIndex * 100, (chunkIndex + 1) * 100);
      const payloadHash = sha256(JSON.stringify({ source, day, complete, pricingVersion, chunkIndex, chunkCount, rows }));
      partitions.push({
        partitionId: `${runId}:${sha256(partitionKey).slice(0, 24)}:${chunkIndex}`,
        payloadHash,
        revision,
        source,
        day,
        complete,
        pricingVersion,
        chunkIndex,
        chunkCount,
        rows,
      });
    }
  }
  partitions.sort((left, right) => left.day === right.day ? left.source.localeCompare(right.source) : left.day.localeCompare(right.day));
  return { partitions, nextSnapshots, regressions, regressionDetails, ...summarizeModels(rows) };
}

function randomPlanId() {
  return `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Inventory stability certifies that repeating a successful parse is unnecessary;
// it does not certify authority to remove server history. Bootstrap is separate.
export function scanPolicy(config, inventory, { today, now, inventoryVersion, pricingVersion, requestedFull = false, requestedArchives = false }) {
  const knownSources = Array.isArray(config.knownSources) ? config.knownSources : [];
  const lastFull = Date.parse(config.lastFullSyncAt || "");
  const bootstrap = config.snapshotProtocolVersion !== 2;
  const full = requestedFull || requestedArchives || bootstrap
    || config.sourceInventoryVersion !== inventoryVersion
    || (pricingVersion !== undefined && config.lastPricingVersion !== pricingVersion)
    || !Number.isFinite(lastFull) || now - lastFull >= 7 * 24 * 60 * 60 * 1000
    || inventory.sources.some((source) => !knownSources.includes(source));
  const inventoryStable = inventory.complete && !inventory.truncated && inventory.errors === 0;
  const skip = !config.pendingSync && !full && inventoryStable && config.lastScanSucceeded === true
    && config.lastReconciledDay === today && config.sourceFingerprint === inventory.fingerprint;
  return { bootstrap, full, skip, inventoryStable };
}

export function buildSessionPlan(report, deviceId) {
  const sessionRows = Array.isArray(report?.session) ? report.session : [];
  const sessions = new Map();
  for (const row of sessionRows) {
    if (!row || typeof row !== "object") continue;
    const source = text(row.agent, "unknown", 60).toLowerCase();
    const stableIdentity = text(row.period ?? row.sessionId ?? row.id, "", 1000);
    if (!stableIdentity) continue;
    const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
    const firstActivityAt = Date.parse(metadata.firstActivity ?? metadata.createdAt ?? "");
    const lastActivityAt = Date.parse(metadata.lastActivity ?? row.lastActivity ?? "");
    const sessionKey = sha256(`${deviceId}\u001f${source}\u001f${stableIdentity}`);
    const key = `${source}\u001f${sessionKey}`;
    const session = sessions.get(key) ?? { source, sessionKey };
    if (Number.isFinite(firstActivityAt)) session.firstActivityAt = Math.min(session.firstActivityAt ?? firstActivityAt, firstActivityAt);
    if (Number.isFinite(lastActivityAt)) session.lastActivityAt = Math.max(session.lastActivityAt ?? lastActivityAt, lastActivityAt);
    sessions.set(key, session);
  }
  return [...sessions.values()].sort((left, right) => `${left.source}/${left.sessionKey}`.localeCompare(`${right.source}/${right.sessionKey}`));
}

export function batchId(deviceId, events) {
  const identity = events.map((event) => event.eventKey).join("\u001f");
  return `cli:${deviceId}:${sha256(identity).slice(0, 32)}`;
}

export function sourceSummary(report) {
  if (!report || typeof report !== "object" || !Array.isArray(report.daily)) return [];
  const sources = report.daily.flatMap((row) => {
    const agentRows = Array.isArray(row?.agents) && row.agents.length ? row.agents : [row];
    return agentRows.map((agent) => text(agent?.agent, "", 60).toLowerCase()).filter(Boolean);
  });
  return [...new Set(sources)].sort();
}
// Explicit UTC dates work with ccusage's combined daily/session sections.
export function reportDateArgs(config, { full = false, now = Date.now() } = {}) {
  const today = new Date(now).toISOString().slice(0, 10);
  // Include the checkpoint day: usage may have continued after that day's scan.
  // A resumed upload can finish several days after its original report was read.
  let since = "2024-01-01";
  if (!full && config?.lastSyncAt) {
    const day = config.lastReconciledDay;
    const checkpoint = typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
      ? Date.parse(day + "T00:00:00Z") : NaN;
    if (Number.isFinite(checkpoint) && new Date(checkpoint).toISOString().slice(0, 10) === day && day >= since && day <= today) {
      since = day;
    } else {
      // Older checkpoints only recorded the sync timestamp.
      const synced = new Date(config.lastSyncAt);
      if (Number.isFinite(synced.getTime()) && synced.getTime() <= now && synced.getUTCFullYear() >= 2024) {
        since = synced.toISOString().slice(0, 10);
      }
    }
  }
  return ["--since", since, "--until", today];
}
