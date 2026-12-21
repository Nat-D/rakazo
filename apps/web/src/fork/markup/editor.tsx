import { useLingui } from "@lingui/react/macro";
import { Button, Dialog, DialogContent, DialogTitle, Input } from "@rakazo/ui-web";
import { ArrowUpRight, Pen, Redo2, Square, Trash2, Type, Undo2 } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { GalleryImage } from "../../pages/shell/chat/image-gallery";
import type { Mark, Tool } from "./drawing";
import { flatten } from "./drawing";
import type { Draft } from "./reply";
import { attachMarkup } from "./reply";
import { Surface } from "./surface";

export function MarkupEditor({
  source,
  draftKey,
  image,
  messageId,
  draft,
  cancel,
  close,
}: {
  source: HTMLImageElement;
  draftKey: string;
  image: GalleryImage;
  messageId: string;
  draft: Draft;
  cancel: () => void;
  close: () => void;
}) {
  const { t } = useLingui();
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState("red");
  const [history, setHistory] = useState<Mark[][]>(() => {
    const saved = draft.unfinished?.get(draftKey);
    return saved?.length ? [[], saved] : [[]];
  });
  const [index, setIndex] = useState(history.length - 1);
  const marks = history[index] ?? [];
  const [label, setLabel] = useState<Mark | null>(null);
  const [encoding, setEncoding] = useState(false);
  const [error, setError] = useState("");
  const [broken, setBroken] = useState(false);
  const fail = useCallback(() => setBroken(true), []);
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef<Draft | null>(null);
  useLayoutEffect(() => {
    latest.current = draft;
    return () => {
      latest.current = null;
    };
  }, [draft]);
  useLayoutEffect(() => {
    if (marks.length) draft.unfinished?.set(draftKey, marks);
    else draft.unfinished?.delete(draftKey);
  }, [draft.unfinished, draftKey, marks]);
  function save(next: Mark[]) {
    const updated = [...history.slice(Math.max(0, index - 99), index + 1), next];
    setHistory(updated);
    setIndex(updated.length - 1);
    setError("");
  }
  function dismiss() {
    if (!encoding && ((!marks.length && !label) || window.confirm(t`Discard markup?`))) {
      draft.unfinished?.delete(draftKey);
      cancel();
    }
  }
  async function reply() {
    if (!canvas.current || encoding) return;
    setEncoding(true);
    setError("");
    try {
      const file = await flatten(canvas.current, image.name);
      if (!latest.current) return;
      const chat = "botId" in image.target ? image.target.botId : image.target.groupId;
      const result = attachMarkup(latest.current, chat, messageId, file, () =>
        window.confirm(t`Replace the current reply target?`),
      );
      if (result === "ok") {
        draft.unfinished?.delete(draftKey);
        close();
        return;
      }
      if (result === "count") setError(t`Attachment limit reached. Remove an attachment first.`);
      if (result === "size") setError(t`The marked image exceeds the upload size limit.`);
      if (result === "unavailable") setError(t`Could not attach to this chat. Try again.`);
    } catch {
      setError(t`Could not export the image. Try again.`);
    } finally {
      setEncoding(false);
    }
  }
  const tools = [
    ["pen", Pen, t`Pen`],
    ["arrow", ArrowUpRight, t`Arrow`],
    ["rectangle", Square, t`Rectangle`],
    ["text", Type, t`Text`],
  ] as const;
  const colors = [
    ["red", t`Red`],
    ["blue", t`Blue`],
    ["green", t`Green`],
    ["black", t`Black`],
    ["white", t`White`],
  ] as const;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        size="2xl"
        showCloseButton={false}
        className="max-h-[96dvh] max-w-[96vw] sm:max-w-[min(96vw,68rem)]"
      >
        <DialogTitle className="sr-only">{t`Markup`}</DialogTitle>
        <div className="flex items-center justify-between p-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={encoding}
            onClick={dismiss}
          >{t`Cancel`}</Button>
          <div className="flex">
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Undo`}
              disabled={encoding || !!label || !index}
              onClick={() => setIndex(index - 1)}
            >
              <Undo2 />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Redo`}
              disabled={encoding || !!label || index === history.length - 1}
              onClick={() => setIndex(index + 1)}
            >
              <Redo2 />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Clear`}
              disabled={encoding || !!label || !marks.length}
              onClick={() => save([])}
            >
              <Trash2 />
            </Button>
          </div>
        </div>
        <Surface
          source={source}
          canvas={canvas}
          tool={tool}
          color={color}
          marks={marks}
          commit={(mark) => (mark.tool === "text" ? setLabel(mark) : save([...marks, mark]))}
          disabled={encoding || !!label}
          fail={fail}
        />
        {(error || broken) && (
          <p role="alert" className="px-3 pt-2 text-label text-destructive">
            {broken ? t`Cannot draw on this image.` : error}
          </p>
        )}
        {label ? (
          <form
            className="flex gap-1 p-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (label.text?.trim()) {
                save([...marks, label]);
                setLabel(null);
              }
            }}
          >
            <Input
              autoFocus
              aria-label={t`Text`}
              maxLength={120}
              value={label.text ?? ""}
              onChange={(e) => setLabel({ ...label, text: e.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              onClick={() => setLabel(null)}
            >{t`Cancel`}</Button>
            <Button type="submit" disabled={!label.text?.trim()}>{t`Add`}</Button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 p-2">
            <div className="flex">
              {tools.map(([id, Icon, title]) => (
                <Button
                  key={id}
                  size="icon"
                  variant={tool === id ? "default" : "ghost"}
                  title={title}
                  aria-label={title}
                  aria-pressed={tool === id}
                  onClick={() => setTool(id)}
                >
                  <Icon />
                </Button>
              ))}
            </div>
            <div className="flex">
              {colors.map(([id, title]) => (
                <Button
                  key={id}
                  size="icon"
                  variant="ghost"
                  title={title}
                  aria-label={title}
                  aria-pressed={color === id}
                  onClick={() => setColor(id)}
                >
                  <span
                    style={{ backgroundColor: id }}
                    className={`size-5 rounded-full border ${color === id ? "ring-2 ring-foreground ring-offset-2 ring-offset-dialog" : ""}`}
                  />
                </Button>
              ))}
            </div>
            <Button
              disabled={!marks.length || encoding || broken}
              onClick={reply}
            >{t`Reply with markup`}</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
