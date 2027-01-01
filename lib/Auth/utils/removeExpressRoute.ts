import { isDefined } from "prostgles-types";
import type { ExpressApp } from "../../RestApi";
import type { Express } from "express";
import { matchesRoute } from "./matchesRoute";

export const getRouter = (app: (ExpressApp | Express) & { lazyrouter?: () => void }) => {
  /* Express 4 defers creating the router until the first route is registered. */
  app.lazyrouter?.();
  const router = (app._router || app.router) as ExpressApp["_router"] | undefined;
  if (typeof router === "string") {
    throw new Error("app.router is a string");
  }
  const stack = router?.stack;

  if (!stack) {
    throw new Error("app._router or app.router is missing");
  }
  return {
    getStack: () => {
      const { stack } = router;
      if (!stack) {
        throw new Error("app._router.stack or app.router.stack is missing");
      }
      return stack;
    },
    router,
  };
};

/** Express appends routes and middleware synchronously. Track only this registration's layers. */
export const registerExpressRoutes = (app: Express, register: () => void) => {
  const { router, getStack } = getRouter(app);
  const stack = getStack();
  const start = stack.length;
  try {
    register();
  } catch (error) {
    stack.splice(start);
    throw error;
  }
  const layers = new Set(stack.slice(start));
  return () => {
    router.stack = getStack().filter((layer) => !layers.has(layer));
  };
};

export const removeExpressRoute = (
  app: ExpressApp | Express | undefined,
  _routePaths: (string | undefined)[],
  method?: "get" | "post" | "put" | "delete",
) => {
  if (!app) return;
  const routePaths = _routePaths.filter(isDefined);
  const { router, getStack } = getRouter(app);
  const newRoutes = getStack().filter((route) => {
    const path = route.route?.path;
    if (typeof path !== "string" || (method && !route.route?.methods?.[method])) {
      return true;
    }
    return !routePaths.some((routePath) => matchesRoute(routePath, path));
  });
  router.stack = newRoutes;
};
