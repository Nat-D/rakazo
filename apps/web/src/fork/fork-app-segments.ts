import { getFocusEnabled } from "./focus/focus-switch";

/*
 * Fork only: first segments under /app that name a fork page, not a chat, like upstream's
 * reserved "board". The shell parses /app/<segment> as the bot it opens; read as a bot id, a fork
 * page's segment names a chat that is never listed, so a roster load landing while that page opens
 * "repairs" the route back to the first chat, undoing the click that opened it.
 *
 * "focus" is a page exactly while its route is registered (`useForkAppRailRoutes`): until the
 * server's switch is known, and while it is on. With the switch off, /app/focus is upstream's again.
 */
export function isForkAppSegment(segment: string) {
  return segment === "focus" && getFocusEnabled() !== false;
}
