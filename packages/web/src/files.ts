import type { ExcalidrawElement, FileId } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { request } from "./sync";

export function dataUrl(blob: Blob): Promise<BinaryFileData["dataURL"]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as BinaryFileData["dataURL"]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function loadFile(fileId: string, signal?: AbortSignal): Promise<BinaryFileData> {
  const response = await request(`/api/assets/${fileId}`, { signal });
  const blob = await response.blob();
  return {
    id: fileId as FileId,
    mimeType: blob.type as BinaryFileData["mimeType"],
    dataURL: await dataUrl(blob),
    created: Date.now(),
  };
}

export function hydrateFiles(api: ExcalidrawImperativeAPI, report: (error: unknown) => void) {
  const available = new Set<string>();
  const pending = new Set<string>();
  const abort = new AbortController();
  let active = 0;
  let frame = 0;
  let loaded: BinaryFileData[] = [];

  function fetchNext() {
    if (abort.signal.aborted) return;
    while (active < 6 && pending.size) {
      const fileId = pending.values().next().value;
      if (!fileId) break;
      pending.delete(fileId);
      active++;
      void loadFile(fileId, abort.signal)
        .then((file) => {
          if (abort.signal.aborted) return;
          loaded.push(file);
          if (!frame) {
            frame = requestAnimationFrame(() => {
              frame = 0;
              api.addFiles(loaded);
              loaded = [];
            });
          }
        })
        .catch((error: unknown) => {
          available.delete(fileId);
          if (!abort.signal.aborted) report(error);
        })
        .finally(() => {
          active--;
          fetchNext();
        });
    }
  }

  return {
    add(elements: readonly ExcalidrawElement[]) {
      for (const el of elements) {
        if (el.isDeleted || el.type !== "image" || !el.fileId || available.has(el.fileId)) continue;
        available.add(el.fileId);
        if (!api.getFiles()[el.fileId]) pending.add(el.fileId);
      }
      fetchNext();
    },
    stop() {
      abort.abort();
      cancelAnimationFrame(frame);
    },
  };
}
