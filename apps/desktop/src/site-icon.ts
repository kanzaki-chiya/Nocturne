/**
 * 网站图标的内存缓存（ADR-0155 第 7 节）：同一次应用运行里每个网站最多向外壳取一次，
 * 命中或缺失都只留在内存，不写进配置。
 */
const cache = new Map<string, string | null>();
const inflight = new Map<string, Promise<string | undefined>>();

export function cachedSiteIcon(site: string): string | null | undefined {
  return cache.get(site);
}

export function siteIconResolver(
  fetchIcon: (site: string) => Promise<string | null>,
): (site: string) => Promise<string | undefined> {
  return (site: string) => {
    if (cache.has(site)) {
      return Promise.resolve(cache.get(site) ?? undefined);
    }
    const pending = inflight.get(site);
    if (pending !== undefined) return pending;
    const request = fetchIcon(site)
      .then(
        (icon) => (typeof icon === "string" && icon !== "" ? icon : null),
        () => null,
      )
      .then((icon) => {
        cache.set(site, icon);
        inflight.delete(site);
        return icon ?? undefined;
      });
    inflight.set(site, request);
    return request;
  };
}

export function clearSiteIconCacheForTest(): void {
  cache.clear();
  inflight.clear();
}
