import { createRouter } from "@tanstack/react-router";

import { AppErrorComponent } from "@/lib/error-component";
import { attachNavigationTransition } from "@/lib/navigation-transition";
import { registerClientRouter } from "@/lib/router-invalidation";

import { routeTree } from "./routeTree.gen";

export function getRouter() {
  const router = createRouter({
    routeTree,
    defaultErrorComponent: AppErrorComponent,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 30000,
    scrollToTopSelectors: [".rail"],
  });

  if (typeof window !== "undefined") {
    registerClientRouter(router);
    attachNavigationTransition(router);
  }

  return router;
}
