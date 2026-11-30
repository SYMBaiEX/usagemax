// Generated from the UsageMax OpenAPI gateway contract. Run bun run gateway:generate.
export interface paths {
    "/api/v1/gateway/receipts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read a bounded slice of private settlements for the report key's project. The inclusive UTC range can cover up to 31 days. */
        get: operations["listGatewayReceipts"];
        put?: never;
        /** @description Write settled requests to the project attached to the ingest key. Repeated revisions with identical data are idempotent. Later revisions can add evidence. */
        post: operations["writeGatewayReceipts"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/gateway/receipts/{requestId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read a single settlement with the project's report key. */
        get: operations["getGatewayReceipt"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/gateway/receipt-validation": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Check candidate receipts against the ingestion contract using an ingest key. Each result identifies the zero-based input position. Ingestion handles retention and revision checks. */
        post: operations["validateGatewayReceipts"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/gateway/evals": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read the latest 20 retained evaluation runs in the report key's project. */
        get: operations["listGatewayEvalRuns"];
        put?: never;
        /** @description Save a content-free eval result in the ingest key's project. Retrying identical evidence with the same run ID is idempotent. An optional baseline checks quality for matching routes and cases. */
        post: operations["publishGatewayEvalRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/gateway/operations": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read project-scoped inference analytics, recent traces and scheduled alert history. Up to 2,000 newest retained receipts are analyzed over an inclusive UTC range of up to 31 days. */
        get: operations["readGatewayOperations"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/gateway/status": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Check connectivity and the scope of a project gateway key. */
        get: operations["getGatewayStatus"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        GatewayReceiptValidation: {
            /** @description True when every receipt passes validation. */
            valid: boolean;
            results: ({
                index: number;
                /** @constant */
                valid: true;
            } | {
                index: number;
                /** @constant */
                valid: false;
                /** @constant */
                error: "invalid_gateway_receipt";
            })[];
        };
        GatewayEvalRun: {
            runId: string;
            baselineRunId?: string;
            report: {
                /** @enum {string} */
                mode: "fixture" | "sonnely";
                dataset: string;
                datasetVersion: string;
                evaluator: string;
                routes: {
                    id: string;
                    provider: string;
                    model: string;
                    passed: number;
                    total: number;
                    results: {
                        caseId: string;
                        passed: boolean;
                        inputTokens: number;
                        outputTokens: number;
                        /** @description Settled customer charge in USD millionths, as submitted by the runner. */
                        chargedMicrousd: number;
                        latencyMs: number;
                    }[];
                }[];
            };
        };
        GatewayEvalReceipt: {
            runId: string;
            /** @enum {string} */
            status: "accepted" | "replay";
            gate: {
                passed: boolean;
                regressions: {
                    routeId: string;
                    caseId: string;
                }[];
            } | null;
        };
        GatewayEvalHistory: {
            runs: {
                runId: string;
                baselineRunId?: string;
                report: {
                    /** @enum {string} */
                    mode: "fixture" | "sonnely";
                    dataset: string;
                    datasetVersion: string;
                    evaluator: string;
                    routes: {
                        id: string;
                        provider: string;
                        model: string;
                        passed: number;
                        total: number;
                        results: {
                            caseId: string;
                            passed: boolean;
                            inputTokens: number;
                            outputTokens: number;
                            /** @description Settled customer charge in USD millionths, as submitted by the runner. */
                            chargedMicrousd: number;
                            latencyMs: number;
                        }[];
                    }[];
                };
                /** @description Unix epoch in milliseconds. */
                createdAt: number;
                gate: {
                    passed: boolean;
                    regressions: {
                        routeId: string;
                        caseId: string;
                    }[];
                } | null;
            }[];
        };
        GatewayReceipt: {
            /** @constant */
            schemaVersion: 1;
            requestId: string;
            revision: number;
            provider: string;
            model: string;
            resolvedModel?: string;
            traceId?: string;
            trace?: {
                /** @enum {string} */
                billingStatus: "final" | "pending";
                spans: components["schemas"]["GatewaySpan"][];
            };
            /** @enum {string} */
            status: "ok" | "error" | "cancelled";
            /** @description Unix epoch in milliseconds. */
            settledAt: number;
            /** @description Unix epoch in milliseconds. */
            startedAt?: number;
            /** @description Unix epoch in milliseconds. */
            firstTokenAt?: number;
            stream?: boolean;
            /** @constant */
            currency: "USD";
            /** @description USD nanodollars. A null value means this amount was unavailable. */
            customerChargeNanos: number | null;
            /** @description USD nanodollars. A null value means this amount was unavailable. */
            providerCostNanos: number | null;
            /** @enum {string} */
            providerCostBasis: "provider_reported" | "invoice_confirmed" | "estimated" | "unknown";
            usage: {
                inputTokens?: number;
                outputTokens?: number;
                cacheReadTokens?: number;
                cacheWriteTokens?: number;
                reasoningTokens?: number;
                reportedTotalTokens?: number;
                unclassifiedTokens?: number;
            };
        };
        GatewaySpan: {
            spanId: string;
            parentSpanId?: string;
            /** @enum {string} */
            kind: "request" | "reservation" | "provider" | "verification" | "settlement" | "recovery";
            /** @description Unix epoch in milliseconds. */
            startedAt: number;
            /** @description Unix epoch in milliseconds. */
            endedAt: number;
            /** @enum {string} */
            status: "ok" | "error";
            httpStatus?: number;
            provider?: string;
            model?: string;
            /** @enum {string} */
            outcome?: "success" | "http_error" | "transport_error" | "invalid_response" | "verification_failed" | "incomplete_stream";
        };
        GatewayMetrics: {
            requests: number;
            errors: number;
            cancelled: number;
            pendingBilling: number;
            providerAttempts: number;
            providerErrors: number;
            traces: number;
            inputTokens: number;
            outputTokens: number;
            cachedTokens: number;
            reasoningTokens: number;
            costCovered: number;
            marginCovered: number;
            invoiceConfirmed: number;
            key: string;
            /** @description Sum of reported customer charges in integer USD nanodollars. Use chargeCovered to interpret coverage. */
            customerChargeNanos: string;
            /** @description Receipts with a recorded customer charge, including a reported zero. */
            chargeCovered?: number;
            /** @description Integer USD nanodollars encoded as a string. */
            knownProviderCostNanos: string;
            /** @description Integer USD nanodollars encoded as a string. */
            coveredMarginNanos: string;
            latency: {
                samples: number;
                p50: number;
                p95: number;
                p99: number;
            } | null;
            firstToken: {
                samples: number;
                p50: number;
                p95: number;
                p99: number;
            } | null;
            providerLatency: {
                samples: number;
                p50: number;
                p95: number;
                p99: number;
            } | null;
        };
        GatewayOperations: {
            /** Format: date */
            from: string;
            /** Format: date */
            through: string;
            /** @description Unix epoch in milliseconds. */
            retainedFromAt: number;
            /** @description Unix epoch in milliseconds. */
            generatedAt: number;
            latestReceiptAt: number | null;
            latestRequestId: string | null;
            truncated: boolean;
            groupsTruncated: boolean;
            limit: number;
            overall: components["schemas"]["GatewayMetrics"];
            daily: components["schemas"]["GatewayMetrics"][];
            providers: components["schemas"]["GatewayMetrics"][];
            models: components["schemas"]["GatewayMetrics"][];
            recent: {
                requestId: string;
                provider: string;
                model: string;
                /** @description Unix epoch in milliseconds. */
                settledAt: number;
                /** @enum {string} */
                status: "ok" | "error" | "cancelled";
                hasTrace: boolean;
            }[];
            alerts: {
                evaluatedAt: number | null;
                truncated: boolean;
                items: {
                    key: string;
                    provider: string;
                    samples: number;
                    observed: number;
                    /** @enum {string} */
                    rule: "provider_errors" | "slow_provider" | "billing_pending";
                    /** @description Unix epoch in milliseconds. */
                    openedAt: number;
                    /** @description Unix epoch in milliseconds. */
                    updatedAt: number;
                    /** @description Unix epoch in milliseconds. */
                    resolvedAt?: number;
                }[];
            };
        };
        GatewayStatus: {
            /** @constant */
            ok: true;
            /** @enum {string} */
            scope: "ingest" | "report";
            lastSuccessAt: number | null;
        };
        GatewayWriteResult: {
            results: {
                requestId: string;
                revision: number;
                /** @enum {string} */
                status: "accepted" | "replay" | "stale" | "conflict";
            }[];
        };
        GatewayReport: {
            receipts: components["schemas"]["GatewayReceipt"][];
            truncated: boolean;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    listGatewayReceipts: {
        parameters: {
            query: {
                from: string;
                through: string;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Project receipts and coverage. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayReport"];
                };
            };
            /** @description Invalid receipt, request ID, or report filters. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    writeGatewayReceipts: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    receipts: components["schemas"]["GatewayReceipt"][];
                };
            };
        };
        responses: {
            /** @description Per-receipt results. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayWriteResult"];
                };
            };
            /** @description Invalid receipt, request ID, or report filters. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Body exceeds 64 KiB. */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Use application/json. */
            415: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    getGatewayReceipt: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                requestId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The latest settled request revision. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        receipt: components["schemas"]["GatewayReceipt"];
                    };
                };
            };
            /** @description Invalid receipt, request ID, or report filters. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The request was not found in this project. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    validateGatewayReceipts: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    receipts: components["schemas"]["GatewayReceipt"][];
                };
            };
        };
        responses: {
            /** @description Validation results in input order. The endpoint does not store receipts or echo input fields. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayReceiptValidation"];
                };
            };
            /** @description Invalid batch envelope or JSON. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Body exceeds 64 KiB. */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Use application/json. */
            415: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    listGatewayEvalRuns: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Retained hosted evaluation runs, newest first. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayEvalHistory"];
                };
            };
            /** @description This endpoint does not accept query parameters. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    publishGatewayEvalRun: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["GatewayEvalRun"];
            };
        };
        responses: {
            /** @description Stored run and its hosted quality gate, when a baseline was requested. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayEvalReceipt"];
                };
            };
            /** @description Invalid eval run. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The baseline run is absent or expired in this project. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The run ID conflicts with stored evidence, or the baseline has a different mode, dataset, evaluator, routes, or cases. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Body exceeds 64 KiB. */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Use application/json. */
            415: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    readGatewayOperations: {
        parameters: {
            query: {
                from: string;
                through: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Gateway operations and reporting coverage. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayOperations"];
                };
            };
            /** @description Invalid receipt, request ID, or report filters. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
    getGatewayStatus: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Scope and latest successful ingestion or read, where available. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["GatewayStatus"];
                };
            };
            /** @description Invalid receipt, request ID, or report filters. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Invalid, revoked, or inactive gateway key. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The gateway key lacks the required scope. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description Project key rate limit reached. Retry with backoff. */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The UsageMax gateway service is unavailable. */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
        };
    };
}
