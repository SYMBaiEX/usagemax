"use client";

import { memo, useId, useState, type CSSProperties, type PointerEvent } from "react";
import Link from "next/link";
import { workspaceUsageHref } from "@/lib/product-navigation";
import { compactNumber } from "@/lib/format";
import styles from "./workspace-usage-trend.module.css";

export type WorkspaceTrendDay = {
  day: string;
  tokens: number;
  costMicros: number | null;
  reported?: boolean;
  partialCost?: boolean;
};

const integer = new Intl.NumberFormat("en-US");
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const fullDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

function formatDay(day: string, format: Intl.DateTimeFormat) {
  return format.format(new Date(`${day}T00:00:00Z`));
}

function hasReport(day: WorkspaceTrendDay) {
  return day.reported ?? (day.tokens !== 0 || day.costMicros !== null);
}

function ceiling(value: number) {
  if (value <= 2) return value;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return ([1, 2, 5, 10].find((multiple) => multiple * magnitude >= value) ?? 10) * magnitude;
}

function axisCost(micros: number) {
  return micros >= 1_000_000_000 ? `$${compactNumber(micros / 1_000_000)}` : usd.format(micros / 1_000_000);
}

function TrackAxis({ title, maximum, format }: { title: string; maximum: number; format: (value: number) => string }) {
  return (
    <div className={styles.trackAxis}>
      <strong>{title}</strong>
      {maximum > 0 && <span className={styles.axisTop}>{format(maximum)}</span>}
      {maximum >= 4 && <span className={styles.axisMiddle}>{format(maximum / 2)}</span>}
      <span className={styles.axisBottom}>{format(0)}</span>
    </div>
  );
}

type Tracks = { days: WorkspaceTrendDay[]; previous?: WorkspaceTrendDay[] };

function linePath(values: (number | null)[], maximum: number) {
  return values.map((value, i) => {
    if (value === null) return "";
    const x = (i + .5) / values.length * 100;
    const y = 100 - (value / (maximum || 1)) * 100;
    // A tiny round-ended stroke also marks an isolated reported day.
    const point = values[i - 1] == null && values[i + 1] == null;
    return `${values[i - 1] == null ? "M" : "L"}${x.toFixed(3)},${y.toFixed(3)}${point ? "h.01" : ""}`;
  }).join(" ");
}

function PreviousLine({ values, maximum }: { values: (number | null)[]; maximum: number }) {
  const path = linePath(values, maximum);
  if (!path.trim()) return null;
  return (
    <svg className={styles.previousLine} viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
      <path d={path} fill="none" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

const TrendTracks = memo(function TrendTracks({ days, previous }: Tracks) {
  const all = previous ? [...days, ...previous] : days;
  const tokenMaximum = ceiling(Math.max(...all.map((day) => day.tokens)));
  const costMaximum = ceiling(Math.max(...all.map((day) => day.costMicros ?? 0)));
  const costPath = linePath(days.map(day => day.costMicros), costMaximum);

  return (
    <>
      <TrackAxis title="Tokens" maximum={tokenMaximum} format={compactNumber} />
      <div className={`${styles.track} ${styles.tokens}`} aria-hidden="true">
        {days.map((day) => (
          <span key={day.day} className={styles.tokenColumn}>
            {hasReport(day) && <i style={{ height: `${day.tokens / (tokenMaximum || 1) * 100}%` }} />}
          </span>
        ))}
        {previous && <PreviousLine values={previous.map(row => hasReport(row) ? row.tokens : null)} maximum={tokenMaximum} />}
      </div>
      <TrackAxis title="Tracked spend" maximum={costMaximum} format={axisCost} />
      <div className={`${styles.track} ${styles.spend}`} aria-hidden="true">
        {previous && <PreviousLine values={previous.map(row => row.costMicros)} maximum={costMaximum} />}
        {costPath.trim() ? (
          <>
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
              <path d={costPath} fill="none" vectorEffect="non-scaling-stroke" />
            </svg>
            {days.map((day, index) => day.costMicros !== null && (
              <i
                key={day.day}
                className={styles.spendDot}
                data-dense={(days.length > 30
                  && days[index - 1]?.costMicros != null
                  && days[index + 1]?.costMicros != null) || undefined}
                style={{ left: `${(index + 0.5) / days.length * 100}%`, bottom: `${day.costMicros / (costMaximum || 1) * 100}%` }}
              />
            ))}
          </>
        ) : previous?.some(row => row.costMicros !== null) ? null : <span className={styles.noSpend}>No spend values reported</span>}
      </div>
    </>
  );
});

export function WorkspaceUsageTrend({ days, previous, drillDown }: Tracks & { drillDown?: boolean }) {
  const instructions = useId();
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  if (!days.length) return null;

  const match = days.findIndex((day) => day.day === selectedDay);
  const latestReported = days.findLastIndex(hasReport);
  const selected = match >= 0 ? match : latestReported >= 0 ? latestReported : days.length - 1;
  const day = days[selected];
  const date = formatDay(day.day, fullDate);
  const tokens = hasReport(day) ? integer.format(day.tokens) : "Not reported";
  const cost = day.costMicros === null ? "Not reported" : usd.format(day.costMicros / 1_000_000);
  const prior = previous?.[selected];
  const priorLabel = prior && `${formatDay(prior.day, fullDate)} · ${hasReport(prior) ? integer.format(prior.tokens) + " tokens" : "No report"} · ${prior.costMicros === null ? "No price" : usd.format(prior.costMicros / 1e6) + (prior.partialCost ? " (partial)" : "")}`;
  const ticks = [...new Set([0, Math.round((days.length - 1) / 2), days.length - 1])];

  function selectWithPointer(event: PointerEvent<HTMLInputElement>) {
    if (event.pointerType === "touch" || event.buttons !== 0) return;
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (!width) return;
    const index = Math.min(days.length - 1, Math.max(0, Math.floor((event.clientX - left) * days.length / width)));
    setSelectedDay(days[index].day);
  }

  return (
    <div className={styles.timeline}>
      <div className={styles.readout}>
        <time dateTime={day.day}>{date} <span>UTC</span></time>
        <span><span className={styles.tokenKey} aria-hidden="true" /> Tokens <strong>{tokens}</strong></span>
        <span><span className={styles.spendKey} aria-hidden="true" /> Tracked spend <strong>{cost}{day.partialCost && day.costMicros !== null && " (partial)"}</strong></span>
      </div>
      {priorLabel && <div className={styles.prior}>Previous · {priorLabel}</div>}
      <div className={styles.chart} style={{ "--days": days.length } as CSSProperties}>
        <div className={styles.tracks} aria-hidden="true">
          <TrendTracks days={days} previous={previous} />
        </div>
        <div className={styles.interaction}>
          <span className={styles.selection} style={{ left: `${(selected + 0.5) / days.length * 100}%` }} aria-hidden="true" />
          <input
            type="range"
            min={0}
            max={days.length - 1}
            value={selected}
            aria-label="Inspect usage by day"
            aria-describedby={instructions}
            aria-valuetext={`${date} UTC, tokens ${tokens}, tracked spend ${cost}${day.partialCost ? " (partial)" : ""}${priorLabel ? `, previous ${priorLabel}` : ""}`}
            onChange={(event) => setSelectedDay(days[event.currentTarget.valueAsNumber].day)}
            onPointerMove={selectWithPointer}
          />
        </div>
        <div className={styles.dates} aria-hidden="true">
          {ticks.map((index) => (
            <span
              key={index}
              className={index === 0 ? styles.firstDate : index === days.length - 1 ? styles.lastDate : styles.centerDate}
              style={index > 0 && index < days.length - 1 ? { left: `${(index + 0.5) / days.length * 100}%` } : undefined}
            >
              {formatDay(days[index].day, shortDate)}
            </span>
          ))}
        </div>
      </div>
      <div className={styles.footer}>
        <p id={instructions} className={styles.instructions}>Select a day or use arrow keys. Gaps indicate missing values.</p>
        {drillDown && hasReport(day) && <Link prefetch={false} href={workspaceUsageHref({ from: day.day, through: day.day })}>
          View {formatDay(day.day, shortDate)}
        </Link>}
      </div>
    </div>
  );
}
