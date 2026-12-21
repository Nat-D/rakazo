import type { Me, ThreadMessage } from "@rakazo/contracts";
import { attachmentMaxBytes, attachmentMaxCount } from "@rakazo/contracts";
import { createContext } from "react";
import type { useComposerActions } from "../../pages/shell/composer/use-composer-actions";
import type { Mark } from "./drawing";

declare global {
  interface ImportMetaEnv {
    readonly VITE_FORK_MARKUP?: string;
  }
}
export const markupEnabled = import.meta.env.VITE_FORK_MARKUP === "1";

type Composer = Pick<
  ReturnType<typeof useComposerActions>,
  | "onAttachmentPick"
  | "replyTarget"
  | "setReplyTarget"
  | "setReplyQuote"
  | "sending"
  | "activePendingAttachments"
>;
export type Draft = {
  composer: Composer;
  unfinished?: Map<string, Mark[]>;
  me?: Me | null;
  currentChat: () => string | undefined;
  messages: readonly ThreadMessage[];
};
export const MarkupDraft = createContext<Draft | null>(null);

export function attachMarkup(
  draft: Draft,
  chat: string,
  messageId: string,
  file: File,
  replace: () => boolean,
) {
  const { composer, me } = draft;
  const message = draft.messages.find((m) => m.id === messageId);
  if (!message || draft.currentChat() !== chat || composer.sending) return "unavailable";
  if (file.size > attachmentMaxBytes(me)) return "size";
  if (composer.activePendingAttachments.length >= attachmentMaxCount(me)) return "count";
  const same = composer.replyTarget?.id === messageId;
  if (!same && composer.replyTarget && !replace()) return "cancel";
  if (!composer.onAttachmentPick([file])) return "unavailable";
  if (!same) {
    composer.setReplyTarget(message);
    composer.setReplyQuote(null);
  }
  return "ok";
}
