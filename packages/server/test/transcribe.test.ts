import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REST_LIMIT, serverCapabilities, transcriptionResponse } from "@whiteboard/shared";
import { CommandQueue } from "../src/queue";
import { type ServerOptions, startServer } from "../src/server";
import { Transcriber } from "../src/transcribe";

const auth = { Authorization: "Bearer integration-token" };
const endpoint = "https://example.test/private-transcription";
const secret = "private-transcription-key";
const limit = 10 * 1024 * 1024;
const cleanup: Array<() => Promise<unknown>> = [];
const unusedUpstream = () => Promise.reject(new Error("Unexpected upstream request"));

afterEach(async () => {
  for (const action of cleanup.splice(0).reverse()) await action();
});

async function launch(
  env: Record<string, string> = { STT_ENDPOINT_URL: endpoint },
  transcribeFetch: ServerOptions["transcribeFetch"] = unusedUpstream,
) {
  const root = await mkdtemp(join(tmpdir(), "whiteboard-transcribe-"));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const server = startServer(
    {
      DATA_DIR: root,
      HOST: "127.0.0.1",
      PORT: "0",
      AUTH_MODE: "token",
      WHITEBOARD_API_TOKEN: "integration-token",
      ...env,
    },
    { transcribeFetch },
  );
  cleanup.push(server.stop);
  const transcribe = new URL("/api/transcribe", server.url);
  const capabilities = new URL("/api/capabilities", server.url);
  return {
    transcribe,
    get: (headers: HeadersInit = auth) => fetch(capabilities, { headers }),
    post: (body: FormData, headers: HeadersInit = auth) =>
      fetch(transcribe, { method: "POST", headers, body }),
  };
}

function audio(type = "audio/webm", contents: BlobPart = "audio") {
  const form = new FormData();
  form.set("file", new Blob([contents], { type }), "client-name.bin");
  return form;
}

test("capabilities reports whether transcription is enabled", async () => {
  for (const [url, transcribe] of [
    [" ", false],
    [endpoint, true],
  ] as const) {
    const app = await launch({ STT_ENDPOINT_URL: url, STT_API_KEY: secret });
    const response = await app.get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(serverCapabilities.parse(body)).toEqual({ transcribe });
    expect(body).toEqual({ transcribe });
  }
});

test("transcription routes use the API authentication and mutation origin checks", async () => {
  const app = await launch();
  expect((await app.get({})).status).toBe(401);
  expect((await app.post(audio(), {})).status).toBe(401);
  expect((await app.post(audio(), { ...auth, Origin: "https://other.example.test" })).status).toBe(
    403,
  );
});

test("transcription returns 501 when disabled", async () => {
  const app = await launch({});
  const response = await app.post(audio());
  expect(response.status).toBe(501);
  expect(await response.json()).toEqual({ error: "Speech transcription is not configured" });
});

test("transcription rejects missing, empty and non-file parts", async () => {
  const app = await launch();
  const text = new FormData();
  text.set("file", "not a file");
  for (const form of [new FormData(), audio("audio/webm", ""), text]) {
    expect((await app.post(form)).status).toBe(400);
  }
});

test("transcription rejects malformed multipart and invalid language", async () => {
  const app = await launch();
  const form = audio();
  form.set("language", "de-DE-invalid");
  expect((await app.post(form)).status).toBe(400);
  const response = await fetch(app.transcribe, {
    method: "POST",
    headers: { ...auth, "Content-Type": "multipart/form-data; boundary=broken" },
    body: "invalid multipart",
  });
  expect(response.status).toBe(400);
});

test("transcription rejects unsupported MIME types", async () => {
  const app = await launch();
  expect((await app.post(audio("video/webm"))).status).toBe(415);
});

test("transcription rejects oversized multipart with a known length", async () => {
  const app = await launch();
  expect((await app.post(audio("audio/webm", new Uint8Array(limit)))).status).toBe(413);
});

test("transcription enforces the request limit for chunked multipart", async () => {
  const app = await launch();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      app.transcribe,
      {
        method: "POST",
        headers: {
          ...auth,
          "Content-Type": "multipart/form-data; boundary=audio",
          "Transfer-Encoding": "chunked",
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    req.on("error", reject);
    req.write(
      '--audio\r\nContent-Disposition: form-data; name="file"; filename="audio.webm"\r\nContent-Type: audio/webm\r\n\r\n',
    );
    req.write(Buffer.alloc(limit));
    req.end("\r\n--audio--\r\n");
  });
  expect(status).toBe(413);
});

test("transcription forwards sanitized multipart and configured credentials", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const app = await launch(
    {
      STT_ENDPOINT_URL: endpoint,
      STT_API_KEY: secret,
      STT_MODEL: "speech-model",
      STT_LANGUAGE: "en",
    },
    async (url, init) => {
      requests.push({ url, init });
      return Response.json({ text: "  Hallo Welt!\n", extra: true });
    },
  );
  const form = audio("audio/webm;codecs=opus");
  form.set("language", "de-DE");
  const response = await app.post(form);
  expect(response.status).toBe(200);
  expect(transcriptionResponse.parse(await response.json())).toEqual({ text: "Hallo Welt!" });
  expect(requests).toHaveLength(1);
  const upstream = requests[0];
  expect(upstream?.url).toBe(endpoint);
  expect(upstream?.init.method).toBe("POST");
  expect(upstream?.init.redirect).toBe("error");
  expect(new Headers(upstream?.init.headers).get("authorization")).toBe(`Bearer ${secret}`);
  const body = upstream?.init.body;
  expect(body).toBeInstanceOf(FormData);
  if (!(body instanceof FormData)) throw new Error("Expected upstream form");
  expect(body.get("model")).toBe("speech-model");
  expect(body.get("language")).toBe("de-DE");
  const file = body.get("file");
  if (!(file instanceof File)) throw new Error("Expected upstream file");
  expect(file.name).toBe("audio.webm");
  expect(file.type).toBe("audio/webm");
  expect(await file.text()).toBe("audio");
});

test("transcription falls back to the configured language and omits unset credentials", async () => {
  const requests: RequestInit[] = [];
  const app = await launch({ STT_ENDPOINT_URL: endpoint, STT_LANGUAGE: "en" }, async (_, init) => {
    requests.push(init);
    return Response.json({ text: "Hello" });
  });
  expect((await app.post(audio("audio/ogg"))).status).toBe(200);
  const init = requests[0];
  expect(new Headers(init?.headers).has("authorization")).toBe(false);
  if (!(init?.body instanceof FormData)) throw new Error("Expected upstream form");
  expect(init.body.get("model")).toBe("whisper-1");
  expect(init.body.get("language")).toBe("en");
});

test("transcription sanitizes upstream HTTP, network and payload errors", async () => {
  const privateDetails = `${endpoint} ${secret}`;
  const providers = [
    async () => new Response(privateDetails, { status: 500 }),
    async () => Response.json({ text: { privateDetails } }),
    async () => new Response(privateDetails),
    async () => {
      throw new Error(privateDetails);
    },
  ];
  for (const provider of providers) {
    const app = await launch({ STT_ENDPOINT_URL: endpoint, STT_API_KEY: secret }, provider);
    const response = await app.post(audio());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Speech transcription upstream failed" });
  }
});

test("transcription reports an upstream timeout", async () => {
  const app = await launch(
    { STT_ENDPOINT_URL: endpoint, STT_TIMEOUT_MS: "1000" },
    (_, { signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const response = await app.post(audio());
  expect(response.status).toBe(504);
  expect(await response.json()).toEqual({ error: "Speech transcription timed out" });
});

test("transcription cancels and rejects oversized streamed upstream JSON", async () => {
  let canceled = false;
  const app = await launch(undefined, async () => {
    const chunk = new Uint8Array(512 * 1024).fill(32);
    return new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(chunk);
        },
        cancel() {
          canceled = true;
        },
      }),
    );
  });
  const response = await app.post(audio());
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "Speech transcription upstream failed" });
  expect(canceled).toBe(true);
});

test.each([502, 504])(
  "transcription holds and releases admission through upstream %i",
  async (status) => {
    const queue = new CommandQueue();
    const reserved: number[] = [];
    const reserve = (bytes: number) => {
      reserved.push(bytes);
      return queue.reserve(bytes);
    };
    let heldUpstream = false;
    const transcriber = new Transcriber(
      {
        STT_ENDPOINT_URL: endpoint,
        STT_MODEL: "whisper-1",
        STT_TIMEOUT_MS: 20,
      },
      async (_, { signal }) => {
        expect(() => queue.reserve(REST_LIMIT)).toThrow("Command queue is full");
        heldUpstream = true;
        if (status === 502) return new Response(null, { status: 500 });
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    );

    const input = new Request(endpoint, { method: "POST", body: audio() });
    const headers = new Headers(input.headers);
    const body = await input.arrayBuffer();
    if (status === 502) headers.set("Content-Length", String(body.byteLength));
    const req = new Request(endpoint, {
      method: "POST",
      headers,
      body: new ReadableStream(
        {
          pull(controller) {
            expect(reserved).toEqual([(status === 502 ? body.byteLength : limit) + 1024 * 1024]);
            expect(() => queue.reserve(REST_LIMIT)).toThrow("Command queue is full");
            controller.enqueue(new Uint8Array(body));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    });
    await expect(transcriber.transcribe(req, reserve)).rejects.toMatchObject({ status });
    expect(heldUpstream).toBe(true);
    queue.reserve(REST_LIMIT)();
  },
);

test("transcription aborts upstream and releases admission when the client cancels", async () => {
  const queue = new CommandQueue();
  const controller = new AbortController();
  let upstreamAborted = false;
  const transcriber = new Transcriber(
    {
      STT_ENDPOINT_URL: endpoint,
      STT_MODEL: "whisper-1",
      STT_TIMEOUT_MS: 5000,
    },
    async (_, { signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            upstreamAborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
        controller.abort();
      }),
  );
  const req = new Request(endpoint, { method: "POST", body: audio(), signal: controller.signal });
  await expect(transcriber.transcribe(req, (bytes) => queue.reserve(bytes))).rejects.toMatchObject({
    status: 400,
  });
  expect(upstreamAborted).toBe(true);
  queue.reserve(REST_LIMIT)();
});
