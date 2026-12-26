/**
 * 网站图标的内存缓存（ADR-0155 第 7 节）：只缓存取到的图标，不写进配置；
 * 取不到或失败时不永久缓存，下次显示再试；同一时刻同一网站只发一个请求。
 */
const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string | undefined>>();

export function cachedSiteIcon(site: string): string | undefined {
  return cache.get(site);
}

export function siteIconResolver(
  fetchIcon: (site: string) => Promise<string | null>,
): (site: string) => Promise<string | undefined> {
  return (site: string) => {
    const hit = cache.get(site);
    if (hit !== undefined) {
      return Promise.resolve(hit);
    }
    const pending = inflight.get(site);
    if (pending !== undefined) return pending;
    const request = fetchIcon(site)
      .then(
        (icon) => (typeof icon === "string" && icon !== "" ? icon : undefined),
        () => undefined,
      )
      .then((icon) => {
        if (icon !== undefined) cache.set(site, icon);
        inflight.delete(site);
        return icon;
      });
    inflight.set(site, request);
    return request;
  };
}

export function clearSiteIconCacheForTest(): void {
  cache.clear();
  inflight.clear();
}
