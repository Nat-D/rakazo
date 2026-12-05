import { useState } from "react";
import { useEventListener } from "../../lib/use-event-listener";

/** From 768 px up the Focus board opens as a page; below it, the phone opens it in a sheet. */
export function useDesktopWidth(): boolean {
  const [query] = useState(() => window.matchMedia("(min-width: 768px)"));
  const [desktop, setDesktop] = useState(query.matches);
  useEventListener(query, "change", (event) => setDesktop(event.matches));
  return desktop;
}
