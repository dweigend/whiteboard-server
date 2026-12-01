import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { envSchema } from "@whiteboard/shared";
import { HttpError } from "./errors";

function list(raw?: string) {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function equal(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
const cookieName = "whiteboard_session";
const sessionSeconds = 12 * 60 * 60;

type Authentication = { identity: "none" | "bearer" | "browser"; expiresAt?: number };

export function createAuth(env: Record<string, string | undefined>) {
  const config = envSchema.parse(env);
  const proxies = list(config.TRUSTED_PROXY_IPS);
  const users = list(config.ALLOWED_PROXY_USERS);
  const hosts = list(config.ALLOWED_HOSTS?.toLowerCase());
  const origins = list(config.ALLOWED_ORIGINS);

  if (config.AUTH_MODE === "none" && !loopback.has(config.HOST)) {
    throw new Error("AUTH_MODE=none requires a loopback HOST");
  }
  if (config.AUTH_MODE === "token" && !config.WHITEBOARD_API_TOKEN) {
    throw new Error("AUTH_MODE=token requires WHITEBOARD_API_TOKEN");
  }
  if (config.AUTH_MODE === "proxy-header" && (!proxies.size || !users.size)) {
    throw new Error("AUTH_MODE=proxy-header requires TRUSTED_PROXY_IPS and ALLOWED_PROXY_USERS");
  }
  if ([...proxies].some((peer) => !isIP(peer)))
    throw new Error("TRUSTED_PROXY_IPS requires literal IP addresses");
  for (const origin of origins) {
    const url = new URL(origin);
    if (origin !== url.origin || !["http:", "https:"].includes(url.protocol)) {
      throw new Error("ALLOWED_ORIGINS requires HTTP(S) origins");
    }
  }

  function checkHost(req: Request) {
    const host = req.headers.get("host")?.toLowerCase();
    if (
      host &&
      (hosts.size
        ? hosts.has(host)
        : /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/.test(host))
    )
      return;
    throw new HttpError(403, "Host is not allowed");
  }

  function trusted(peer?: string) {
    return (
      peer !== undefined &&
      (proxies.has(peer) || (peer.startsWith("::ffff:") && proxies.has(peer.slice(7))))
    );
  }

  function protocol(req: Request, peer?: string) {
    if (
      new URL(req.url).protocol === "https:" ||
      (trusted(peer) && req.headers.get("x-forwarded-proto") === "https")
    )
      return "https";
    return "http";
  }

  function checkOrigin(req: Request, peer?: string) {
    const origin = req.headers.get("origin");
    const sameOrigin = `${protocol(req, peer)}://${req.headers.get("host")?.toLowerCase()}`;
    if (!origin || !(origins.size ? origins.has(origin) : origin === sameOrigin)) {
      throw new HttpError(403, "Origin is not allowed");
    }
  }

  function checkMutationOrigin(req: Request, peer?: string, requireOrigin = false) {
    if (req.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") {
      throw new HttpError(403, "Cross-site request is not allowed");
    }
    if (requireOrigin || req.headers.has("origin")) checkOrigin(req, peer);
  }

  function signature(expiry: string, token: string) {
    return new Bun.CryptoHasher("sha256", token)
      .update(`whiteboard-browser-session:${expiry}`)
      .digest("hex");
  }

  function authenticate(req: Request, peer?: string): Authentication {
    if (config.AUTH_MODE === "none") return { identity: "none" };
    const token = config.WHITEBOARD_API_TOKEN;
    const authorization = req.headers.get("authorization");
    if (authorization !== null) {
      if (token && equal(authorization, `Bearer ${token}`)) return { identity: "bearer" };
      throw new HttpError(401, "Invalid bearer token");
    }
    if (config.AUTH_MODE === "proxy-header") {
      const user = req.headers.get("x-whiteboard-user");
      if (trusted(peer) && user && users.has(user)) return { identity: "browser" };
    }
    if (config.AUTH_MODE === "token" && token) {
      const cookie = req.headers
        .get("cookie")
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${cookieName}=`));
      const [expiry, mac, extra] = cookie?.slice(cookieName.length + 1).split(".") ?? [];
      const expiresAt = Number(expiry) * 1000;
      if (
        expiry &&
        mac &&
        !extra &&
        /^\d{10,12}$/.test(expiry) &&
        expiresAt > Date.now() &&
        equal(mac, signature(expiry, token))
      )
        return { identity: "browser", expiresAt };
    }
    throw new HttpError(401, "Authentication required");
  }

  function session(req: Request, submitted: string, peer?: string) {
    const token = config.WHITEBOARD_API_TOKEN;
    if (config.AUTH_MODE !== "token" || !token || !equal(submitted, token)) {
      throw new HttpError(401, "Invalid browser token");
    }
    const expiry = String(Math.floor(Date.now() / 1000) + sessionSeconds);
    const secure =
      config.COOKIE_SECURE === "true" ||
      (config.COOKIE_SECURE === "auto" && protocol(req, peer) === "https");
    return `${cookieName}=${expiry}.${signature(expiry, token)}; Path=/; Max-Age=${sessionSeconds}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  }

  return { config, authenticate, checkHost, checkOrigin, checkMutationOrigin, session };
}
