import type {
  ExcalidrawElement,
  ExcalidrawFrameLikeElement,
  FileId,
} from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import {
  ASSET_LIMIT,
  clampMoodboardMaxEdge,
  fitMoodboardSize,
  imageImportMetadata,
  planMoodboardSlot,
  referenceFrameMeta,
} from "@whiteboard/shared";
import { uploadAsset } from "./api";
import { dataUrl } from "./files";

export const collectorChannel = "whiteboard-collector-v1";
const { sourceUrl, pageUrl, pageTitle } = imageImportMetadata.shape;
const allowedMime = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

export type ScenePoint = { x: number; y: number };
type ClientPoint = { clientX: number; clientY: number };
type ImageOptions = {
  sourceUrl?: string;
  pageUrl?: string;
  pageTitle?: string;
  frameIndex?: number;
  maxEdge?: number;
  dropClientPoint?: ClientPoint;
};

type ImportMessage = ImageOptions & {
  requestId: string;
  type: "import-image";
  bytes: ArrayBuffer | Uint8Array;
  mimeType: string;
  filename?: string;
  expectedBoardId?: string;
};

const normalizeMime = (value: string) => value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
const boundedString = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= limit;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readPoint(value: unknown): ClientPoint | undefined {
  const point = object(value);
  if (finite(point?.clientX) && finite(point?.clientY))
    return { clientX: point.clientX, clientY: point.clientY };
}

export function readCollectorMessage(
  value: unknown,
):
  | { requestId: string; type: "ping" }
  | ImportMessage
  | { requestId: string; type: "invalid"; error: string }
  | undefined {
  const data = object(value);
  if (data?.channel !== collectorChannel || !boundedString(data.requestId, 128)) return;
  const { requestId, type } = data;
  if (type === "ping") return { requestId, type };
  if (type !== "import-image") return;
  const invalid = (error: string) => ({ requestId, type: "invalid" as const, error });
  const { bytes, mimeType, filename, frameIndex, maxEdge, expectedBoardId } = data;
  if (
    !(
      bytes instanceof ArrayBuffer ||
      (bytes instanceof Uint8Array && bytes.buffer instanceof ArrayBuffer)
    ) ||
    bytes.byteLength === 0
  )
    return invalid("Image bytes are required.");
  if (bytes.byteLength > ASSET_LIMIT) return invalid("Image exceeds the 15 MiB limit.");
  if (!boundedString(mimeType, 128) || !/^image\/[a-z\d][a-z\d.+-]*$/.test(normalizeMime(mimeType)))
    return invalid("Expected an image MIME type.");
  if (filename !== undefined && !boundedString(filename, 255))
    return invalid("Invalid image filename.");
  if (expectedBoardId !== undefined && !boundedString(expectedBoardId, 128))
    return invalid("Invalid target board ID.");
  if (
    frameIndex !== undefined &&
    (!finite(frameIndex) || !Number.isInteger(frameIndex) || frameIndex < 1 || frameIndex > 9)
  )
    return invalid("Frame index must be between 1 and 9.");
  if (maxEdge !== undefined && !finite(maxEdge)) return invalid("Invalid maximum image edge.");
  const dropClientPoint = readPoint(data.dropClientPoint);
  if (data.dropClientPoint !== undefined && !dropClientPoint)
    return invalid("Invalid drop coordinates.");
  return {
    requestId,
    type,
    bytes,
    mimeType: normalizeMime(mimeType),
    filename,
    expectedBoardId,
    frameIndex,
    maxEdge: clampMoodboardMaxEdge(maxEdge),
    dropClientPoint,
    sourceUrl: sourceUrl.safeParse(data.sourceUrl).data,
    pageUrl: pageUrl.safeParse(data.pageUrl).data,
    pageTitle: pageTitle.safeParse(data.pageTitle).data,
  };
}

export function dominantColors(pixels: Uint8ClampedArray) {
  const bins = new Map<number, { count: number; red: number; green: number; blue: number }>();
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const red = pixels[i] ?? 0;
    const green = pixels[i + 1] ?? 0;
    const blue = pixels[i + 2] ?? 0;
    const alpha = pixels[i + 3] ?? 0;
    if (alpha < 224) continue;
    const key = ((red >> 5) << 6) | ((green >> 5) << 3) | (blue >> 5);
    const bin = bins.get(key) ?? { count: 0, red: 0, green: 0, blue: 0 };
    bin.count++;
    bin.red += red;
    bin.green += green;
    bin.blue += blue;
    bins.set(key, bin);
  }
  const hex = (sum: number, count: number) =>
    Math.round(sum / count)
      .toString(16)
      .padStart(2, "0");
  return [...bins.entries()]
    .sort(([aKey, a], [bKey, b]) => b.count - a.count || aKey - bKey)
    .slice(0, 5)
    .map(
      ([, { red, green, blue, count }]) =>
        `#${hex(red, count)}${hex(green, count)}${hex(blue, count)}`,
    );
}

type FrameEntry = Pick<ExcalidrawElement, "type" | "x" | "y" | "id" | "isDeleted" | "customData">;

export function orderedCollectorFrames<T extends FrameEntry>(elements: readonly T[]) {
  const reference = (frame: T) =>
    frame.type === "frame" &&
    referenceFrameMeta.safeParse(frame.customData?.whiteboard?.ref).success;
  return elements
    .filter((frame) => !frame.isDeleted && (frame.type === "frame" || frame.type === "magicframe"))
    .map((frame) => ({ frame, reference: Number(reference(frame)) }))
    .sort(
      (a, b) =>
        b.reference - a.reference ||
        a.frame.y - b.frame.y ||
        a.frame.x - b.frame.x ||
        (a.frame.id < b.frame.id ? -1 : Number(a.frame.id > b.frame.id)),
    )
    .map(({ frame }) => frame);
}

export function resolveCollectorFrame<T extends FrameEntry>(
  elements: readonly T[],
  index: number,
): T | undefined {
  return orderedCollectorFrames(elements)[index - 1];
}

async function decode(blob: Blob) {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob).catch(() => undefined);
    if (bitmap)
      return {
        image: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return {
      image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    throw new Error("Could not decode image.");
  }
}

function draw(image: CanvasImageSource, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas image processing is unavailable.");
  ctx.drawImage(image, 0, 0, width, height);
  return { canvas, ctx };
}

function palette(image: CanvasImageSource) {
  try {
    const { ctx } = draw(image, 16, 16);
    return dominantColors(ctx.getImageData(0, 0, 16, 16).data);
  } catch {
    // An image may decode without permitting pixel reads.
    return [];
  }
}

async function transcode(image: CanvasImageSource, width: number, height: number) {
  // Bound the intermediate canvas for high-resolution captures.
  const scale = Math.min(1, 4096 / Math.max(width, height));
  const { canvas } = draw(
    image,
    Math.max(1, Math.round(width * scale)),
    Math.max(1, Math.round(height * scale)),
  );
  const encode = (type: string) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
  const output = (await encode("image/webp")) ?? (await encode("image/png"));
  if (!output?.size) throw new Error("Could not convert image.");
  return output;
}

type Layout = { mark?: ScenePoint; viewport?: ScenePoint; slotIndex: number };

export function createCollector(
  api: ExcalidrawImperativeAPI,
  excalidraw: Pick<
    typeof import("@excalidraw/excalidraw"),
    "CaptureUpdateAction" | "convertToExcalidrawElements" | "viewportCoordsToSceneCoords"
  >,
  layout: Layout,
  signal: AbortSignal,
) {
  const { CaptureUpdateAction, convertToExcalidrawElements, viewportCoordsToSceneCoords } =
    excalidraw;
  return async (blob: Blob, options: ImageOptions) => {
    // Translate bridge-provided coordinates before asynchronous image processing.
    const dropped =
      options.dropClientPoint &&
      viewportCoordsToSceneCoords(options.dropClientPoint, api.getAppState());
    signal.throwIfAborted();
    if (!blob.size || blob.size > ASSET_LIMIT)
      throw new Error("Image must be between 1 byte and 15 MiB.");
    if (!normalizeMime(blob.type).startsWith("image/")) throw new Error("Expected an image.");
    const decoded = await decode(blob);
    const { width, height } = decoded;
    let colors: string[];
    let asset: Blob;
    try {
      if (!width || !height) throw new Error("Image has no dimensions.");
      colors = palette(decoded.image);
      asset = allowedMime.has(normalizeMime(blob.type))
        ? blob
        : await transcode(decoded.image, width, height);
    } finally {
      decoded.close();
    }
    if (asset.size > ASSET_LIMIT) throw new Error("Converted image exceeds the 15 MiB limit.");

    signal.throwIfAborted();
    const [hash, dataURL] = await Promise.all([uploadAsset(asset, signal), dataUrl(asset)]);
    signal.throwIfAborted();
    const fileId = hash as FileId;
    const metadata = imageImportMetadata.parse({
      sourceUrl: sourceUrl.safeParse(options.sourceUrl).data,
      pageUrl: pageUrl.safeParse(options.pageUrl).data,
      pageTitle: pageTitle.safeParse(options.pageTitle).data,
      capturedAt: new Date().toISOString(),
      dominantColors: colors.length ? colors : undefined,
    });

    // Read the scene and reserve the slot together, after asynchronous work is done.
    const elements = api.getSceneElements();
    const frame =
      !dropped && options.frameIndex
        ? resolveCollectorFrame(
            elements.filter(
              (el): el is typeof el & ExcalidrawFrameLikeElement =>
                (el.type === "frame" || el.type === "magicframe") && el.width > 0 && el.height > 0,
            ),
            options.frameIndex,
          )
        : undefined;
    const maxEdge = clampMoodboardMaxEdge(options.maxEdge);
    const size = fitMoodboardSize(width, height, maxEdge);
    let placement = dropped && { ...dropped, ...size };
    let nextSlotIndex: number | undefined;
    if (!placement) {
      const { scrollX, scrollY, width, height, zoom } = api.getAppState();
      const viewport = {
        x: width / (4 * zoom.value) - scrollX,
        y: height / (4 * zoom.value) - scrollY,
      };
      if (
        !frame &&
        !layout.mark &&
        (!layout.viewport ||
          Math.abs(viewport.x - layout.viewport.x) > width / (2 * zoom.value) ||
          Math.abs(viewport.y - layout.viewport.y) > height / (2 * zoom.value))
      ) {
        layout.viewport = viewport;
        layout.slotIndex = 0;
      }
      const slot = planMoodboardSlot({
        anchor: layout.mark ?? layout.viewport ?? viewport,
        naturalWidth: size.width,
        naturalHeight: size.height,
        slotIndex: layout.slotIndex,
        maxEdge,
        frameBounds: frame,
        existingFrameItemCount:
          frame && elements.filter((el) => el.type === "image" && el.frameId === frame.id).length,
      });
      placement = slot;
      if (!frame) nextSlotIndex = slot.nextSlotIndex;
    }
    const [element] = convertToExcalidrawElements([
      {
        type: "image",
        x: placement.x,
        y: placement.y,
        width: placement.width,
        height: placement.height,
        fileId,
        frameId: frame?.id ?? null,
        status: "saved",
        customData: { whiteboard: { import: metadata } },
      },
    ]);
    if (!element) throw new Error("Could not insert image.");
    api.addFiles([
      {
        id: fileId,
        dataURL,
        mimeType: asset.type as BinaryFileData["mimeType"],
        created: Date.now(),
      },
    ]);
    api.updateScene({
      elements: [...api.getSceneElementsIncludingDeleted(), element],
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    if (nextSlotIndex !== undefined) layout.slotIndex = nextSlotIndex;
    return { elementId: element.id, fileId };
  };
}

export type CollectImage = ReturnType<typeof createCollector>;

export function watchCollector(
  api: ExcalidrawImperativeAPI,
  collect: CollectImage,
  info: () => { boardId: string; boardTitle: string; hasInsertionMark: boolean },
  signal: AbortSignal,
) {
  const origin = window.location.origin;
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== window || event.origin !== origin) return;
    const request = readCollectorMessage(event.data);
    if (!request) return;
    const { requestId } = request;
    const reply = (data: Record<string, unknown>) => {
      window.postMessage({ channel: collectorChannel, requestId, ...data }, origin);
    };
    const board = info();
    if (request.type === "ping") {
      reply({
        type: "pong",
        ...board,
        frameCount: orderedCollectorFrames(api.getSceneElements()).length,
      });
      return;
    }
    const result = (data: Record<string, unknown>) =>
      reply({ type: "import-result", boardId: board.boardId, ...data });
    if (request.type === "invalid") {
      result({ ok: false, error: request.error });
      return;
    }
    if (request.expectedBoardId && request.expectedBoardId !== board.boardId) {
      result({
        ok: false,
        error: "Board changed before import completed. Retry on the active board.",
      });
      return;
    }
    const blob = new File([request.bytes], request.filename ?? "image", { type: request.mimeType });
    void collect(blob, request).then(
      (inserted) => result({ ok: true, ...inserted }),
      (failure: unknown) =>
        result({
          ok: false,
          error: signal.aborted
            ? "Board is no longer active."
            : failure instanceof Error
              ? failure.message
              : "Could not import image.",
        }),
    );
  };
  window.addEventListener("message", receive, { signal });
}
