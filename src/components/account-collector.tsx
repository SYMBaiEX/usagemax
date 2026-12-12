import type { FunctionReturnType } from "convex/server";
import type { api } from "../../convex/_generated/api";

type Account = NonNullable<FunctionReturnType<typeof api.account.current>>;
type LinkStatus = FunctionReturnType<typeof api.account.deviceLinkStatus>;
type Collector = Account["collectors"][number];

export const launchers = { npm: "npx --yes usagemax", Bun: "bunx usagemax", Installed: "usagemax" };
export type Launcher = keyof typeof launchers;

export function absoluteTime(value?: number) {
  if (!value) return "Never";
  return new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

export function PairingCommand({ runner, code, expiresAt, status, now, copied, copy }: {
  runner: Launcher;
  code: string;
  expiresAt: number;
  status: LinkStatus | undefined;
  now: number;
  copied: boolean;
  copy: (command: string) => void;
}) {
  if (status === null) return <p className="account-link-message" role="status">This link is no longer active.</p>;
  if (status?.redeemedAt) {
    const failed = status.syncPhase === "failed" || (status.failedAt ?? 0) > (status.firstUploadAt ?? 0);
    return (
      <div className="account-link-message" role="status">
        <strong>{status.collectorName || "Computer"} linked</strong>
        {failed ? <p>Sync interrupted. Check the device with <code>{launchers[runner]} doctor --deep</code>, then retry with <code>{launchers[runner]} sync --full --explain</code>.</p>
          : status.firstUploadAt ? <p>First sync confirmed. <a href="#account-coverage">Review data coverage</a></p>
          : <p>Waiting for the first completed sync. If the command stopped, run <code>{launchers[runner]} sync --full</code> on this computer.</p>}
      </div>
    );
  }
  if (now >= expiresAt) return <p className="account-link-message" role="status">This command expired. Generate a new command above.</p>;
  const command = `${launchers[runner]} link ${code}`;
  return (
    <div className="link-command">
      <div><span>Run in a terminal on the computer you want to link</span><code>{command}</code></div>
      <button className="button button-dark" onClick={() => copy(command)} type="button">{copied ? "Copied" : "Copy command"}</button>
      <small>One use only · Expires {absoluteTime(expiresAt)} · Keep this command private</small>
    </div>
  );
}

export function AutomaticSync({ runner }: { runner: Launcher }) {
  return (
    <details className="account-automatic">
      <summary>Automatic sync <span>Optional · Every 15 minutes</span></summary>
      <p>Linking runs a single sync. For scheduled updates, run these commands on the linked computer using a permanent CLI installation.</p>
      {runner !== "Installed" && <code>{runner === "npm" ? "npm install -g usagemax" : "bun install -g usagemax"}</code>}
      <code>usagemax service install</code>
      <code>usagemax service status</code>
      <p>Stop scheduled uploads with <code>usagemax service uninstall</code>.</p>
    </details>
  );
}

const coverageLabels = {
  not_assessed: "Not assessed",
  complete: "Parser-certified retained history",
  unverified: "Parser coverage not certified",
  partial: "Partial history",
};

type Inventory = Pick<Collector, "inventoryComplete" | "inventoryTruncated" | "inventoryErrors">;

function inventoryIssue(inventory: Inventory) {
  return inventory.inventoryComplete === false || Boolean(inventory.inventoryTruncated || inventory.inventoryErrors);
}

function collectorLabel(collector: Collector) {
  if (collector.lastSyncPhase === "scanning") return "Scanning";
  if (collector.lastSyncPhase === "uploading") return "Uploading";
  if (inventoryIssue(collector)) return "Partial source inventory";
  // This projection has no scan mode. An incremental upload is partial by
  // design, even when every source was readable.
  if (collector.coverageStatus === "partial" && collector.inventoryComplete && collector.lastSyncPhase === "complete") {
    return "Latest scan complete";
  }
  return coverageLabels[collector.coverageStatus];
}

function scanLabel(coverage: NonNullable<Account["coverage"]>) {
  if (inventoryIssue(coverage)) return "Partial source inventory";
  if (coverage.mode === "incremental") return "Incremental sync complete";
  if (coverage.mode === "archives") return "Archive scan complete";
  if (coverage.status === "complete") return coverageLabels.complete;
  if (coverage.status === "unverified") return coverageLabels.unverified;
  return coverageLabels.partial;
}

export function CollectorHealth({ collector, runner }: { collector: Collector; runner?: Launcher }) {
  if (collector.revokedAt || !collector.platform) return null;
  const failed = collector.lastSyncPhase === "failed" || (collector.lastFailureAt ?? 0) > (collector.lastSuccessAt ?? 0);
  return (
    <details className="collector-health" open={failed || undefined}>
      <summary>Sync details <span>{failed ? "Needs attention" : collectorLabel(collector)}</span></summary>
      <dl>
        <div><dt>Last contact</dt><dd>{absoluteTime(collector.lastSeenAt)}</dd></div>
        <div><dt>Last full sync</dt><dd>{absoluteTime(collector.lastFullSyncAt)}</dd></div>
        <div><dt>Last reported sources</dt><dd>{collector.sourceCount ?? "Unknown"}</dd></div>
        {collector.lastFailureAt && <div><dt>Last interruption</dt><dd>{absoluteTime(collector.lastFailureAt)}</dd></div>}
        {collector.inventoryErrors !== undefined && <div><dt>Inventory errors</dt><dd>{collector.inventoryErrors}</dd></div>}
        {collector.unresolvedCorrections !== undefined && <div><dt>Pending corrections</dt><dd>{collector.unresolvedCorrections}</dd></div>}
      </dl>
      {collector.inventoryTruncated && <p>The inventory was truncated. Some sources may be missing.</p>}
      {failed && runner && <p>Run <code>{launchers[runner]} doctor --deep</code> on this computer. Retry with <code>{launchers[runner]} sync --full --explain</code>.</p>}
    </details>
  );
}

export function Coverage({ coverage, runner }: { coverage: Account["coverage"]; runner?: Launcher }) {
  const failed = coverage?.phase === "failed";
  const complete = coverage?.phase === "complete";
  const needsAttention = !complete || inventoryIssue(coverage);
  const status = !coverage ? "Coverage not assessed" : failed ? "Sync interrupted"
    : !complete ? "Sync in progress" : coverage.completedAt ? absoluteTime(coverage.completedAt) : "Sync complete";
  return (
    <details className="coverage-summary account-coverage" id="account-coverage" open={failed || undefined}>
      <summary>
        <span><i className={needsAttention ? "is-partial" : ""} /><strong>Coverage and reconciliation</strong></span>
        <span>{status}</span>
      </summary>
      <div>
        {coverage ? <dl>
          <div><dt>Computer</dt><dd>{coverage.deviceName}</dd></div>
          <div><dt>Status</dt><dd>{!complete ? status : scanLabel(coverage)}</dd></div>
          <div><dt>Range</dt><dd>{coverage.from || "unknown"} → {coverage.to || "unknown"}</dd></div>
          <div><dt>Sources</dt><dd>{coverage.sourceCount}</dd></div>
          <div><dt>Partitions</dt><dd>{coverage.acceptedPartitions} / {coverage.partitionCount}</dd></div>
          <div><dt>Corrections</dt><dd>{coverage.correctionRows} authoritative revision{coverage.correctionRows === 1 ? "" : "s"}</dd></div>
        </dl> : <p>Coverage appears after a computer completes its first sync.</p>}
        {complete && coverage.mode === "incremental" && !needsAttention && <p>Only recent changes were checked. Earlier uploads are still included in your totals.</p>}
        {runner && <p>Check retained history with <code>{launchers[runner]} doctor --deep</code>.<br />Reconcile usage with <code>{launchers[runner]} sync --full --explain</code>.</p>}
      </div>
    </details>
  );
}
