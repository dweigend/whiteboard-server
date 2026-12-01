import { REST_LIMIT } from "@whiteboard/shared";
import { HttpError } from "./errors";

export class CommandQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private bytes = 0;

  reserve(bytes: number) {
    if (this.bytes + bytes > REST_LIMIT) throw new HttpError(429, "Command queue is full");
    this.bytes += bytes;
    return () => {
      this.bytes -= bytes;
    };
  }

  async run<T>(board: string, command: () => T): Promise<T> {
    const tail = this.tails.get(board) ?? Promise.resolve();
    const next = tail.then(command);
    this.tails.set(
      board,
      next.catch(() => {}),
    );
    const marker = this.tails.get(board);
    try {
      return await next;
    } finally {
      if (this.tails.get(board) === marker) this.tails.delete(board);
    }
  }
}
