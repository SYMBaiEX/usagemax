import type { Doc } from "../../../../../convex/_generated/dataModel";
import { trackedCost } from "../../../../../convex/lib";

const usageColumns = [
  "provider", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
  "reasoningTokens", "unclassifiedTokens", "totalTokens", "costMicros", "costUsd", "costBasis",
  "requests", "errors",
] as const;

// Fixed headers make empty exports and fields first present on later pages
// predictable. Keep system IDs and any new internal fields out by default.
const columns = {
  daily: ["day", "source", ...usageColumns, "sessions", "updatedAt"] satisfies (keyof Doc<"dailyUsage"> | "costUsd")[],
  models: [...usageColumns, "lastUsedAt"] satisfies (keyof Doc<"modelTotals"> | "costUsd")[],
  ledger: [
    "day", "source", "provider", "account", "kind", "basis", "currency", "amountMicros", "amount",
    "invoiceId", "model", "person", "projectId", "teamId", "note", "createdAt", "updatedAt",
  ] satisfies (keyof Doc<"financialEntries"> | "amount")[],
  "provider-usage": ["day", "report", "account", "tokens", "acus", "promptCredits", "flexCredits", "chargeMicros", "chargeUsd", "observedAt"],
};

export function csvColumns(dataset: string): readonly string[] | undefined {
  return Object.hasOwn(columns, dataset) ? columns[dataset as keyof typeof columns] : undefined;
}

function amount(micros: unknown) {
  if (typeof micros !== "number" || !Number.isSafeInteger(micros)) return "";
  // Format all six digits without losing a micro to floating-point division.
  const digits = String(Math.abs(micros)).padStart(7, "0");
  return (micros < 0 ? "-" : "") + digits.slice(0, -6) + "." + digits.slice(-6);
}

function cell(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string" || !value) return "";
  // Quoting alone does not disable spreadsheet formulas. Escape user text
  // even if the importer trims whitespace or invisible characters first.
  const text = /^[\s\p{Cc}\p{Cf}]*[=+@＝＋＠－-]/u.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function csvRow(header: readonly string[], row: Record<string, unknown>) {
  const meters = row.meters && typeof row.meters === "object" ? row.meters as Record<string, unknown> : undefined;
  return header.map(key => {
    if (key === "amount") return amount(row.amountMicros);
    if (key === "chargeUsd") return amount(meters?.chargeMicros);
    if (key === "costUsd") {
      if (typeof row.costMicros !== "number") return "";
      return amount(trackedCost({
        costMicros: row.costMicros,
        costBasis: typeof row.costBasis === "string" ? row.costBasis : undefined,
        model: typeof row.model === "string" ? row.model : undefined,
      }));
    }
    return cell(row[key] ?? meters?.[key]);
  }).join(",") + "\r\n";
}
