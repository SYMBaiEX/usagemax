import { apiError } from "@/lib/api-response";
import { forwardGatewayRequest, hasGatewayAuthorization } from "@/lib/gateway-api";

export function GET(request: Request) {
  if (hasGatewayAuthorization(request) && new URL(request.url).searchParams.size) {
    return apiError("invalid_gateway_eval_filters", 400);
  }
  return forwardGatewayRequest(request, "/v1/gateway/evals");
}

export async function POST(request: Request) {
  return forwardGatewayRequest(request, "/v1/gateway/evals");
}
