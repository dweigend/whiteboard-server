import {
  type TranscriptionResponse,
  type envSchema,
  transcriptionLanguage,
  transcriptionResponse,
} from "@whiteboard/shared";
import type { z } from "zod";
import { HttpError } from "./errors";
import { contentLength } from "./http-body";
import { Multipart, multipartBoundary } from "./multipart";

type TranscriptionConfig = Pick<
  z.output<typeof envSchema>,
  "STT_ENDPOINT_URL" | "STT_API_KEY" | "STT_MODEL" | "STT_LANGUAGE" | "STT_TIMEOUT_MS"
>;
export type TranscribeFetch = (url: string, init: RequestInit) => Promise<Response>;

const requestLimit = 10 * 1024 * 1024;
const responseLimit = 1024 * 1024;
const extensions = new Map([
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/mp4", "mp4"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/x-m4a", "m4a"],
  ["audio/flac", "flac"],
]);

function tooLarge(): never {
  throw new HttpError(413, "Transcription request exceeds limit");
}

function malformed(): never {
  throw new HttpError(400, "Invalid transcription multipart body");
}

async function readForm(req: Request) {
  const boundary = multipartBoundary(req.headers.get("content-type") ?? "");
  if (!boundary || !req.body) malformed();
  const reader = req.body.getReader();
  const multipart = new Multipart(reader, boundary, requestLimit, malformed, tooLarge);
  try {
    let file: Blob | undefined;
    let language: string | undefined;
    await multipart.start();
    while (!multipart.done) {
      const { name, filename, contentType } = await multipart.field();
      const chunks: BlobPart[] = [];
      const isFile = name === "file" && filename !== undefined;
      const isLanguage = name === "language" && filename === undefined;
      if (
        (name === "file" && (!isFile || file)) ||
        (name === "language" && (!isLanguage || language !== undefined))
      ) {
        malformed();
      }
      for await (const chunk of multipart.body()) {
        if (isFile || isLanguage) chunks.push(new Uint8Array(chunk));
      }
      if (isFile) file = new Blob(chunks, { type: contentType });
      if (isLanguage) language = await new Blob(chunks).text();
    }
    await multipart.finish();
    return { file, language };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return malformed();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readUpstreamJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > responseLimit) throw new Error();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join(""));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class Transcriber {
  constructor(
    private readonly config: TranscriptionConfig,
    private readonly fetchImpl: TranscribeFetch = fetch,
  ) {}

  get enabled() {
    return this.config.STT_ENDPOINT_URL !== undefined;
  }

  async transcribe(req: Request, reserve: (bytes: number) => () => void) {
    const endpoint = this.config.STT_ENDPOINT_URL;
    if (!endpoint) throw new HttpError(501, "Speech transcription is not configured");
    const length = contentLength(req);
    if (length !== undefined && length > requestLimit) tooLarge();
    const release = reserve((length ?? requestLimit) + responseLimit);
    try {
      return await this.forward(req, endpoint);
    } finally {
      release();
    }
  }

  private async forward(req: Request, endpoint: string): Promise<TranscriptionResponse> {
    const { STT_MODEL, STT_API_KEY, STT_LANGUAGE, STT_TIMEOUT_MS } = this.config;

    const { file, language } = await readForm(req);
    if (!file || file.size === 0) {
      throw new HttpError(400, "A non-empty audio file is required");
    }
    if (file.size > requestLimit) throw new HttpError(413, "Audio file exceeds limit");
    const mime = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const extension = extensions.get(mime);
    if (!extension) throw new HttpError(415, "Unsupported audio type");

    const body = new FormData();
    body.set("file", file.slice(0, file.size, mime), `audio.${extension}`);
    body.set("model", STT_MODEL);
    const requestedLanguage =
      transcriptionLanguage.optional().parse(language?.trim() || undefined) ?? STT_LANGUAGE;
    if (requestedLanguage) body.set("language", requestedLanguage);

    const timeout = AbortSignal.timeout(STT_TIMEOUT_MS);
    const signal = AbortSignal.any([req.signal, timeout]);
    try {
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: STT_API_KEY ? { Authorization: `Bearer ${STT_API_KEY}` } : undefined,
        body,
        signal,
        redirect: "error",
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const { text } = transcriptionResponse.parse(await readUpstreamJson(response));
      return { text: text.trim() };
    } catch {
      if (timeout.aborted) throw new HttpError(504, "Speech transcription timed out");
      if (req.signal.aborted) throw new HttpError(400, "Speech transcription was cancelled");
      throw new HttpError(502, "Speech transcription upstream failed");
    }
  }
}
