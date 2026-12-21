import { useLingui } from "@lingui/react/macro";
import { attachmentMaxCount } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import type { SyntheticEvent } from "react";
import { useContext, useState } from "react";
import type { GalleryImage } from "../../pages/shell/chat/image-gallery";
import { MarkupEditor } from "./editor";
import { MarkupDraft } from "./reply";

export function useMarkup(image: GalleryImage | undefined, key: string, close: () => void) {
  const { t } = useLingui();
  const draft = useContext(MarkupDraft);
  const [loaded, setLoaded] = useState<{ key: string; source: HTMLImageElement } | null>(null);
  const [editing, setEditing] = useState(false);
  if (!draft || !image?.messageId) return {};
  const source = loaded?.key === key ? loaded.source : null;
  function onLoad(event: SyntheticEvent) {
    if (event.target instanceof HTMLImageElement && event.target.naturalWidth)
      setLoaded({ key, source: event.target });
  }
  function start() {
    if (!draft) return;
    if (draft.composer.activePendingAttachments.length >= attachmentMaxCount(draft.me)) {
      window.alert(t`Attachment limit reached. Remove an attachment first.`);
      return;
    }
    setEditing(true);
  }
  return {
    onLoad,
    button: source && (
      <Button
        size="sm"
        variant="floating"
        className="absolute start-2 top-2"
        onClick={start}
      >{t`Markup`}</Button>
    ),
    editor: editing && source && (
      <MarkupEditor
        draftKey={key}
        source={source}
        image={image}
        messageId={image.messageId}
        draft={draft}
        cancel={() => setEditing(false)}
        close={close}
      />
    ),
  };
}
