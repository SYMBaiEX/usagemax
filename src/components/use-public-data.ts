"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { useConvex, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";

type Metric = "tokens" | "spend";
type Period = "7d" | "30d" | "all";
type Network = FunctionReturnType<typeof api.public.network>;
type Snapshot = FunctionReturnType<typeof api.public.profileSnapshot>;
type Ranking = {
  user: { login: string; name: string };
  verification: string;
  totalTokens: number;
  totalCostMicros: number;
  sessions: number;
  activeDays: number;
  lastEventAt: number;
  updatedAt: number;
  score: number;
};

// All viewers share the same anonymous CDN keys. Pause when hidden and
// serialize refreshes so a slow response can't overwrite a newer filter.
function usePublicRead<T>(path: string) {
  const [result, setResult] = useState<{ path: string; data: T | null }>();
  useEffect(() => {
    let timer: number | undefined;
    let active: AbortController | undefined;
    async function refresh() {
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
      if (document.hidden) {
        // A profile may opt out while the page is backgrounded.
        setResult(undefined);
        return;
      }
      const controller = new AbortController();
      active = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetch(path, {
          credentials: "omit",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Public data unavailable");
        const data = await response.json() as T;
        if (!controller.signal.aborted) setResult({ path, data });
      } catch {
        if (active === controller) setResult({ path, data: null });
      } finally {
        window.clearTimeout(timeout);
        if (active === controller) timer = window.setTimeout(refresh, 60_000);
      }
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
    };
  }, [path]);
  return result?.path === path ? result.data : undefined;
}

export function usePublicNetwork() {
  const value = usePublicRead<{ stats: Network }>("/api/stats");
  return value === null ? null : value?.stats;
}

export function usePublicRankings(period: Period, metric: Metric, limit: 5 | 100) {
  const path = "/api/leaderboard?" + new URLSearchParams({ window: period, metric, limit: String(limit) });
  const value = usePublicRead<{ leaderboard: Ranking[] }>(path);
  return value === null ? null : value?.leaderboard.map(({ user, ...row }) => ({
    ...row, handle: user.login, displayName: user.name, period, metric,
  }));
}

// Keep visibility reactive. A burst of uploads should read the large history
// once at the leading edge and once after the cooldown, never once per chunk.
export function useProfileHistory(handle: string) {
  const client = useConvex();
  const signal = useQuery(api.public.profileSignal, { handle });
  const key = signal ? JSON.stringify([handle, signal.created, signal.published]) : undefined;
  const revision = signal?.revision;
  const [history, setHistory] = useState<{ key: string; revision: string; data: Snapshot | Error; next: number }>();
  const current = history?.key === key ? history : undefined;
  const stale = current?.revision !== revision || current?.data instanceof Error;
  // Read the latest revision when the timer fires. Continuous telemetry must
  // not cancel an in-flight read before the user sees a first result.
  const read = useEffectEvent(async (controller: AbortController) => {
    if (!key || revision === undefined) return;
    let data: Snapshot | Error;
    try {
      data = await client.query(api.public.profileSnapshot, { handle, days: 365, includeLive: false });
    } catch {
      data = new Error("Could not refresh profile history");
    }
    if (!controller.signal.aborted) setHistory({ key, revision, data, next: Date.now() + 15_000 });
  });
  useEffect(() => {
    if (!key || !stale) return;
    const controller = new AbortController();
    let timer: number;
    let started = false;
    function schedule() {
      window.clearTimeout(timer);
      if (!document.hidden && !started) timer = window.setTimeout(() => {
        started = true;
        void read(controller);
      }, Math.max(0, (current?.next ?? 0) - Date.now()));
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [current, key, stale]);
  return signal === null ? null : current?.data;
}
