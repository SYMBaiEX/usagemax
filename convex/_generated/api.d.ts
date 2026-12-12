/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as account from "../account.js";
import type * as activity from "../activity.js";
import type * as billing from "../billing.js";
import type * as budgets from "../budgets.js";
import type * as cliRelease from "../cliRelease.js";
import type * as collectorAccess from "../collectorAccess.js";
import type * as connections from "../connections.js";
import type * as coverageAlerts from "../coverageAlerts.js";
import type * as crons from "../crons.js";
import type * as device_name from "../device_name.js";
import type * as devices from "../devices.js";
import type * as finance from "../finance.js";
import type * as gatewayAlertContract from "../gatewayAlertContract.js";
import type * as gatewayContract from "../gatewayContract.js";
import type * as gatewayCredentials from "../gatewayCredentials.js";
import type * as gatewayEvalContract from "../gatewayEvalContract.js";
import type * as gatewayEvals from "../gatewayEvals.js";
import type * as gatewayHttp from "../gatewayHttp.js";
import type * as gatewayMetrics from "../gatewayMetrics.js";
import type * as gatewayOperations from "../gatewayOperations.js";
import type * as gatewayReceipts from "../gatewayReceipts.js";
import type * as gatewayTraceContract from "../gatewayTraceContract.js";
import type * as http from "../http.js";
import type * as imports from "../imports.js";
import type * as lib from "../lib.js";
import type * as maintenance from "../maintenance.js";
import type * as migrations from "../migrations.js";
import type * as modelCoverage from "../modelCoverage.js";
import type * as officialPriceCatalog from "../officialPriceCatalog.js";
import type * as officialPricing from "../officialPricing.js";
import type * as officialPricingLookup from "../officialPricingLookup.js";
import type * as officialPricingSchema from "../officialPricingSchema.js";
import type * as organizationActions from "../organizationActions.js";
import type * as personal from "../personal.js";
import type * as pricingBackfill from "../pricingBackfill.js";
import type * as pricingFeeds from "../pricingFeeds.js";
import type * as productAnalytics from "../productAnalytics.js";
import type * as productPolicy from "../productPolicy.js";
import type * as productSchema from "../productSchema.js";
import type * as providerActions from "../providerActions.js";
import type * as providerMath from "../providerMath.js";
import type * as providerUsage from "../providerUsage.js";
import type * as providerUsageContract from "../providerUsageContract.js";
import type * as public_ from "../public.js";
import type * as rateLimits from "../rateLimits.js";
import type * as refreshOfficialPricing from "../refreshOfficialPricing.js";
import type * as retention from "../retention.js";
import type * as savings from "../savings.js";
import type * as snapshotPricing from "../snapshotPricing.js";
import type * as snapshots from "../snapshots.js";
import type * as supplementalPriceCatalog from "../supplementalPriceCatalog.js";
import type * as telemetry from "../telemetry.js";
import type * as tokenBuckets from "../tokenBuckets.js";
import type * as verifiedModelPricing from "../verifiedModelPricing.js";
import type * as workos from "../workos.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  account: typeof account;
  activity: typeof activity;
  billing: typeof billing;
  budgets: typeof budgets;
  cliRelease: typeof cliRelease;
  collectorAccess: typeof collectorAccess;
  connections: typeof connections;
  coverageAlerts: typeof coverageAlerts;
  crons: typeof crons;
  device_name: typeof device_name;
  devices: typeof devices;
  finance: typeof finance;
  gatewayAlertContract: typeof gatewayAlertContract;
  gatewayContract: typeof gatewayContract;
  gatewayCredentials: typeof gatewayCredentials;
  gatewayEvalContract: typeof gatewayEvalContract;
  gatewayEvals: typeof gatewayEvals;
  gatewayHttp: typeof gatewayHttp;
  gatewayMetrics: typeof gatewayMetrics;
  gatewayOperations: typeof gatewayOperations;
  gatewayReceipts: typeof gatewayReceipts;
  gatewayTraceContract: typeof gatewayTraceContract;
  http: typeof http;
  imports: typeof imports;
  lib: typeof lib;
  maintenance: typeof maintenance;
  migrations: typeof migrations;
  modelCoverage: typeof modelCoverage;
  officialPriceCatalog: typeof officialPriceCatalog;
  officialPricing: typeof officialPricing;
  officialPricingLookup: typeof officialPricingLookup;
  officialPricingSchema: typeof officialPricingSchema;
  organizationActions: typeof organizationActions;
  personal: typeof personal;
  pricingBackfill: typeof pricingBackfill;
  pricingFeeds: typeof pricingFeeds;
  productAnalytics: typeof productAnalytics;
  productPolicy: typeof productPolicy;
  productSchema: typeof productSchema;
  providerActions: typeof providerActions;
  providerMath: typeof providerMath;
  providerUsage: typeof providerUsage;
  providerUsageContract: typeof providerUsageContract;
  public: typeof public_;
  rateLimits: typeof rateLimits;
  refreshOfficialPricing: typeof refreshOfficialPricing;
  retention: typeof retention;
  savings: typeof savings;
  snapshotPricing: typeof snapshotPricing;
  snapshots: typeof snapshots;
  supplementalPriceCatalog: typeof supplementalPriceCatalog;
  telemetry: typeof telemetry;
  tokenBuckets: typeof tokenBuckets;
  verifiedModelPricing: typeof verifiedModelPricing;
  workos: typeof workos;
  workspaces: typeof workspaces;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
