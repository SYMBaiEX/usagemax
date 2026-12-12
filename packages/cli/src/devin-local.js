import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const source = "devin";

// Restrict the projection to accounting fields. A request can appear on several
// conversation branches, and repeated nodes can be written after midnight.
function usageSql(from, until) {
  return `
    WITH messages AS MATERIALIZED (
      SELECT m.row_id, m.session_id, m.created_at,
        json_extract(m.chat_message, '$.message_id') AS message_id,
        json_extract(m.chat_message, '$.metadata.request_id') AS request_id,
        json_extract(m.chat_message, '$.metadata.generation_model') AS model,
        coalesce(unixepoch(json_extract(m.chat_message, '$.metadata.started_generation_at')), m.created_at) AS occurred_at,
        json_extract(m.chat_message, '$.metadata.metrics.input_tokens') AS input,
        json_extract(m.chat_message, '$.metadata.metrics.output_tokens') AS output,
        json_extract(m.chat_message, '$.metadata.metrics.cache_read_tokens') AS cache_read,
        json_extract(m.chat_message, '$.metadata.metrics.cache_creation_tokens') AS cache_write
      FROM sessions AS s CROSS JOIN message_nodes AS m ON m.session_id = s.id
      WHERE s.last_activity_at >= ${from}
        AND m.created_at >= ${from}
        AND CASE WHEN json_valid(m.chat_message) THEN json_extract(m.chat_message, '$.role') END = 'assistant'
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY CASE
          WHEN typeof(request_id) = 'text' AND request_id <> '' THEN 'request:' || request_id
          WHEN typeof(message_id) = 'text' AND message_id <> '' THEN 'message:' || message_id
          ELSE 'row:' || row_id
        END
        ORDER BY created_at DESC, row_id DESC
      ) AS copy
      FROM messages
      WHERE occurred_at >= ${from} AND occurred_at < ${until}
        AND typeof(model) = 'text' AND length(model) BETWEEN 1 AND 120 AND lower(model) <> 'adaptive'
        AND typeof(input) = 'integer' AND input BETWEEN 0 AND 1000000000000
        AND typeof(output) = 'integer' AND output BETWEEN 0 AND 1000000000000
        AND (cache_read IS NULL OR (typeof(cache_read) = 'integer' AND cache_read BETWEEN 0 AND 1000000000000))
        AND (cache_write IS NULL OR (typeof(cache_write) = 'integer' AND cache_write BETWEEN 0 AND 1000000000000))
    )
    SELECT date(occurred_at, 'unixepoch') AS day, session_id AS sessionId, model,
      sum(CASE WHEN typeof(request_id) = 'text' AND trim(request_id) <> '' THEN 1 ELSE 0 END) AS requests,
      sum(input) AS inputTokens, sum(output) AS outputTokens,
      sum(coalesce(cache_read, 0)) AS cacheReadTokens, sum(coalesce(cache_write, 0)) AS cacheCreationTokens,
      min(occurred_at) AS firstActivity, max(occurred_at) AS lastActivity
    FROM ranked WHERE copy = 1 GROUP BY day, session_id, model
  `;
}

async function queryDatabase(filename, sql) {
  if (process.versions.bun) {
    const { Database } = await import("bun:sqlite");
    const db = new Database(filename, { readonly: true });
    try {
      return db.query(sql).all();
    } finally {
      db.close();
    }
  }
  const sqlite = await import("node:sqlite").catch(() => null);
  if (sqlite) {
    const db = new sqlite.DatabaseSync(filename, { readOnly: true, allowExtension: false });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }
  const { stdout } = await execute("sqlite3", ["-readonly", "-json", filename, sql], {
    timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  return JSON.parse(stdout || "[]");
}

function devinModel(model) {
  const swe = /^swe-2(?:(?:[.-])([01]))?(?:-(flash|ultrafast|lightning))?(?:-(low|medium|high|xhigh|max))?$/i.exec(model);
  return swe ? `swe-2.${swe[1] ?? "0"}${swe[2] ? "-" + swe[2].toLowerCase() : ""}` : model;
}

export async function readDevinUsage(filenames, { since, through, includePreviousDay = false }) {
  const start = Date.parse(since) / 1000;
  const until = Date.parse(through) / 1000 + 86_400;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(until) || start >= until) throw new Error("Invalid Devin usage dates.");
  // A generation started before midnight may be persisted after today's first
  // sync. Recalculate the whole previous snapshot, preserving the bootstrap floor.
  const from = includePreviousDay && start > Date.parse("2024-01-01") / 1000 ? start - 86_400 : start;

  for (const filename of filenames) {
    try {
      if (!(await stat(filename)).isFile()) continue;
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
      throw error;
    }
    const rows = await queryDatabase(filename, usageSql(from, until));
    const days = new Map();
    const sessions = new Map();
    for (const { day, sessionId, model, firstActivity, lastActivity, ...tokens } of rows) {
      const models = days.get(day) ?? new Map();
      const modelName = devinModel(model);
      const breakdown = models.get(modelName) ?? { modelName, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, requests: 0 };
      for (const [kind, count] of Object.entries(tokens)) breakdown[kind] += count;
      models.set(modelName, breakdown);
      days.set(day, models);
      const session = sessions.get(sessionId);
      sessions.set(sessionId, {
        first: Math.min(session?.first ?? firstActivity, firstActivity),
        last: Math.max(session?.last ?? lastActivity, lastActivity),
      });
    }
    return {
      daily: [...days].map(([period, models]) => ({
        period, agents: [{ agent: source, modelBreakdowns: [...models.values()] }],
      })),
      session: [...sessions].map(([period, { first, last }]) => ({
        agent: source, period,
        metadata: { firstActivity: new Date(first * 1000).toISOString(), lastActivity: new Date(last * 1000).toISOString() },
      })),
    };
  }
  return { daily: [], session: [] };
}
