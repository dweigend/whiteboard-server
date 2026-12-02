import type { Element } from "@whiteboard/shared";

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 501 | 502 | 503 | 504,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export class BoardConflict extends HttpError {
  constructor(
    message: string,
    readonly currentRevision: number,
    currentElements: Element[],
    readonly conflicts: readonly { id: string; version: number }[],
  ) {
    super(409, message, { currentRevision, currentElements });
  }
}
