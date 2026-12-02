import { normalizeOrigin } from "./shared.js";

export function allowsCredentialedRetry(imageUrl, tabUrl) {
  const imageOrigin = normalizeOrigin(imageUrl);
  const tabOrigin = normalizeOrigin(tabUrl);
  return imageOrigin !== null && imageOrigin === tabOrigin;
}
