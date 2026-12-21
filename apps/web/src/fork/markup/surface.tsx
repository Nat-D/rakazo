import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { Scan } from "lucide-react";
import type { PointerEvent, RefObject } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import type { Mark, Point, Tool } from "./drawing";
import { dimensions, draw, identity, imagePoint, pinch } from "./drawing";

export function Surface({
  source,
  canvas,
  marks,
  tool,
  color,
  commit,
  disabled,
  fail,
}: {
  source: HTMLImageElement;
  canvas: RefObject<HTMLCanvasElement | null>;
  marks: Mark[];
  tool: Tool;
  color: string;
  commit: (mark: Mark) => void;
  disabled: boolean;
  fail: () => void;
}) {
  const { t } = useLingui();
  const size = dimensions(source.naturalWidth, source.naturalHeight);
  const [view, setView] = useState(identity);
  const pointers = useRef(new Map<number, Point>());
  const stroke = useRef<Mark | null>(null);
  const [preview, setPreview] = useState<Mark | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  function abort() {
    stroke.current = null;
    setPreview(null);
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      pointers.current.clear();
      stroke.current = null;
      setPreview(null);
      setView(identity);
    });
    if (stage.current) observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = canvas.current;
    const ctx = node?.getContext("2d");
    if (!ctx || !node) {
      fail();
      return;
    }
    try {
      ctx.clearRect(0, 0, node.width, node.height);
      ctx.drawImage(source, 0, 0, node.width, node.height);
      for (const mark of marks) draw(ctx, mark);
      if (preview) draw(ctx, preview);
    } catch {
      fail();
    }
  }, [canvas, source, marks, preview, fail]);

  function point(event: PointerEvent) {
    return { x: event.clientX, y: event.clientY };
  }
  function position(event: PointerEvent) {
    const node = canvas.current;
    if (!node) return null;
    return imagePoint(point(event), node.getBoundingClientRect(), size);
  }
  function down(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, point(event));
    if (pointers.current.size > 1) {
      abort();
      return;
    }
    const p = position(event);
    if (p && p.x >= 0 && p.y >= 0 && p.x <= size.width && p.y <= size.height) {
      stroke.current = { points: [p], tool, color };
    }
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const active = pointers.current;
    if (!active.has(event.pointerId)) return;
    const before = Array.from(active.values());
    active.set(event.pointerId, point(event));
    if (active.size === 2) {
      const rect = event.currentTarget.getBoundingClientRect();
      const after = Array.from(active.values());
      setView((v) =>
        pinch(v, before, after, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }),
      );
      return;
    }
    const mark = stroke.current,
      p = position(event);
    if (!mark || !p || mark.tool === "text") return;
    if (mark.tool === "pen") mark.points.push(p);
    else mark.points[1] = p;
    setPreview({ ...mark });
  }
  function up(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId)) return;
    if (stroke.current) move(event);
    pointers.current.delete(event.pointerId);
    const mark = stroke.current;
    abort();
    if (mark && !disabled) commit(mark);
  }
  function lost(event: PointerEvent) {
    if (pointers.current.delete(event.pointerId)) abort();
  }
  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        ref={stage}
        role="application"
        aria-label={t`Drawing area`}
        className="flex min-w-0 flex-1 touch-none select-none items-center justify-center overflow-hidden bg-background cursor-crosshair"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onLostPointerCapture={lost}
        onPointerCancel={lost}
        onContextMenu={(e) => e.preventDefault()}
      >
        <canvas
          ref={canvas}
          {...size}
          aria-label={source.alt}
          className="pointer-events-none max-h-full max-w-full shrink-0"
          style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.zoom})` }}
        />
      </div>
      {view !== identity && (
        <Button
          aria-label={t`Reset zoom`}
          className="absolute end-2 top-2"
          size="icon"
          variant="floating"
          onClick={() => setView(identity)}
        >
          <Scan />
        </Button>
      )}
    </div>
  );
}
