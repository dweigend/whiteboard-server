const headerLimit = 8192;
export function multipartBoundary(media: string) {
  const boundary =
    /^multipart\/form-data\s*;\s*boundary=(?:"([0-9A-Za-z'()+_,.\/:=?-]{1,70})"|([0-9A-Za-z'()+_,.\/:=?-]{1,70}))\s*$/i.exec(
      media,
    );
  return boundary?.[1] ?? boundary?.[2];
}

const crlf = Buffer.from("\r\n");
const endHeaders = Buffer.from("\r\n\r\n");

export class Multipart {
  private buffer: Buffer = Buffer.alloc(0);
  private bytes = 0;
  private eof = false;
  private readonly delimiter: Buffer;
  done = false;

  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    boundary: string,
    private readonly requestLimit: number,
    private readonly malformed: () => never,
    private readonly tooLarge: () => never,
  ) {
    this.delimiter = Buffer.from(`\r\n--${boundary}`);
  }

  private async fill() {
    if (this.eof) return;
    const { done, value } = await this.reader.read();
    this.eof = done;
    if (done) return;
    this.bytes += value.length;
    if (this.bytes > this.requestLimit) this.tooLarge();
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
    if (!this.take(first.length).equals(first) || !this.take(2).equals(crlf)) this.malformed();
  }

  async field() {
    let end = this.buffer.indexOf(endHeaders);
    while (end === -1 && this.buffer.length <= headerLimit && !this.eof) {
      await this.fill();
      end = this.buffer.indexOf(endHeaders);
    }
    if (end === -1 || end > headerLimit) this.malformed();
    const lines = this.take(end).toString("utf8").split("\r\n");
    this.take(endHeaders.length);
    const dispositions = lines.filter((line) => /^content-disposition:/i.test(line));
    const match =
      /^content-disposition:\s*form-data;\s*name="([^"\r\n]+)"(?:;\s*filename="([^"\r\n]*)")?$/i.exec(
        dispositions[0] ?? "",
      );
    if (dispositions.length !== 1 || !match?.[1]) return this.malformed();
    return {
      name: match[1],
      filename: match[2],
      contentType: lines
        .find((line) => /^content-type:/i.test(line))
        ?.slice(13)
        .trim(),
    };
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
        // A delimiter-shaped byte sequence inside a file is ordinary part data.
        yield this.take(match + 1);
      } else if (match > 0) {
        yield this.take(match);
      } else if (match === -1 && this.buffer.length > overlap) {
        yield this.take(this.buffer.length - overlap);
      } else {
        if (this.eof) this.malformed();
        await this.fill();
      }
    }
  }

  async finish() {
    while (!this.eof && this.buffer.length <= 2) await this.fill();
    if (this.buffer.length && !this.buffer.equals(crlf)) this.malformed();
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
