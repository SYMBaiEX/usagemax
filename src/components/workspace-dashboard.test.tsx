import { ConvexProvider, ConvexReactClient } from "convex/react";
import { getFunctionName } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { WorkspaceDashboard } from "./workspace-dashboard";

vi.mock("convex/react", async (importOriginal) => {
  const convex = await importOriginal<typeof import("convex/react")>();
  const { useState } = await import("react");
  return {
    ...convex,
    useQueries: (queries: Parameters<typeof convex.useQueries>[0]) => {
      // Exercise the real hook's render-phase subscription update on a rerender.
      const [rerendered, setRerendered] = useState(false);
      if (!rerendered) setRerendered(true);
      return convex.useQueries(queries);
    },
  };
});

test.each(["loading", "error"] as const)("renders the dashboard when the Convex query is %s", (state) => {
  const client = new ConvexReactClient("https://example.convex.cloud");
  vi.spyOn(client, "watchQuery").mockImplementation((...[query]: Parameters<ConvexReactClient["watchQuery"]>) => ({
    onUpdate: () => () => {},
    journal: () => undefined,
    localQueryLogs: () => undefined,
    localQueryResult: () => {
      if (state === "error" && getFunctionName(query).startsWith("personal:dashboard")) {
        throw new Error("Analytics unavailable");
      }
      return undefined;
    },
  }));
  const html = renderToStaticMarkup(
    <ConvexProvider client={client}>
      <WorkspaceDashboard retentionDays={30} personal canExport canLink />
    </ConvexProvider>,
  );
  expect(html).toContain(state === "loading" ? "Loading usage overview" : "Period analytics are unavailable");
});
