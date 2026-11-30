import { collectorCors, forwardCollectorRequest } from "@/lib/collector-api";
import { MAX_PROVIDER_UPLOAD_BYTES } from "../../../../../../convex/providerUsageContract";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return forwardCollectorRequest(request, {
    path: "/v2/usage/providers",
    maxBytes: MAX_PROVIDER_UPLOAD_BYTES,
    auth: "required",
    device: "required",
    requireJson: true,
  });
}

export const OPTIONS = collectorCors;
