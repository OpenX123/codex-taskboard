import { useEffect, useState, type ImgHTMLAttributes } from "react";
import {
  fetchTaskboard,
  resolvePersistedAttachmentUrl,
  taskboardAttachmentContentPath,
} from "../api";

type AuthenticatedImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  src: string;
};

/**
 * Loads local attachment images with the companion session Bearer token.
 * External images stay browser-native so the local credential is never sent
 * outside the loopback service.
 */
export function AuthenticatedImage({ src, ...props }: AuthenticatedImageProps) {
  const attachmentPath = taskboardAttachmentContentPath(src);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() => (
    attachmentPath ? null : resolvePersistedAttachmentUrl(src)
  ));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const nextAttachmentPath = taskboardAttachmentContentPath(src);
    if (!nextAttachmentPath) {
      setResolvedSrc(resolvePersistedAttachmentUrl(src));
      setFailed(false);
      return undefined;
    }

    const controller = new AbortController();
    let objectUrl: string | null = null;
    setResolvedSrc(null);
    setFailed(false);

    void fetchTaskboard(nextAttachmentPath, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`Attachment request failed (${response.status})`);
        return response.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setResolvedSrc(objectUrl);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          console.warn("Unable to load taskboard attachment image", error);
          setFailed(true);
        }
      });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src]);

  return (
    <img
      {...props}
      src={resolvedSrc ?? undefined}
      aria-busy={attachmentPath && !resolvedSrc && !failed ? true : undefined}
      data-authenticated-image-state={failed ? "error" : resolvedSrc ? "ready" : "loading"}
    />
  );
}
