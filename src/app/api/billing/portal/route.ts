import { withAuth } from "@workos-inc/authkit-nextjs";
import { fetchQuery } from "convex/nextjs";
import { NextResponse } from "next/server";
import { api } from "../../../../../convex/_generated/api";
import { billingFailure, billingWorkspaceHref } from "@/lib/billing-navigation";
import { billingAccountHref } from "@/lib/product-navigation";
import { appOrigin, stripeClient } from "@/lib/stripe";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const origin = appOrigin(request);
  const fail = (code: string, status: number) => billingFailure(request, origin, code, status);
  const { accessToken } = await withAuth();
  if (!accessToken)
    return fail("unauthorized", 401);
  try {
    const options = { token: accessToken };
    const params = new URL(request.url).searchParams;
    const { workspace, capabilities, billing } = await fetchQuery(api.workspaces.overview, { section: "billing" }, options);
    if (!capabilities["billing:manage"] || !capabilities["billing:read"])
      return fail("billing_access_required", 403);
    if (params.has("workspace") && params.get("workspace") !== workspace.id)
      return fail("billing_workspace_changed", 409);
    if (!billing?.stripeCustomerId)
      return fail("billing_not_started", 409);
    const destination = params.get("flow") === "account" ? billingAccountHref : billingWorkspaceHref;
    const session = await stripeClient().billingPortal.sessions.create({
      customer: billing.stripeCustomerId,
      return_url: `${origin}${destination}`,
    });
    return NextResponse.redirect(session.url, 303);
  } catch {
    return fail("billing_portal_unavailable", 503);
  }
}
