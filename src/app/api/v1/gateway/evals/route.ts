import { forwardGatewayRequest } from "@/lib/gateway-api";

export function GET(request: Request) {
  return forwardGatewayRequest(request, "/v1/gateway/evals" + new URL(request.url).search);
}

export async function POST(request: Request) {
  return forwardGatewayRequest(request, "/v1/gateway/evals");
}
