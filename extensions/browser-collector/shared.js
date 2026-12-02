export const channel = "whiteboard-collector-v1";
export const allSites = ["https://*/*", "http://*/*"];
export const MOODBOARD_DEFAULT_MAX_EDGE = 420;
export const MOODBOARD_MIN_MAX_EDGE = 120;
export const MOODBOARD_MAX_MAX_EDGE = 420;
export const defaults = {
  whiteboardOrigin: "http://127.0.0.1:3000",
  maxEdge: MOODBOARD_DEFAULT_MAX_EDGE,
};

export function clampMoodboardMaxEdge(value) {
  return Number.isFinite(value)
    ? Math.min(MOODBOARD_MAX_MAX_EDGE, Math.max(MOODBOARD_MIN_MAX_EDGE, value))
    : MOODBOARD_DEFAULT_MAX_EDGE;
}

// Encode independent chunks on three-byte boundaries to avoid padding in the middle.
export function encodeBase64(bytes) {
  const size = 3 * 8192;
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + size))));
  }
  return chunks.join("");
}

export function decodeBase64(value) {
  const size = 4 * 8192;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  let written = 0;
  for (let offset = 0; offset < value.length; offset += size) {
    const binary = atob(value.slice(offset, offset + size));
    for (let i = 0; i < binary.length; i++) bytes[written++] = binary.charCodeAt(i);
  }
  return bytes;
}

function httpUrl(input, base) {
  if (typeof input !== "string" || !input.trim()) return null;
  try {
    const url = new URL(input, base);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
      return url;
    }
  } catch {
    // The URL may be incomplete while the user is editing it.
  }
  return null;
}

export function normalizeOrigin(input) {
  return httpUrl(input)?.origin ?? null;
}

export function pickBestImageUrl({ currentSrc, src, srcset = "", baseUrl }) {
  let best = null;
  let bestScore = 0;
  // URL tokens may contain commas. A trailing comma ends a descriptorless candidate.
  const candidates = /[^\s,][^\s]*/gy;
  let offset = 0;
  while (offset < srcset.length) {
    const start = srcset.slice(offset).search(/[^,\s]/);
    if (start < 0) break;
    candidates.lastIndex = offset + start;
    const token = candidates.exec(srcset)[0];
    offset = candidates.lastIndex;
    let descriptor = "";
    if (!token.endsWith(",")) {
      const comma = srcset.indexOf(",", offset);
      const end = comma < 0 ? srcset.length : comma;
      descriptor = srcset.slice(offset, end).trim();
      offset = end + 1;
    }
    const match = /^(?:([1-9]\d*)w|((?:\d+(?:\.\d+)?|\.\d+))x)$/.exec(descriptor);
    const score = descriptor ? Number(match?.[1] ?? match?.[2]) : 1;
    const url = httpUrl(token.replace(/,+$/, ""), baseUrl);
    if (url && Number.isFinite(score) && score > bestScore) {
      best = url.href;
      bestScore = score;
    }
  }
  return best ?? httpUrl(currentSrc, baseUrl)?.href ?? httpUrl(src, baseUrl)?.href ?? null;
}

export function selectCandidateImage(candidates) {
  let best = null;
  let bestArea = 0;
  for (const candidate of candidates) {
    const { width, height, visible, currentSrc, src } = candidate;
    if (visible === false || (width < 48 && height < 48)) continue;
    if (/^data:image\/svg\+xml(?:[;,]|$)/i.test(currentSrc || src || "")) continue;
    const area = width * height;
    if (width > 0 && height > 0 && area > bestArea && pickBestImageUrl(candidate)) {
      best = candidate;
      bestArea = area;
    }
  }
  return best;
}

export function clampCropRect(rect, viewport, dpr) {
  const { x, y, width, height } = rect;
  if (
    ![x, y, width, height, viewport.width, viewport.height, dpr].every(Number.isFinite) ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    dpr <= 0
  ) {
    return null;
  }
  const pixel = (coordinate, extent) => Math.round(Math.min(extent, Math.max(0, coordinate)) * dpr);
  const left = pixel(Math.min(x, x + width), viewport.width);
  const top = pixel(Math.min(y, y + height), viewport.height);
  const right = pixel(Math.max(x, x + width), viewport.width);
  const bottom = pixel(Math.max(y, y + height), viewport.height);
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}
