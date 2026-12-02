import { FEEDBACK_PAYLOAD_LIMIT, FEEDBACK_PNG_LIMIT, sendFeedback } from "@whiteboard/shared";
import type { Assets } from "./assets";
import { HttpError } from "./errors";
import { contentLength, withJson } from "./http-body";
import { Multipart, multipartBoundary } from "./multipart";

const headerLimit = 8192;
const requestLimit = FEEDBACK_PNG_LIMIT + FEEDBACK_PAYLOAD_LIMIT + 3 * headerLimit;
function malformed(): never {
  throw new HttpError(400, "Invalid feedback multipart body");
}

function tooLarge(): never {
  throw new HttpError(413, "Feedback body exceeds limit");
}

async function parsePayload(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > FEEDBACK_PAYLOAD_LIMIT) throw new HttpError(413, "Feedback payload exceeds limit");
    try {
      chunks.push(decoder.decode(chunk, { stream: true }));
    } catch {
      throw new HttpError(400, "Invalid feedback payload encoding");
    }
  }
  let raw: unknown;
  try {
    chunks.push(decoder.decode());
    raw = JSON.parse(chunks.join(""));
  } catch {
    throw new HttpError(400, "Invalid feedback payload JSON");
  }
  return sendFeedback.parse(raw);
}

export async function readFeedback(
  req: Request,
  assets: Assets,
  reserve: (bytes: number) => () => void,
) {
  const media = req.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\b/i.test(media)) {
    return withJson(req, (body) => sendFeedback.parse(body), reserve, FEEDBACK_PAYLOAD_LIMIT);
  }
  const marker = multipartBoundary(media);
  if (!marker || !req.body) malformed();
  if ((contentLength(req) ?? 0) > requestLimit) tooLarge();
  // Only metadata is retained in memory. Reserve its cap even for chunked input.
  const release = reserve(FEEDBACK_PAYLOAD_LIMIT);
  const reader = req.body.getReader();
  try {
    const multipart = new Multipart(reader, marker, requestLimit, malformed, tooLarge);
    await multipart.start();
    let payload: ReturnType<typeof sendFeedback.parse> | undefined;
    let png: string | undefined;
    while (!multipart.done) {
      const { name } = await multipart.field();
      if (name === "payload" && !payload) payload = await parsePayload(multipart.body());
      else if (name === "screenshot" && !png)
        png = (await assets.upload(multipart.stream(), undefined, true)).sha256;
      else malformed();
    }
    await multipart.finish();
    if (!payload || (png && payload.pngSha256)) malformed();
    return png ? sendFeedback.parse({ ...payload, pngSha256: png }) : payload;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    release();
  }
}
