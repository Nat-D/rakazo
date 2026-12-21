import type { ComponentProps, RefObject } from "react";
import { useState } from "react";
import { Transcript } from "../../pages/shell/chat/transcript";
import type { Mark } from "./drawing";
import type { Draft } from "./reply";
import { MarkupDraft, markupEnabled } from "./reply";

export function ForkTranscript({
  draft,
  threadKey,
  ...props
}: ComponentProps<typeof Transcript> & {
  draft: {
    composer: Draft["composer"];
    bootstrapMe: Draft["me"];
    activeGroupId: RefObject<string | undefined>;
    activeBotId: RefObject<string | undefined>;
    activeSnapshot: { messages: Draft["messages"] } | null;
  };
  threadKey?: string;
}) {
  // A chat change remounts the transcript. Keep unfinished marks only in this shell.
  const [unfinished] = useState(() => new Map<string, Mark[]>());
  return (
    <MarkupDraft.Provider
      value={
        markupEnabled
          ? {
              composer: draft.composer,
              me: draft.bootstrapMe,
              currentChat: () => draft.activeGroupId.current ?? draft.activeBotId.current,
              messages: draft.activeSnapshot?.messages ?? [],
              unfinished,
            }
          : null
      }
    >
      <Transcript key={threadKey} {...props} />
    </MarkupDraft.Provider>
  );
}
