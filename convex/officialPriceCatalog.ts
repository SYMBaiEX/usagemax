export type CatalogProvider = "openai" | "anthropic" | "cognition" | "xai" | "google";

type CacheTtl = "5m" | "1h" | "30m" | "12h";
export type ObservedRate = {
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite?: Partial<Record<CacheTtl, number>>;
  flatCacheWrite?: number;
};
export type ObservedModelRate = {
  model: string;
  standard: ObservedRate;
  context?: { shortMax: number; long: ObservedRate | null };
  through?: string;
};

export const officialPricingSources: Record<CatalogProvider, { markdownUrl: string; pricingSource: string }> = {
  openai: {
    markdownUrl: "https://developers.openai.com/api/docs/pricing.md",
    pricingSource: "https://developers.openai.com/api/docs/pricing",
  },
  anthropic: {
    markdownUrl: "https://platform.claude.com/docs/en/about-claude/pricing.md",
    pricingSource: "https://platform.claude.com/docs/en/about-claude/pricing",
  },
  cognition: {
    markdownUrl: "https://docs.devin.ai/desktop/models.md",
    pricingSource: "https://docs.devin.ai/desktop/models",
  },
  xai: {
    markdownUrl: "https://docs.grok.com/developers/pricing.md",
    pricingSource: "https://docs.grok.com/developers/pricing",
  },
  google: {
    markdownUrl: "https://aistudio.google.com/docs/pricing.md",
    pricingSource: "https://aistudio.google.com/docs/pricing",
  },
};

const openAiContextHeader = [
  "Model", "Short context input", "Short context output", "Short context cached input",
  "Short context 30m write", "Short context 12h write", "Long context input", "Long context output",
  "Long context cached input", "Long context 30m write", "Long context 12h write",
];
const openAiFlatHeader = ["Model", "Input", "Output", "Cached input"];
const openAiSpecializedHeader = ["Category", ...openAiFlatHeader, "30m write", "12h write"];
const anthropicHeader = ["Model", "Base input tokens", "5m cache writes", "1h cache writes", "Cache hits and refreshes", "Output tokens"];

// Pre-4.6 display names cannot be translated to their pinned API IDs mechanically.
// https://platform.claude.com/docs/en/about-claude/model-deprecations
const datedClaudeModels: Record<string, { model: string; through?: string }> = {
  "Claude Opus 4.5": { model: "claude-opus-4-5-20251101" },
  "Claude Sonnet 4.5": { model: "claude-sonnet-4-5-20250929", through: "2026-11-29" },
  "Claude Haiku 4.5": { model: "claude-haiku-4-5-20251001" },
};

type Table = { header: string[]; rows: string[][] };

function invalid(reason: string): never {
  throw new Error("INVALID_OFFICIAL_PRICE_CATALOG: " + reason);
}

function section(markdown: string, startHeading: string, endHeading: string | RegExp): string[] {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf(startHeading);
  const end = lines.findIndex((line, i) => i > start &&
    (typeof endHeading === "string" ? line === endHeading : endHeading.test(line)));
  if (start < 0 || end < 0 || lines.lastIndexOf(startHeading) !== start) invalid("incomplete pricing section");
  return lines.slice(start + 1, end);
}

function tables(lines: string[]): Table[] {
  const blocks: string[][] = [];
  let block: string[] | undefined;
  for (const line of lines) {
    if (!line.startsWith("|")) {
      block = undefined;
      continue;
    }
    if (!line.endsWith("|")) invalid("incomplete table line");
    if (!block) {
      block = [];
      blocks.push(block);
    }
    block.push(line);
  }
  return blocks.map((lines) => {
    const [header, divider, ...rows] = lines.map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
    if (!header?.length || !divider || divider.length !== header.length || !divider.every((cell) => /^:?-{3,}:?$/.test(cell))
      || !rows.length || rows.length > 128 || rows.some((row) => row.length !== header.length || row.includes(""))) {
      invalid("malformed pricing table");
    }
    return { header, rows };
  });
}

function headerIs(table: Table, expected: string[]) {
  return table.header.length === expected.length && expected.every((name, idx) => table.header[idx] === name);
}

function dollar(cell: string, anthropic = false): number {
  const normalized = anthropic ? cell.replace(/ \/ MTok(?:<sup>\d+<\/sup>)?$/, "") : cell;
  if ((anthropic && normalized === cell) || !/^\$(?:0|[1-9]\d{0,3})(?:\.\d{1,4})?$/.test(normalized)) {
    invalid("invalid USD price per million tokens");
  }
  return Number(normalized.slice(1));
}

function openAiOptionalDollar(cell: string): number | null {
  return cell === "-" || cell === "—" ? null : dollar(cell);
}

function openAiRates(cells: string[]): ObservedRate {
  const [input, output, cacheRead, shortWrite, longWrite] = cells;
  const write30m = shortWrite === undefined ? null : openAiOptionalDollar(shortWrite);
  const write12h = longWrite === undefined ? null : openAiOptionalDollar(longWrite);
  return {
    input: dollar(input),
    output: dollar(output),
    cacheRead: openAiOptionalDollar(cacheRead),
    ...(write30m !== null || write12h !== null ? {
      cacheWrite: {
        ...(write30m !== null ? { "30m": write30m } : {}),
        ...(write12h !== null ? { "12h": write12h } : {}),
      },
    } : {}),
  };
}

function promptLimit(value: string): number {
  if (!/^(?:[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})$/.test(value)) invalid("invalid context limit");
  return Number(value.replaceAll(",", ""));
}

function rateDay(description: string, offset = 0): string {
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const date = /^([A-Za-z]+) (\d{1,2}), (20\d{2})$/.exec(description);
  if (!date) invalid("invalid promotion deadline");
  const month = months.indexOf(date[1]);
  if (month === -1) invalid("invalid promotion month");
  const timestamp = Date.UTC(Number(date[3]), month, Number(date[2]));
  if (new Date(timestamp).getUTCDate() !== Number(date[2])) invalid("invalid promotion day");
  return new Date(timestamp + offset * 86_400_000).toISOString().slice(0, 10);
}

// Without an effective time, every quoted UTC day must be fully in the window.
const dayBefore = (description: string) => rateDay(description, -1);

function openAiPromotionCaps(markdown: string): Map<string, string> {
  const caps = new Map<string, string>();
  const notices = markdown.matchAll(/\b(GPT[-‑]\d+(?:\.\d+)*(?: [A-Za-z0-9-]+)?)['’]s promotional pricing is available (?:until|through) ([^\n.]+)\./g);
  for (const [, display, date] of notices) {
    const model = display.toLowerCase().replaceAll("‑", "-").replaceAll(" ", "-");
    const through = dayBefore(date);
    if (caps.has(model) && caps.get(model) !== through) invalid("conflicting promotion deadlines");
    caps.set(model, through);
  }
  const grouped = markdown.matchAll(/^(?:For )?(GPT[-‑].+?),? promotional pricing is available at least through ([A-Za-z]+ \d{1,2}, 20\d{2})\./gm);
  for (const [, labels, date] of grouped) {
    for (const display of labels.split(/,\s*(?:and\s+)?|\s+and\s+/)) {
      const category = /^the ([A-Za-z]+ model configurations) listed here$/.exec(display);
      const model = category?.[1] ?? display.toLowerCase().replaceAll("‑", "-").replaceAll(" for ", " ").replaceAll(" ", "-");
      if (!category && !/^gpt-\d[a-z0-9.-]+$/.test(model)) invalid("unrecognized promotional model");
      const through = dayBefore(date);
      if (caps.has(model) && caps.get(model) !== through) invalid("conflicting promotion deadlines");
      caps.set(model, through);
    }
  }
  return caps;
}

function openAiSpecialized(markdown: string, shortMax: number, caps: ReadonlyMap<string, string>): ObservedModelRate[] {
  if (!/^Specialized models\s*$/m.test(markdown)) return [];
  const specialized = section(markdown, "Specialized models", "Fast");
  if (!specialized.includes("Standard")) invalid("missing OpenAI specialized Standard tier");
  const [table, ...extra] = tables(specialized.slice(specialized.indexOf("Standard") + 1));
  if (!table || extra.length || !headerIs(table, openAiSpecializedHeader)) invalid("unexpected OpenAI specialized Standard table");

  const groups = new Map<string, { category: string; standard?: ObservedRate; long?: ObservedRate | null; tiered: boolean }>();
  for (const [rawCategory, label, ...cells] of table.rows) {
    if (!/^(?:gpt-|chat-latest$)/.test(label)) continue;
    const match = /^((?:gpt-[a-z0-9.-]+|chat-latest))(?: \((short|long) context\))?$/.exec(label);
    if (!match) invalid("unrecognized OpenAI specialized model");
    const [, model, tier] = match;
    const tiered = tier !== undefined;
    const category = rawCategory.replace(/^<a id="[^"]+"><\/a>/, "");
    const group = groups.get(model) ?? { tiered, category };
    if (group.tiered !== tiered || group.category !== category) invalid("conflicting OpenAI specialized tiers");
    if (tier === "long") {
      if (group.long !== undefined) invalid("duplicate OpenAI specialized rate");
      group.long = cells.every((cell) => cell === "-" || cell === "—") ? null : openAiRates(cells);
    } else {
      if (group.standard) invalid("duplicate OpenAI specialized rate");
      group.standard = openAiRates(cells);
    }
    groups.set(model, group);
  }
  return [...groups].map(([model, { standard, long, tiered, category }]) => {
    if (!standard || (tiered && long === undefined)) invalid("incomplete OpenAI specialized tiers");
    // Keep the known promotional amounts bounded if the notice disappears
    // before a new Standard rate is published.
    const currentPromotion = (model === "gpt-6.2-astra-law" && standard.input === 8 && standard.output === 40 && standard.cacheRead === 0.4)
      || ((model === "gpt-6-astra-law" || model === "gpt-6-rosalind")
        && standard.input === 10 && standard.output === 50 && standard.cacheRead === 1);
    const through = caps.get(model) ?? caps.get(category) ?? (currentPromotion ? "2026-12-30" : undefined);
    return { model, standard, ...(long === undefined ? {} : { context: { shortMax, long } }), ...(through ? { through } : {}) };
  });
}

function parseOpenAi(markdown: string): ObservedModelRate[] {
  if (!/^\s*Prices per 1M tokens\.\s*$/m.test(markdown)) invalid("missing OpenAI price units");
  const limits = [...markdown.matchAll(/^Short context: ≤([\d,]+)(K?) input tokens\. Long context: >\1\2 input tokens\.\s*$/gm)];
  if (limits.length !== 1) invalid("missing or ambiguous OpenAI context threshold");
  const shortMax = promptLimit(limits[0][1]) * (limits[0][2] === "K" ? 1_000 : 1);
  if (!Number.isSafeInteger(shortMax) || shortMax > 100_000_000) invalid("invalid OpenAI context limit");

  // Speed tabs can appear in any order. Stop at the next peer heading so
  // Fast, Ultrafast and Batch never contribute prices to Standard.
  const [context, flat, ...extra] = tables(section(markdown, "### Standard pricing data", /^### .+ pricing data$/));
  if (!context || !flat || extra.length || !headerIs(context, openAiContextHeader) || !headerIs(flat, openAiFlatHeader)) {
    invalid("unexpected OpenAI Standard tables");
  }
  const caps = openAiPromotionCaps(markdown);
  const result = new Map<string, ObservedModelRate>();
  for (const [rows, tiered] of [[context.rows, true], [flat.rows, false]] as const) {
    for (const [label, ...cells] of rows) {
      if (!/^(?:gpt-|o\d)/.test(label)) continue;
      const match = /^((?:gpt-\d|o\d)[a-z0-9.-]{0,93})(?: \(<(\d+)K context length\))?$/.exec(label);
      if (!match || (match[2] !== undefined && (!tiered || Number(match[2]) * 1_000 !== shortMax))) {
        invalid("unrecognized OpenAI model price label");
      }
      const model = match[1];
      if (result.has(model)) invalid("duplicate OpenAI model");
      const standard = openAiRates(cells.slice(0, 5));
      // Do not extend the displayed promotional price if its note disappears
      // before OpenAI publishes the replacement Standard rate.
      const knownSolPromotion = model === "gpt-5.6-sol" && standard.input === 4
        && standard.output === 20 && standard.cacheRead === 0.4;
      const through = caps.get(model) ?? (knownSolPromotion ? "2026-11-29" : undefined);
      result.set(model, {
        model,
        standard,
        ...(tiered ? { context: { shortMax, long: openAiRates(cells.slice(5)) } } : {}),
        ...(through ? { through } : {}),
      });
    }
  }
  for (const model of openAiSpecialized(markdown, shortMax, caps)) {
    if (result.has(model.model)) invalid("duplicate OpenAI model");
    result.set(model.model, model);
  }
  return [...result.values()];
}

type PromptRateGroup = {
  standard?: ObservedRate;
  long?: ObservedRate;
  shortMax?: number;
  through?: string;
};

function promptRates(groups: Map<string, PromptRateGroup>): ObservedModelRate[] {
  return [...groups].map(([model, { standard, long, shortMax, through }]) => {
    if (!standard || (shortMax !== undefined && !long)) invalid("incomplete prompt tiers");
    return {
      model, standard,
      ...(long && shortMax !== undefined ? { context: { shortMax, long } } : {}),
      ...(through ? { through } : {}),
    };
  });
}

function parseAnthropic(markdown: string): ObservedModelRate[] {
  if (!markdown.includes("All prices are in USD.")) invalid("missing Anthropic price currency");
  const [pricing, ...extra] = tables(section(markdown, "## Model pricing", "## Cloud platform pricing"));
  if (!pricing || extra.length || !headerIs(pricing, anthropicHeader)) invalid("unexpected Anthropic Model pricing table");
  const result = new Map<string, PromptRateGroup>();
  for (const [label, input, write5m, write1h, cacheRead, output] of pricing.rows) {
    if (/ \(\[retired(?:,[^\]]+)?\]\(https:\/\/[^\s)]+\)\)$/.test(label)) continue;

    const identity = /^(Claude ([A-Za-z]+) ([1-9]\d?)(?:\.(\d{1,2}))?)(.*)$/.exec(label);
    if (!identity) invalid("unrecognized Anthropic model price label");
    const [, display, line, major, minor, suffix] = identity;
    const lateGeneration = Number(major) > 4 || (major === "4" && Number(minor) >= 6);
    const dated = datedClaudeModels[display];
    if (!lateGeneration && !dated) continue;
    const model = dated?.model ?? ["claude", line.toLowerCase(), major, ...(minor ? [minor] : [])].join("-");
    const extent = /^ \(for prompts (up to|over) ([\d,]+) tokens\)$/.exec(suffix);
    const limited = /^ \(\[limited availability\]\(https:\/\/[^\s)]+\)\)$/.test(suffix);
    if (suffix && !extent && !limited) invalid("unrecognized Anthropic model variant");

    const group = result.get(model) ?? (dated?.through ? { through: dated.through } : {});
    const tier = extent?.[1] === "over" ? "long" : "standard";
    const shortMax = extent ? promptLimit(extent[2]) : undefined;
    if (group[tier] || (result.has(model) && group.shortMax !== shortMax)) {
      invalid("duplicate Anthropic model or conflicting prompt tiers");
    }
    group.shortMax = shortMax;
    group[tier] = {
      input: dollar(input, true),
      output: dollar(output, true),
      cacheRead: dollar(cacheRead, true),
      cacheWrite: { "5m": dollar(write5m, true), "1h": dollar(write1h, true) },
    };
    result.set(model, group);
  }
  return promptRates(result);
}

function parseGrok(markdown: string): ObservedModelRate[] {
  if (!markdown.includes("All prices are in USD.")) invalid("missing Grok price currency");
  const [pricing, ...extra] = tables(section(markdown, "### Text API Pricing", /^### /));
  if (!pricing || extra.length || !headerIs(pricing, [
    "Model", "Context", "Input / 1M tokens", "Cached input / 1M tokens", "Output / 1M tokens",
  ])) invalid("unexpected Grok text pricing table");
  const groups = new Map<string, PromptRateGroup>();
  for (const [label, , input, cacheRead, output] of pricing.rows) {
    const identity = /^(grok-\d[a-z0-9.-]{0,90})(?: \((<|≥) ([1-9]\d{0,5})k prompt tokens\))?$/.exec(label);
    if (!identity) invalid("unrecognized Grok prompt tier");
    const [, model, comparison, limit] = identity;
    // The higher price starts at the threshold, unlike Claude's strict 'over'.
    const shortMax = limit ? Number(limit) * 1_000 - 1 : undefined;
    const tier = comparison === "≥" ? "long" : "standard";
    const group = groups.get(model) ?? { shortMax };
    if (group[tier] || group.shortMax !== shortMax) invalid("duplicate Grok model or conflicting prompt tiers");
    group[tier] = { input: dollar(input), output: dollar(output), cacheRead: dollar(cacheRead) };
    groups.set(model, group);
  }
  return promptRates(groups);
}

function parseDevin(markdown: string): ObservedModelRate[] {
  // Mintlify escapes Markdown inside its tab blocks. The HTML table body
  // is empty in Markdown. Use only explicit token prices in the plan notes.
  const lines = markdown.split(/\r?\n/).map(line => line
    .replace(/\\+(?=>|\$|\[)/g, "").replace(/^(?:>\s*)*(?:\[!NOTE\]\s*)?/, "").trim());
  const notes = section(lines.join("\n"), "[tab] Self-serve", "[tab] Enterprise (ACUs)");
  const result = new Map<string, ObservedRate>();
  function record(label: string, input: string, output: string, read: string, write?: string) {
    const model = label.toLowerCase().replace(/^swe-2(?= |$)/, "swe-2.0").replaceAll(" ", "-");
    if (result.has(model)) invalid("duplicate Devin model");
    // Only the two existing rate cards establish zero for omitted writes.
    const flatCacheWrite = write ? dollar(write) : ["swe-2.0", "swe-2.1"].includes(model) ? 0 : undefined;
    result.set(model, {
      input: dollar(input), output: dollar(output), cacheRead: dollar(read),
      ...(flatCacheWrite === undefined ? {} : { flatCacheWrite }),
    });
  }
  for (const line of notes) {
    const label = /^(SWE-[1-9]\d?(?:\.\d{1,2})?(?: Flash)?) is free\b/.exec(line)?.[1];
    if (!label) continue;
    // The same paragraph can contain a temporary discount, free plan
    // language, and the regular rate. Never use the first dollar amount.
    const list = /\blist pricing \((\$[\d.]+)\/1M input, (\$[\d.]+)\/1M output, (\$[\d.]+)\/1M cache reads(?:, (\$[\d.]+)\/1M cache writes)?\)/i.exec(line);
    if (list) {
      if (line.match(/\blist pricing\b/gi)?.length !== 1) invalid("ambiguous Devin list price");
      record(label, list[1], list[2], list[3], list[4]);
      continue;
    }
    const flash = /On Free \(Medium only\) and trial plans, it costs (\$[\d.]+) per million input tokens, (\$[\d.]+) per million cache reads, (\$[\d.]+) per million cache writes, and (\$[\d.]+) per million output tokens\.$/.exec(line);
    if (!flash || !label.endsWith(" Flash")) invalid("missing Devin list price");
    record(label, flash[1], flash[4], flash[2], flash[3]);
  }
  // The non-promotional high-speed rate is documented separately from
  // standard reasoning levels. Require both the variant and token units.
  for (const line of lines) {
    const ultra = /\b(SWE-[1-9]\d?(?:\.\d{1,2})? Ultrafast) runs the same model at higher speed and costs (\$[\d.]+) per million input tokens, (\$[\d.]+) per million output tokens, and (\$[\d.]+) per million cache reads\.(?: |$)/.exec(line);
    if (ultra) record(ultra[1], ultra[2], ultra[3], ultra[4]);
  }
  if (!["swe-2.0", "swe-2.0-flash", "swe-2.1"].every(model => result.has(model))) invalid("incomplete Devin model catalog");
  return [...result].map(([model, standard]) => ({ model, standard }));
}

type GeminiPrice = { rate: number; through?: string; shortMax?: number; long?: number };

function geminiPrice(cell: string, effectiveDay?: string): GeminiPrice {
  const tier = /^(\$[\d.]+), prompts <= ([1-9]\d{0,4})k tokens (\$[\d.]+), prompts > \2k(?: tokens)?$/.exec(cell);
  if (tier) return { rate: dollar(tier[1]), long: dollar(tier[3]), shortMax: Number(tier[2]) * 1_000 };
  const promo = /^(\$[\d.]+) through ([A-Za-z]+ \d{1,2}, 20\d{2})\. (\$[\d.]+) starting ([A-Za-z]+ \d{1,2}, 20\d{2})\.$/.exec(cell);
  if (promo) {
    if (rateDay(promo[2], 1) !== rateDay(promo[4])) invalid("inconsistent Gemini price change dates");
    const introductory = dollar(promo[1]);
    const regular = dollar(promo[3]);
    if (effectiveDay && effectiveDay >= rateDay(promo[4])) return { rate: regular };
    return { rate: introductory, through: dayBefore(promo[2]) };
  }
  // Audio tokens can cost more. Only accept the separately labelled text rate.
  const text = /^(\$[\d.]+) \(text \/ image \/ video(?: \/ audio)?\)(?: \$[\d.]+ \(audio\))?$/.exec(cell);
  return { rate: dollar(text?.[1] ?? cell) };
}

function parseGemini(markdown: string, effectiveDay?: string): ObservedModelRate[] {
  if (!markdown.includes("# Gemini Developer API pricing")) invalid("missing Gemini pricing heading");
  const result = new Map<string, ObservedModelRate>();
  for (const block of markdown.split(/^## /m)) {
    const model = /^Gemini [^\n]+?\s+\{% id="(gemini-\d[a-z0-9.-]{0,86})" %\}/.exec(block)?.[1];
    if (!model || /-(?:live|image|audio|tts|transcribe|video|embedding)\b/.test(model)) continue;
    if (!block.includes("[`" + model + "`](/docs/models/" + model + ")")) invalid("ambiguous Gemini model ID");
    if (result.has(model)) invalid("duplicate Gemini model");
    const tab = section(block, '{% tab title="Standard" %}', "{% /tab %}");
    const table = section(tab.join("\n"), "{% table %}", "{% /table %}");
    const [header, ...rows] = table.join("\n").split(/^---$/m).map(row =>
      row.trim().split(/^\* /m).slice(1).map(cell => cell.replace(/\s+/g, " ").trim()));
    if (header.join("|") !== "Feature|Free Tier|Paid Tier, per 1M tokens in USD") invalid("unexpected Gemini price units");
    function price(field: RegExp, cache = false) {
      const matches = rows.filter(([label]) => field.test(label));
      if (matches.length !== 1 || matches[0].length !== 3) invalid("missing or ambiguous Gemini price");
      const raw = matches[0][2];
      // Cache storage is a separate hourly fee. Never count it as a token cost.
      const value = cache ? raw.split(/ Implicit caching only \(| \$[\d.]+ \/ 1,000,000 tokens per hour \(storage price\)/, 1)[0] : raw;
      return geminiPrice(value, effectiveDay);
    }
    const input = price(/^Input price(?: \(text, image, video\))?$/);
    const output = price(/^Output price \(including thinking tokens\)$/);
    const cacheRead = price(/^Context caching price$/, true);
    if ([output, cacheRead].some(p => p.shortMax !== input.shortMax || p.through !== input.through)) {
      invalid("inconsistent Gemini price tiers");
    }
    const { shortMax, through } = input;
    result.set(model, {
      model, standard: { input: input.rate, output: output.rate, cacheRead: cacheRead.rate },
      ...(through ? { through } : {}),
      ...(shortMax === undefined ? {} : {
        context: { shortMax, long: { input: input.long!, output: output.long!, cacheRead: cacheRead.long! } },
      }),
    });
  }
  return [...result.values()];
}

export function parseOfficialRateCatalog(provider: CatalogProvider, markdown: string, effectiveDay?: string): ObservedModelRate[] {
  if (!markdown.trim() || markdown.length > 256_000) invalid("missing or oversized Markdown");
  if (effectiveDay !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDay)
      || !Number.isFinite(Date.parse(effectiveDay)) || new Date(effectiveDay).toISOString().slice(0, 10) !== effectiveDay)) {
    invalid("invalid effective day");
  }
  const parsers = {
    openai: parseOpenAi, anthropic: parseAnthropic, cognition: parseDevin, xai: parseGrok, google: parseGemini,
  };
  const models = parsers[provider](markdown, effectiveDay);
  if (!models.length) invalid("empty supported catalog");
  return models.sort((a, b) => a.model === b.model ? 0 : a.model < b.model ? -1 : 1);
}
