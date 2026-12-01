import { FEEDBACK_PAYLOAD_LIMIT, FEEDBACK_PNG_LIMIT, sendFeedback } from "@whiteboard/shared";
import type { Assets } from "./assets";
import { HttpError } from "./errors";
import { contentLength, withJson } from "./http-body";

const headerLimit = 8192;
const requestLimit = FEEDBACK_PNG_LIMIT + FEEDBACK_PAYLOAD_LIMIT + 3 * headerLimit;
const crlf = Buffer.from("\r\n");
const endHeaders = Buffer.from("\r\n\r\n");

function malformed(): never {
  throw new HttpError(400, "Invalid feedback multipart body");
}

class Multipart {
  private buffer: Buffer = Buffer.alloc(0);
  private bytes = 0;
  private eof = false;
  private readonly delimiter: Buffer;
  done = false;

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    boundary: string,
  ) {
    this.delimiter = Buffer.from(`\r\n--${boundary}`);
  }

  private async fill() {
    if (this.eof) return;
    const { done, value } = await this.reader.read();
    this.eof = done;
    if (done) return;
    this.bytes += value.length;
    if (this.bytes > requestLimit) throw new HttpError(413, "Feedback body exceeds limit");
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, value])
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }

  private take(length: number) {
    const value = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return value;
  }

  async start() {
    const first = this.delimiter.subarray(2);
    while (!this.eof && this.buffer.length < first.length + 2) await this.fill();
    if (!this.take(first.length).equals(first) || !this.take(2).equals(crlf)) malformed();
  }

  async field() {
    let end = this.buffer.indexOf(endHeaders);
    while (end === -1 && this.buffer.length <= headerLimit && !this.eof) {
      await this.fill();
      end = this.buffer.indexOf(endHeaders);
    }
    if (end === -1 || end > headerLimit) malformed();
    const lines = this.take(end).toString("utf8").split("\r\n");
    this.take(endHeaders.length);
    const dispositions = lines.filter((line) => /^content-disposition:/i.test(line));
    const match =
      /^content-disposition:\s*form-data;\s*name="(payload|screenshot)"(?:;\s*filename="[^"\r\n]*")?$/i.exec(
        dispositions[0] ?? "",
      );
    if (dispositions.length !== 1 || !match) malformed();
    return match[1];
  }

  async *body(): AsyncGenerator<Uint8Array> {
    const overlap = this.delimiter.length + 1;
    while (true) {
      const match = this.buffer.indexOf(this.delimiter);
      if (match >= 0 && this.buffer.length >= match + overlap + 1) {
        const suffix = this.buffer.toString(
          "latin1",
          match + this.delimiter.length,
          match + overlap + 1,
        );
        if (suffix === "--" || suffix === "\r\n") {
          const chunk = this.take(match);
          this.take(overlap + 1);
          this.done = suffix === "--";
          if (chunk.length) yield chunk;
          return;
        }
        // A delimiter-shaped byte sequence inside the PNG is ordinary part data.
        yield this.take(match + 1);
      } else if (match > 0) {
        yield this.take(match);
      } else if (match === -1 && this.buffer.length > overlap) {
        yield this.take(this.buffer.length - overlap);
      } else {
        if (this.eof) malformed();
        await this.fill();
      }
    }
  }

  async finish() {
    while (!this.eof && this.buffer.length <= 2) await this.fill();
    if (this.buffer.length && !this.buffer.equals(crlf)) malformed();
  }

  stream() {
    const body = this.body();
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const next = await body.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel() {
          await body.return(undefined);
        },
      },
      { highWaterMark: 0 },
    );
  }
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
  const boundary =
    /^multipart\/form-data\s*;\s*boundary=(?:"([0-9A-Za-z'()+_,.\/:=?-]{1,70})"|([0-9A-Za-z'()+_,.\/:=?-]{1,70}))\s*$/i.exec(
      media,
    );
  const marker = boundary?.[1] ?? boundary?.[2];
  if (!marker || !req.body) malformed();
  if ((contentLength(req) ?? 0) > requestLimit)
    throw new HttpError(413, "Feedback body exceeds limit");
  // Only metadata is retained in memory. Reserve its cap even for chunked input.
  const release = reserve(FEEDBACK_PAYLOAD_LIMIT);
  const reader = req.body.getReader();
  try {
    const multipart = new Multipart(reader, marker);
    await multipart.start();
    let payload: ReturnType<typeof sendFeedback.parse> | undefined;
    let png: string | undefined;
    while (!multipart.done) {
      const name = await multipart.field();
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
