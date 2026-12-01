import { REST_LIMIT } from "@whiteboard/shared";
import { HttpError } from "./errors";

export function contentLength(req: Request) {
  const length = req.headers.get("content-length");
  if (length === null) return;
  const bytes = Number(length);
  if (!/^\d+$/.test(length) || !Number.isSafeInteger(bytes)) {
    throw new HttpError(400, "Invalid Content-Length");
  }
  return bytes;
}

export class InvalidJsonError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

export async function withJson<T>(
  req: Request,
  run: (data: unknown, bytes: number) => T,
  reserve?: (bytes: number) => () => void,
  cap = REST_LIMIT,
) {
  if (
    !/^application\/json(?:\s*;\s*charset=(?:"[\w-]+"|[\w-]+))?$/i.test(
      req.headers.get("content-type") ?? "",
    )
  ) {
    throw new HttpError(400, "Content-Type must be application/json");
  }
  const length = contentLength(req);
  if (length !== undefined && length > cap) throw new HttpError(413, "Request body exceeds limit");
  if (!req.body) throw new InvalidJsonError("JSON body required");
  const reader = req.body.getReader();
  const releases: Array<() => void> = [];
  try {
    if (reserve && length) releases.push(reserve(length));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks: string[] = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > cap) throw new HttpError(413, "Request body exceeds limit");
      if (reserve && length === undefined) releases.push(reserve(value.byteLength));
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    let json: unknown;
    try {
      json = JSON.parse(chunks.join(""));
    } catch {
      throw new InvalidJsonError("Invalid JSON");
    }
    return await run(json, bytes);
  } catch (error) {
    if (error instanceof TypeError && String(error).includes("encoded data")) {
      throw new InvalidJsonError("Invalid UTF-8");
    }
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    for (const release of releases) release();
  }
}
