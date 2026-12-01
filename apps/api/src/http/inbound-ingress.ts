import { requestLimitFromEnv, tooManyRequests } from "./rate-limit-env.js";
import { INBOUND_DELIVERY_ROUTES } from "./sessionless-routes.js";
import { windowCounter } from "./window-counter.js";

type Fetch<E> = (request: Request, env: E) => Response | Promise<Response>;

const routes = Object.keys(INBOUND_DELIVERY_ROUTES).map((key) => {
  const [method = "", path = ""] = key.split(" ");
  return { method, segments: path.split("/") };
});

/** Whether `method` and `pathname` name an inbound delivery: a webhook or a provider's event. */
export function isInboundDelivery(method: string, pathname: string): boolean {
  const segments = pathname.split("/");
  return routes.some(
    (route) =>
      (route.method === "ALL" || route.method === method) &&
      route.segments.length === segments.length &&
      route.segments.every((part, index) => {
        const given = segments[index] ?? "";
        return part.startsWith(":") ? given !== "" : part === given;
      }),
  );
}

const CEILING_WINDOW_MS = 60_000;
/** Requests a minute the public listener passes on, all inbound routes together. 0 turns it off. */
export const INBOUND_CEILING_DEFAULT = 600;

/**
 * The app as the public ingress sees it: inbound deliveries reach it unchanged, and every other
 * request (sign-in, the API, the web app) gets a bare 404, so a public tunnel exposes nothing else.
 *
 * Deliveries are also counted, all routes together, in a fixed one-minute window. Past the ceiling
 * a request gets a 429 before its body is read or anything is looked up, so an unauthenticated
 * flood costs the app almost nothing. Only this wrapper counts: the app port serves `fetch`
 * directly and is never throttled. Paths the wrapper refuses are not counted.
 */
export function inboundOnly<E>(
  fetch: Fetch<E>,
  options: { ceilingPerMinute?: number; now?: () => number } = {},
): Fetch<E> {
  const ceiling =
    options.ceilingPerMinute ??
    requestLimitFromEnv("INBOUND_CEILING_PER_MINUTE", INBOUND_CEILING_DEFAULT);
  const counted = windowCounter(CEILING_WINDOW_MS, options.now);
  return (request, env) => {
    if (!isInboundDelivery(request.method, new URL(request.url).pathname)) {
      return new Response("Not Found", { status: 404 });
    }
    if (ceiling > 0 && counted("inbound") > ceiling) {
      return tooManyRequests(CEILING_WINDOW_MS / 1000);
    }
    return fetch(request, env);
  };
}
