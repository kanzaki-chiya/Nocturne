import { type ChromeApi } from "./chrome.js";
import { startExtension } from "./extension.js";

declare const chrome: ChromeApi;
declare const __HOST_NAME__: string;

/** 认不出是 Chrome 还是 Edge 时为空，外壳会拒绝。 */
function browserName(): string {
  const data = (navigator as { userAgentData?: { brands: { brand: string }[] } }).userAgentData;
  const brands = data?.brands.map((item) => item.brand) ?? [];
  if (brands.includes("Microsoft Edge")) return "edge";
  return brands.includes("Google Chrome") ? "chrome" : "";
}

startExtension(chrome, {
  hostName: __HOST_NAME__,
  browser: browserName(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  fetch: (url) => fetch(url),
  uuid: () => crypto.randomUUID(),
});
