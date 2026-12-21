import { useEffect, useRef } from "react";

// Only files encoded by the editor have already passed its canvas bounds.
// Preserve those pixels through send and retries, regardless of the filename.
const exportsByFile = new WeakSet<File>();
export function preparedMarkup(file: File) {
  exportsByFile.add(file);
  return file;
}
export function isPreparedMarkup(file: File) {
  return exportsByFile.has(file);
}

// An attachment added outside the picker also invalidates a failed send's nonce,
// even when the same reply (and quote) was already armed.
export function useMarkupEdit(attachments: readonly { file: File }[], markEdited: () => void) {
  const last = attachments.at(-1)?.file;
  const previous = useRef(last);
  useEffect(() => {
    if (last && previous.current !== last && isPreparedMarkup(last)) markEdited();
    previous.current = last;
  }, [last, markEdited]);
}
