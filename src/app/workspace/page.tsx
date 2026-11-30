import type { Metadata } from "next";
import { withAuth } from "@workos-inc/authkit-nextjs";
import { redirect } from "next/navigation";
import type { AuthSearch } from "@/lib/auth-flow";
import { signInHref, workspaceRoute } from "@/lib/product-navigation";
import { WorkspaceView } from "@/components/workspace-view";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Workspace",
  robots: { index: false, follow: false },
};
export default async function WorkspacePage({ searchParams }: { searchParams: Promise<AuthSearch> }) {
  const search = await searchParams;
  const { tab, usageFilters, href } = workspaceRoute(search);
  const { user } = await withAuth();
  if (!user) redirect(signInHref(href));
  return <WorkspaceView tab={tab} usageFilters={usageFilters} billingStatus={typeof search.billing === "string" ? search.billing : undefined} />;
}
