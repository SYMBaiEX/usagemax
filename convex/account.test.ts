import { beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";

import schema from "./schema";
import { api, internal } from "./_generated/api";
import { sha256 } from "./lib";

const modules = import.meta.glob("./**/*.ts");

describe("WorkOS-backed accounts", () => {
  let t: ReturnType<typeof convexTest>;

  beforeEach(() => {
    t = convexTest(schema, modules);
  });

  test("creates a private profile for an authenticated identity", async () => {
    const session = t.withIdentity({
      subject: "user_01USAGEMAX",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01USAGEMAX",
      name: "Ada Builder",
      email: "ada@example.com",
      pictureUrl: "https://avatars.githubusercontent.com/u/1?v=4",
    });

    await expect(session.mutation(api.account.ensureProfile, { handle: "Ada-Builds" })).resolves.toEqual({
      handle: "ada-builds",
      created: true,
    });
    const account = await session.query(api.account.current, {});
    expect(account?.profile).toMatchObject({ handle: "ada-builds", isPublic: false, isVerified: false });
  });

  test("counts similar signups once even when creation is retried", async () => {
    for (const suffix of ["123", "132", "231", "213", "312", "321"]) {
      const session = t.withIdentity({ subject: "user_" + suffix, issuer: "https://api.workos.com/" });
      const args = { handle: "company-" + suffix };
      await session.mutation(api.account.ensureProfile, args);
      await session.mutation(api.account.ensureProfile, args);
    }
    expect((await t.query(api.public.network, {})).profiles).toBe(6);
  });

  test("limits the shared session to the selected profile handle", async () => {
    const identity = { subject: "session-test", issuer: "test", tokenIdentifier: "test|session-test" };
    const session = t.withIdentity(identity);
    expect(await t.query(api.account.session, {})).toBeNull();
    expect(await session.query(api.account.session, {})).toEqual({ profile: null });
    await session.mutation(api.account.ensureProfile, { handle: "my-private-account" });
    await session.action(api.account.createCollector, { name: "Private computer" });
    const company = t.withIdentity({ ...identity, org_id: "org_session", role: "owner" });
    expect(await company.query(api.account.session, {})).toEqual({ profile: null });
    await company.mutation(api.account.ensureProfile, { handle: "my-private-company" });
    expect(await company.query(api.account.session, {})).toEqual({ profile: { handle: "my-private-company" } });
    await company.mutation(api.workspaces.selectPersonal, { personal: true });
    expect(await company.query(api.account.session, {})).toEqual({ profile: { handle: "my-private-account" } });
  });

  test("unchanged workspace visits do not rewrite identity timestamps but changed claims apply immediately", async () => {
    const identity = { subject: "org-test", issuer: "test", tokenIdentifier: "test|org-test", org_id: "org_test", role: "owner" };
    const session = t.withIdentity(identity);
    await session.mutation(api.account.ensureProfile, { handle: "company-owner" });
    const recent = Date.now() - 60_000;
    const { userId, memberId } = await t.run(async (ctx) => {
      const user = (await ctx.db.query("users").unique())!;
      const member = (await ctx.db.query("workspaceMemberships").unique())!;
      await ctx.db.patch(user._id, { lastSeenAt: recent, updatedAt: recent });
      await ctx.db.patch(member._id, { lastSyncedAt: recent, updatedAt: recent });
      return { userId: user._id, memberId: member._id };
    });
    await session.mutation(api.workspaces.bootstrap, {});
    expect(await t.run((ctx) => ctx.db.get(userId))).toMatchObject({ lastSeenAt: recent, updatedAt: recent });
    expect(await t.run((ctx) => ctx.db.get(memberId))).toMatchObject({ lastSyncedAt: recent, updatedAt: recent });
    expect((await t.run((ctx) => ctx.db.get(memberId)))?.permissions).toBeUndefined();
    const noGrants = t.withIdentity({ ...identity, permissions: [] });
    await noGrants.mutation(api.workspaces.bootstrap, {});
    expect((await t.run((ctx) => ctx.db.get(memberId)))?.permissions).toEqual([]);
    await expect(noGrants.query(api.personal.summary, {})).rejects.toThrow("FORBIDDEN");
    await session.mutation(api.workspaces.bootstrap, {});
    expect((await t.run((ctx) => ctx.db.get(memberId)))?.permissions).toBeUndefined();
    const changed = t.withIdentity({ ...identity, name: "Updated", role: "member", permissions: ["collectors:self"] });
    await changed.mutation(api.workspaces.bootstrap, {});
    expect(await t.run((ctx) => ctx.db.get(userId))).toMatchObject({ name: "Updated" });
    expect(await t.run((ctx) => ctx.db.get(memberId))).toMatchObject({ role: "member", permissions: ["collectors:self"] });
    await expect(changed.query(api.personal.summary, {})).rejects.toThrow("FORBIDDEN");
  });

  test("the workspace shell omits unrelated data while selected sections and existing clients retain access", async () => {
    const session = t.withIdentity({ subject: "shell", issuer: "test", tokenIdentifier: "test|shell" });
    await session.mutation(api.account.ensureProfile, { handle: "shell-test" });
    const { workspace } = await session.query(api.workspaces.overview, { section: "shell" });
    await session.mutation(api.workspaces.createTeam, { name: "Team", description: "" });
    await session.mutation(api.workspaces.saveProject, { name: "Project", key: "project", costCenter: "", archived: false });
    await t.run((ctx) => ctx.db.insert("workspaceBilling", {
      workspaceId: workspace.id, stripeCustomerId: "cus_test", tier: "team", status: "active", updatedAt: 1, createdAt: 1,
    }));
    const all = await session.query(api.workspaces.overview, {});
    expect(all.teams).toHaveLength(1);
    expect(all.projects).toHaveLength(1);
    expect(all.billing?.stripeCustomerId).toBe("cus_test");
    for (const section of ["shell", "teams", "billing"] as const) {
      expect(await session.query(api.workspaces.overview, { section })).toEqual({
        ...all, teams: section === "teams" ? all.teams : [], projects: [],
        billing: section === "billing" ? all.billing : null,
      });
    }
  });

  test("does not let a new identity claim another first-party profile handle", async () => {
    const owner = t.withIdentity({
      subject: "user_01OWNER",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01OWNER",
    });
    await owner.mutation(api.account.ensureProfile, { handle: "established-builder" });
    const session = t.withIdentity({
      subject: "user_01ATTACKER",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01ATTACKER",
    });
    await expect(session.mutation(api.account.ensureProfile, { handle: "established-builder" })).rejects.toThrow(
      "PROFILE_UNAVAILABLE",
    );
  });

  test("requires a verified session for account mutations", async () => {
    await expect(t.mutation(api.account.ensureProfile, { handle: "no-session" })).rejects.toThrow("AUTH_REQUIRED");
  });

  test("issues collector secrets once and supports rotation and revocation", async () => {
    const session = t.withIdentity({
      subject: "user_01COLLECTOR",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01COLLECTOR",
      name: "Collector Owner",
      email: "collector@example.com",
    });
    await session.mutation(api.account.ensureProfile, { handle: "collector-owner" });

    const created = await session.action(api.account.createCollector, { name: "Quiet laptop" });
    expect(created.token).toMatch(/^umx_[a-f0-9]{64}$/);
    let account = await session.query(api.account.current, {});
    expect(account?.collectors).toHaveLength(1);
    expect(account?.collectors[0]).toMatchObject({ name: "Quiet laptop", keyPrefix: created.keyPrefix });
    expect(account?.collectors[0]).not.toHaveProperty("keyHash");
    const collectorPage = await session.query(api.account.listCollectors, { paginationOpts: { numItems: 20, cursor: null } });
    expect(collectorPage.page).toHaveLength(1);
    expect(collectorPage.page[0]).toMatchObject({ name: "Quiet laptop", keyPrefix: created.keyPrefix });
    expect(collectorPage.page[0]).not.toHaveProperty("keyHash");

    const rotated = await session.action(api.account.rotateCollector, { collectorId: created.collectorId });
    expect(rotated.token).not.toBe(created.token);
    account = await session.query(api.account.current, {});
    expect(account?.collectors[0]).toMatchObject({ name: "Quiet laptop", keyPrefix: rotated.keyPrefix });

    await session.mutation(api.account.revokeCollector, { collectorId: created.collectorId });
    account = await session.query(api.account.current, {});
    expect(account?.collectors[0]?.revokedAt).toBeTypeOf("number");
  });

  test("emergency-revokes every active collector in one workspace", async () => {
    const session = t.withIdentity({
      subject: "user_01EMERGENCY",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01EMERGENCY",
      name: "Security Admin",
      email: "security@example.com",
    });
    await session.mutation(api.account.ensureProfile, { handle: "security-admin" });
    await session.action(api.account.createCollector, { name: "Production CI" });
    await session.action(api.account.createCollector, { name: "Compromised laptop" });

    const result = await session.mutation(api.account.revokeAllCollectors, {});
    expect(result).toEqual({ revoked: 2 });
    const account = await session.query(api.account.current, {});
    expect(account?.collectors).toHaveLength(2);
    expect(account?.collectors.every((collector) => typeof collector.revokedAt === "number")).toBe(true);

    const second = await session.mutation(api.account.revokeAllCollectors, {});
    expect(second).toEqual({ revoked: 0 });
  });

  test("caps only unused unexpired link codes for the issuing member after heavy churn", async () => {
    const session = t.withIdentity({ subject: "link-limit", issuer: "test", org_id: "org_codes", role: "admin" });
    await session.mutation(api.account.ensureProfile, { handle: "link-limit" });
    const now = Date.now();
    await t.run(async ctx => {
      const profile = (await ctx.db.query("profiles").unique())!;
      const user = (await ctx.db.query("users").unique())!;
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert("deviceLinkCodes", {
          workspaceId: profile.workspaceId, profileId: profile._id, userId: user._id,
          codeHash: `old-${i}`, codePrefix: "UMX", deviceName: "Old", createdAt: now - 1000,
          ...(i % 2 ? { usedAt: now, expiresAt: now + 600_000 } : { expiresAt: now - 1 }),
        });
      }
    });
    for (let i = 0; i < 3; i++) await session.action(api.account.createDeviceLink, { name: "Current" });
    await expect(session.action(api.account.createDeviceLink, { name: "Excess" })).rejects.toThrow("LINK_CODE_LIMIT_REACHED");
    const member = t.withIdentity({ subject: "another-member", issuer: "test", org_id: "org_codes", role: "member" });
    await member.mutation(api.account.ensureProfile, { handle: "ignored" });
    await expect(member.action(api.account.createDeviceLink, { name: "Allowed" })).resolves.toHaveProperty("code");
  });

  test("members can review and cancel only their own unused links, without returning a code", async () => {
    const admin = t.withIdentity({ subject: "link-admin", issuer: "test", org_id: "org_links", role: "admin" });
    await admin.mutation(api.account.ensureProfile, { handle: "pairing-guard" });
    const member = t.withIdentity({ subject: "link-member", issuer: "test", org_id: "org_links", role: "member" });
    await member.mutation(api.account.ensureProfile, { handle: "ignored" });
    const link = await member.action(api.account.createDeviceLink, { name: "Notebook" });
    const args = { linkId: link.linkId };
    expect((await admin.query(api.account.current, {}))?.pendingLinks).toEqual([]);
    expect((await member.query(api.account.current, {}))?.pendingLinks).toEqual([
      { id: link.linkId, deviceName: "Notebook", expiresAt: link.expiresAt },
    ]);
    await expect(admin.mutation(api.account.cancelDeviceLink, args)).rejects.toThrow("LINK_UNAVAILABLE");
    await member.mutation(api.account.cancelDeviceLink, args);
    expect(await member.query(api.account.deviceLinkStatus, args)).toBeNull();
    await expect(t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(link.code), keyHash: "ignored", keyPrefix: "umx", now: Date.now(),
    })).rejects.toThrow("INVALID_LINK_CODE");
  });

  test("an emergency cutoff invalidates all members' links even before the first upload and immediately frees slots", async () => {
    const admin = t.withIdentity({ subject: "admin", issuer: "test", org_id: "org_cutoff", role: "admin" });
    await admin.mutation(api.account.ensureProfile, { handle: "cutoff" });
    const member = t.withIdentity({ subject: "member", issuer: "test", org_id: "org_cutoff", role: "member" });
    await member.mutation(api.account.ensureProfile, { handle: "ignored" });
    const issue = () => member.action(api.account.createDeviceLink, { name: "Notebook" });
    const redeem = async (code: string) => t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(code), keyHash: "key", keyPrefix: "umx", now: Date.now(),
    });
    const first = await issue();
    await issue();
    await issue();
    await expect(admin.mutation(api.account.revokeAllCollectors, {})).resolves.toEqual({ revoked: 0 });
    expect(await member.query(api.account.deviceLinkStatus, { linkId: first.linkId })).toBeNull();
    expect((await member.query(api.account.current, {}))?.pendingLinks).toEqual([]);
    await expect(redeem(first.code)).rejects.toThrow("INVALID_LINK_CODE");
    const fresh = await issue();
    await expect(redeem(fresh.code)).resolves.toHaveProperty("collectorId");
    await expect(member.mutation(api.account.cancelDeviceLink, { linkId: fresh.linkId })).rejects.toThrow("LINK_UNAVAILABLE");
    const stale = await issue();
    await t.run(async ctx => {
      const link = await ctx.db.get(stale.linkId);
      const membership = (await ctx.db.query("workspaceMemberships").take(2))
        .find(row => row.userId === link!.userId && row.workspaceId === link!.workspaceId);
      await ctx.db.patch(membership!._id, { role: "viewer", authorizationChangedAt: Date.now() + 1000 });
    });
    await expect(redeem(stale.code)).rejects.toThrow("INVALID_LINK_CODE");
  });

  test("counts all active installations after revocations, including relinks at capacity", async () => {
    const session = t.withIdentity({ subject: "device-limit", issuer: "test" });
    await session.mutation(api.account.ensureProfile, { handle: "device-limit" });
    const now = Date.now();
    const revokedHash = "retired";
    const activeId = await t.run(async ctx => {
      const profile = (await ctx.db.query("profiles").unique())!;
      let last;
      for (let i = 0; i < 51; i++) {
        last = await ctx.db.insert("collectors", {
          workspaceId: profile.workspaceId, profileId: profile._id, name: "Device",
          keyHash: `key-${i}`, keyPrefix: "umx", scopes: ["telemetry:write"], createdAt: now,
          installationIdHash: i === 0 ? revokedHash : `hash-${i}`,
          ...(i < 26 ? { revokedAt: now } : {}),
        });
      }
      return last!;
    });
    const link = await session.action(api.account.createDeviceLink, { name: "Replacement" });
    const redeem = async (installationIdHash: string) => t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(link.code), keyHash: "replacement", keyPrefix: "umx", installationIdHash, now: Date.now(),
    });
    await expect(session.action(api.account.createCollector, { name: "Excess" })).rejects.toThrow("COLLECTOR_LIMIT_REACHED");
    await expect(redeem("new")).rejects.toThrow("COLLECTOR_LIMIT_REACHED");
    await expect(redeem(revokedHash)).rejects.toThrow("COLLECTOR_LIMIT_REACHED");
    expect(await redeem("hash-50")).toMatchObject({ collectorId: activeId });
    await session.mutation(api.account.revokeCollector, { collectorId: activeId });
    await expect(session.action(api.account.createCollector, { name: "Allowed" })).resolves.toHaveProperty("token");
  });

  test("emergency revocation is atomic up to the full enterprise device allowance", async () => {
    const db = convexTest({ schema, modules, transactionLimits: true });
    const session = db.withIdentity({ subject: "emergency", issuer: "test" });
    await session.mutation(api.account.ensureProfile, { handle: "emergency" });
    await db.run(async ctx => {
      const profile = (await ctx.db.query("profiles").unique())!;
      await ctx.db.patch(profile.workspaceId, { plan: "enterprise" });
      for (let i = 0; i < 5000; i++) {
        await ctx.db.insert("collectors", {
          workspaceId: profile.workspaceId, profileId: profile._id, name: "Device " + i,
          keyHash: i.toString(16).padStart(64, "0"), keyPrefix: "umx", scopes: ["telemetry:write"],
          createdAt: 1, lastSeenAt: 2, lastSuccessAt: 2, installationIdHash: i.toString(16).padStart(64, "0"),
        });
      }
    });
    expect(await session.mutation(api.account.revokeAllCollectors, {})).toEqual({ revoked: 5000 });
    expect(await session.mutation(api.account.revokeAllCollectors, {})).toEqual({ revoked: 0 });
  }, 15_000);

  test("deletion recovery skips closed requests and continues past the first ten open jobs", async () => {
    vi.useFakeTimers();
    try {
      const session = t.withIdentity({ subject: "due-delete", issuer: "test" });
      await session.mutation(api.account.ensureProfile, { handle: "due-delete" });
      const now = Date.now();
      await t.run(async ctx => {
        const profile = (await ctx.db.query("profiles").unique())!;
        const user = (await ctx.db.query("users").unique())!;
        for (let i = 0; i < 32; i++) {
          await ctx.db.insert("accountDeletionRequests", {
            workspaceId: profile.workspaceId, userId: user._id, requestedAt: now - 1000,
            scheduledFor: i === 31 ? now + 100_000 : now - 100 + i, stage: "complete",
            ...(i < 10 ? { completedAt: now - 50 } : i < 20 ? { cancelledAt: now - 50 } : {}),
          });
        }
      });
      expect(await t.mutation(internal.account.processDueDeletionRequests, {})).toEqual({ queued: 10 });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const rows = await t.run(ctx => ctx.db.query("accountDeletionRequests").take(32));
      expect(rows.filter(row => row.completedAt)).toHaveLength(21);
      expect(rows.filter(row => row.cancelledAt)).toHaveLength(10);
      expect(rows.filter(row => !row.cancelledAt && !row.completedAt)).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  test("exchanges a short-lived device code once without storing either plaintext secret", async () => {
    const session = t.withIdentity({
      subject: "user_01PAIRING",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01PAIRING",
      name: "Pairing Owner",
      email: "pairing@example.com",
    });
    await session.mutation(api.account.ensureProfile, { handle: "pairing-owner" });
    const link = await session.action(api.account.createDeviceLink, { name: "Studio PC" });
    expect(link.code).toMatch(/^UMX-[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}$/);
    expect(link.expiresAt).toBeGreaterThan(Date.now());

    const token = `umx_${"a".repeat(64)}`;
    const redeemed = await t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(link.code),
      keyHash: await sha256(token),
      keyPrefix: token.slice(0, 12),
      name: "Studio PC",
      platform: "win32",
      cliVersion: "0.1.0",
      now: Date.now(),
    });
    expect(redeemed.handle).toBe("pairing-owner");
    expect(redeemed.deviceName).toBe("Studio PC");
    const account = await session.query(api.account.current, {});
    expect(account?.collectors[0]).toMatchObject({ name: "Studio PC", platform: "win32", cliVersion: "0.1.0" });
    expect(JSON.stringify(account)).not.toContain(token);
    await expect(t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(link.code),
      keyHash: "replacement-hash",
      keyPrefix: "umx_replace",
      name: "Replay",
      now: Date.now(),
    })).rejects.toThrow("INVALID_LINK_CODE");
  });

  test("uses the name from the account link when the CLI does not override it", async () => {
    const session = t.withIdentity({
      subject: "user_01LINK_NAME",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01LINK_NAME",
    });
    await session.mutation(api.account.ensureProfile, { handle: "link-name" });
    const link = await session.action(api.account.createDeviceLink, { name: "Work laptop" });
    const token = `umx_${"b".repeat(64)}`;
    const redeemed = await t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(link.code),
      keyHash: await sha256(token),
      keyPrefix: token.slice(0, 12),
      now: Date.now(),
    });
    expect(redeemed.deviceName).toBe("Work laptop");
    expect((await session.query(api.account.current, {}))?.collectors[0]?.name).toBe("Work laptop");
  });

  test("preserves the account name when an older CLI sends its Windows default", async () => {
    const session = t.withIdentity({
      subject: "user_01LEGACY_LINK_NAME",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01LEGACY_LINK_NAME",
    });
    await session.mutation(api.account.ensureProfile, { handle: "legacy-link-name" });
    const link = await session.action(api.account.createDeviceLink, { name: "Work laptop" });
    const token = `umx_${"c".repeat(64)}`;
    const redeemed = await t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(link.code),
      keyHash: await sha256(token),
      keyPrefix: token.slice(0, 12),
      name: "Windows PC",
      platform: "win32",
      cliVersion: "0.3.3",
      now: Date.now(),
    });
    expect(redeemed.deviceName).toBe("Work laptop");
    expect((await session.query(api.account.current, {}))?.collectors[0]?.name).toBe("Work laptop");
  });

  test("relinks one installation by rotating its collector instead of duplicating it", async () => {
    const session = t.withIdentity({
      subject: "user_01STABLE_DEVICE",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01STABLE_DEVICE",
    });
    await session.mutation(api.account.ensureProfile, { handle: "stable-device" });
    const installationIdHash = await sha256("machine-local-random-id");
    const firstLink = await session.action(api.account.createDeviceLink, { name: "Original name" });
    const first = await t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(firstLink.code),
      keyHash: "first-key-hash",
      keyPrefix: "umx_first",
      name: "Original name",
      installationIdHash,
      now: Date.now(),
    });
    await t.run(async ctx => {
      const collector = (await ctx.db.get(first.collectorId))!;
      await ctx.db.patch(first.collectorId, {
        lastSyncRunId: "failed", lastSyncPhase: "failed", coverageStatus: "complete",
        lastFullSyncAt: Date.now(), sourceCount: 2, snapshotBaselineMode: "native",
      });
      await ctx.db.insert("snapshotRuns", {
        workspaceId: collector.workspaceId, profileId: collector.profileId, collectorId: first.collectorId,
        runId: "failed", mode: "full", status: "failed", sourceCount: 2, partitionCount: 2,
        acceptedPartitions: 1, changedRows: 0, correctionRows: 0, inventoryComplete: true,
        inventoryErrors: 0, inventoryTruncated: false, parserCoverageCertified: true,
        startedAt: Date.now(), updatedAt: Date.now(),
      });
    });
    expect((await session.query(api.account.current, {}))?.coverage).toMatchObject({
      deviceName: "Original name", phase: "failed", status: "partial",
    });
    const secondLink = await session.action(api.account.createDeviceLink, { name: "Renamed in UI" });
    const second = await t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(secondLink.code),
      keyHash: "second-key-hash",
      keyPrefix: "umx_second",
      name: "Renamed in UI",
      installationIdHash,
      now: Date.now() + 1,
    });
    expect(second.collectorId).toBe(first.collectorId);
    const account = await session.query(api.account.current, {});
    expect(account?.collectors).toHaveLength(1);
    expect(account?.collectors[0]).toMatchObject({ name: "Renamed in UI", keyPrefix: "umx_second", coverageStatus: "not_assessed" });
    expect(account?.collectors[0]?.lastSyncPhase).toBeUndefined();
    expect(account?.coverage).toBeNull();
    expect(await session.query(api.account.deviceLinkStatus, { linkId: firstLink.linkId })).toBeNull();
    expect(await t.run(async ctx => (await ctx.db.get(first.collectorId))?.snapshotBaselineMode)).toBe("native");
  });

  test("restores only request-revoked collectors when deletion is cancelled", async () => {
    const session = t.withIdentity({
      subject: "user_01RECOVERY",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01RECOVERY",
    });
    await session.mutation(api.account.ensureProfile, { handle: "recovery-owner" });
    const collector = await session.action(api.account.createCollector, { name: "Recovery collector" });
    const pending = await session.action(api.account.createDeviceLink, { name: "Not yet linked" });
    const request = await session.mutation(api.account.requestAccountDeletion, { confirmation: "delete my account" });
    expect(request.scheduledFor).toBeGreaterThan(Date.now());
    expect((await session.query(api.account.current, {}))?.collectors[0]?.revokedAt).toBeTypeOf("number");
    expect((await session.query(api.account.current, {}))?.deletionRequest?.canCancel).toBe(true);
    expect((await session.query(api.workspaces.overview, { section: "billing" })).deletionPending).toBe(true);
    await expect(session.action(api.account.createDeviceLink, { name: "Another device" })).rejects.toThrow("ACCOUNT_DELETION_PENDING");
    await expect(session.action(api.account.createCollector, { name: "Another collector" })).rejects.toThrow("ACCOUNT_DELETION_PENDING");
    await expect(session.action(api.account.rotateCollector, { collectorId: collector.collectorId })).rejects.toThrow("ACCOUNT_DELETION_PENDING");
    await expect(session.mutation(api.account.setProfileVisibility, { isPublic: true })).rejects.toThrow("ACCOUNT_DELETION_PENDING");
    await expect(session.mutation(api.account.updateProfile, { displayName: "Profile change", bio: "" })).rejects.toThrow("ACCOUNT_DELETION_PENDING");
    await expect(t.mutation(internal.account.redeemDeviceLink, {
      codeHash: await sha256(pending.code),
      keyHash: "blocked-key-hash",
      keyPrefix: "umx_blocked",
      name: "Already issued",
      now: Date.now(),
    })).rejects.toThrow("INVALID_LINK_CODE");
    await expect(session.mutation(api.account.cancelAccountDeletion, {})).resolves.toEqual({ cancelled: true });
    expect(await session.query(api.account.deviceLinkStatus, { linkId: pending.linkId })).toBeNull();
    const restored = (await session.query(api.account.current, {}))?.collectors[0];
    expect(restored).toMatchObject({ id: collector.collectorId });
    expect(restored).not.toHaveProperty("revokedAt");
    expect((await session.query(api.workspaces.overview, { section: "billing" })).deletionPending).toBe(false);
    await expect(session.action(api.account.createDeviceLink, { name: "Resumed" })).resolves.toHaveProperty("linkId");
  });

  test("isolates personal and WorkOS organization workspaces for the same user", async () => {
    const baseIdentity = {
      subject: "user_01MULTITENANT",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01MULTITENANT",
      name: "Multi Tenant Admin",
      email: "admin@example.com",
    };
    const personal = t.withIdentity(baseIdentity);
    await personal.mutation(api.account.ensureProfile, { handle: "personal-usage" });

    const organization = t.withIdentity({
      ...baseIdentity,
      org_id: "org_01ENTERPRISE",
      role: "admin",
      roles: ["admin"],
      permissions: ["workspace:manage", "profile:manage", "collectors:manage", "data:export"],
    });
    await organization.mutation(api.account.ensureProfile, { handle: "acme-usage" });

    expect((await personal.query(api.account.current, {}))?.profile?.handle).toBe("personal-usage");
    const orgAccount = await organization.query(api.account.current, {});
    expect(orgAccount?.profile?.handle).toBe("acme-usage");
    expect(orgAccount?.workspace).toMatchObject({ kind: "organization", role: "admin", plan: "team" });
    expect(orgAccount?.capabilities["collectors:manage"]).toBe(true);
    await personal.mutation(api.account.requestAccountDeletion, { confirmation: "delete my account" });
    expect((await organization.query(api.account.current, {}))?.deletionRequest).toBeNull();
    await expect(organization.action(api.account.createDeviceLink, { name: "Work laptop" })).resolves.toHaveProperty("linkId");
  });

  test("uses current WorkOS role claims to enforce organization permissions", async () => {
    const admin = t.withIdentity({
      subject: "user_01ORGADMIN",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01ORGADMIN",
      org_id: "org_01RBAC",
      role: "admin",
    });
    await admin.mutation(api.account.ensureProfile, { handle: "rbac-workspace" });

    const member = t.withIdentity({
      subject: "user_01ORGMEMBER",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01ORGMEMBER",
      org_id: "org_01RBAC",
      role: "member",
    });
    await expect(member.mutation(api.account.ensureProfile, { handle: "ignored-handle" })).resolves.toEqual({
      handle: "rbac-workspace",
      created: false,
    });
    expect((await member.query(api.account.current, {}))?.capabilities["profile:manage"]).toBe(false);
    await expect(member.mutation(api.account.updateProfile, { displayName: "Escalated", bio: "" })).rejects.toThrow("FORBIDDEN");
    await expect(member.action(api.account.createCollector, { name: "My device" })).resolves.toHaveProperty("token");
    await expect(member.query(api.account.auditLog, { paginationOpts: { numItems: 25, cursor: null } })).rejects.toThrow("FORBIDDEN");

    const delegated = t.withIdentity({
      subject: "user_01ORGMEMBER",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01ORGMEMBER",
      org_id: "org_01RBAC",
      role: "member",
      permissions: ["collectors:manage"],
    });
    await expect(delegated.action(api.account.createCollector, { name: "Delegated collector" })).resolves.toMatchObject({
      keyPrefix: expect.stringMatching(/^umx_/),
    });
    await expect(admin.action(api.account.exportAccount, {})).resolves.toMatchObject({
      profile: { handle: "rbac-workspace" },
    });
    const audit = await admin.query(api.account.auditLog, { paginationOpts: { numItems: 25, cursor: null } });
    expect(audit.page.map((event) => event.action)).toEqual(expect.arrayContaining([
      "profile.created",
      "collector.created",
      "workspace.exported",
    ]));
  });

  test("does not let an unprovisioned organization member claim a workspace", async () => {
    const member = t.withIdentity({
      subject: "user_01UNPROVISIONED",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01UNPROVISIONED",
      org_id: "org_01UNKNOWN",
      role: "member",
    });
    await expect(member.mutation(api.account.ensureProfile, { handle: "unclaimed-company" })).rejects.toThrow(
      "ORGANIZATION_NOT_PROVISIONED",
    );
  });

  test("treats explicit WorkOS permissions as authoritative", async () => {
    const session = t.withIdentity({
      subject: "user_01LIMITEDADMIN",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01LIMITEDADMIN",
      org_id: "org_01LIMITED",
      role: "admin",
      permissions: ["workspace:manage", "profile:manage"],
    });
    await session.mutation(api.account.ensureProfile, { handle: "limited-admin" });
    const account = await session.query(api.account.current, {});
    expect(account?.capabilities["profile:manage"]).toBe(true);
    expect(account?.capabilities["collectors:manage"]).toBe(false);
    await expect(session.action(api.account.createCollector, { name: "Denied collector" })).rejects.toThrow("FORBIDDEN");
  });

  test("rejects collector controls across WorkOS organization boundaries", async () => {
    const first = t.withIdentity({
      subject: "user_01TENANTA",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01TENANTA",
      org_id: "org_01TENANTA",
      role: "admin",
    });
    const second = t.withIdentity({
      subject: "user_01TENANTB",
      issuer: "https://api.workos.com/",
      tokenIdentifier: "https://api.workos.com/|user_01TENANTB",
      org_id: "org_01TENANTB",
      role: "admin",
    });
    await first.mutation(api.account.ensureProfile, { handle: "tenant-a" });
    await second.mutation(api.account.ensureProfile, { handle: "tenant-b" });
    const foreignCollector = await second.action(api.account.createCollector, { name: "Tenant B collector" });

    await expect(first.action(api.account.rotateCollector, { collectorId: foreignCollector.collectorId })).rejects.toThrow(
      "COLLECTOR_NOT_FOUND",
    );
    await expect(first.mutation(api.account.renameCollector, {
      collectorId: foreignCollector.collectorId,
      name: "Cross-tenant rename",
    })).rejects.toThrow("COLLECTOR_NOT_FOUND");
    await expect(first.mutation(api.account.revokeCollector, { collectorId: foreignCollector.collectorId })).rejects.toThrow(
      "COLLECTOR_NOT_FOUND",
    );
  });
});
