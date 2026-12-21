import { ARTIFACT_NAME_MAX_LENGTH } from "@rakazo/contracts";
import { preparedMarkup } from "./prepared";
export type Point = { x: number; y: number };
export type Tool = "pen" | "arrow" | "rectangle" | "text";
export type Mark = { tool: Tool; color: string; points: Point[]; text?: string };
export type View = { zoom: number; x: number; y: number };
export const identity: View = { zoom: 1, x: 0, y: 0 };

export function dimensions(width: number, height: number) {
  const scale = Math.min(
    1,
    4096 / Math.max(width, height),
    Math.sqrt(12_000_000 / (width * height)),
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

// Use the rendered canvas bounds, including centering, zoom and translation.
export function imagePoint(
  point: Point,
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  size: { width: number; height: number },
) {
  return {
    x: ((point.x - rect.left) * size.width) / rect.width,
    y: ((point.y - rect.top) * size.height) / rect.height,
  };
}

export function pinch(view: View, from: Point[], to: Point[], center: Point) {
  const span = ([a, b]: Point[]) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0);
  const mid = ([a, b]: Point[]) => ({
    x: ((a?.x ?? 0) + (b?.x ?? 0)) / 2,
    y: ((a?.y ?? 0) + (b?.y ?? 0)) / 2,
  });
  const zoom = Math.min(8, Math.max(1, (view.zoom * span(to)) / Math.max(1, span(from))));
  const start = mid(from),
    end = mid(to);
  return {
    zoom,
    x: end.x - center.x - ((start.x - center.x - view.x) * zoom) / view.zoom,
    y: end.y - center.y - ((start.y - center.y - view.y) * zoom) / view.zoom,
  };
}

export function draw(ctx: CanvasRenderingContext2D, mark: Mark) {
  const { points, tool, color } = mark;
  const a = points[0],
    b = points.at(-1);
  if (!a || !b) return;
  const { width, height } = ctx.canvas;
  const unit = Math.max(width, height) / 300;
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.lineWidth = unit;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  if (tool === "text") {
    const font = Math.min(unit * 10, height / 1.5);
    ctx.font = `${font}px sans-serif`;
    const text = mark.text ?? "";
    const x = Math.max(0, Math.min(a.x, width - ctx.measureText(text).width));
    ctx.fillText(text, x, Math.min(height - font * 0.25, Math.max(font, a.y)), width);
    return;
  }
  if (tool === "rectangle") ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
  if (tool === "pen") {
    for (const p of points) ctx.lineTo(p.x, p.y);
  }
  if (tool === "arrow") {
    ctx.lineTo(b.x, b.y);
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const length = Math.min(unit * 6, Math.hypot(b.x - a.x, b.y - a.y) * 0.5);
    for (const delta of [-0.5, 0.5]) {
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - length * Math.cos(angle + delta), b.y - length * Math.sin(angle + delta));
    }
  }
  ctx.stroke();
}

export async function flatten(canvas: HTMLCanvasElement, name: string) {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob?.size) throw new Error("PNG encoding failed");
  const suffix = "-markup.png";
  const stem = name.replace(/\.[^.]+$/, "").slice(0, ARTIFACT_NAME_MAX_LENGTH - suffix.length);
  return preparedMarkup(new File([blob], `${stem}${suffix}`, { type: blob.type }));
}
