import { createRouter } from "@tanstack/react-router";

import { AppErrorComponent } from "@/lib/error-component";

import { routeTree } from "./routeTree.gen";

export function getRouter() {
  return createRouter({
    routeTree,
    defaultErrorComponent: AppErrorComponent,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 30000,
    defaultStaleTime: 30000,
    defaultGcTime: 1000 * 60 * 5,
    scrollToTopSelectors: [".rail"],
  });
}
