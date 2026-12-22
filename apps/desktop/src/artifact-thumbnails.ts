/**
 * Open Artifact 缩略图缓存（ADR-0134）：
 *
 * - 上游 `@openartifactsai/harness-kit` 仅提供 `saveThumbnail(url, jpeg)`，无自动生成预览图接口；
 * - 桌面端在子 webview 加载完成后经 `artifact_view_capture` 截取 PNG，按 `artifactId + updatedAt`
 *   落盘至 `<nocturneHome>/cache/artifact-thumbs/` 并在内存维护 ObjectURL 缓存；
 * - 同一作品 `updatedAt` 变化时缓存键自然失效。
 */

export interface ArtifactThumbnailApi {
  getArtifactThumbnail?: (input: {
    artifactId: string;
    updatedAt: string;
  }) => Promise<Uint8Array | undefined>;
  saveArtifactThumbnail?: (input: {
    artifactId: string;
    updatedAt: string;
    data: Uint8Array;
  }) => Promise<void>;
}

/** 计算 Open Artifact 缩略图缓存键；`updatedAt` 变化时自然失效。 */
export function artifactThumbnailCacheKey(artifactId: string, updatedAt: string): string {
  return `${artifactId}\0${updatedAt}`;
}

const memoryUrls = new Map<string, string>();
const inFlightLoads = new Map<string, Promise<string | undefined>>();
const listeners = new Set<(key: string, url: string) => void>();

function bytesToObjectUrl(bytes: Uint8Array): string {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "image/png" });
  return URL.createObjectURL(blob);
}

/** 仅查内存缓存（同步），用于组件首次渲染避免闪烁。 */
export function getCachedArtifactThumbnailUrl(
  artifactId: string,
  updatedAt: string,
): string | undefined {
  return memoryUrls.get(artifactThumbnailCacheKey(artifactId, updatedAt));
}

/** 读取缓存缩略图；内存未命中时从后端缓存目录读取。 */
export function loadArtifactThumbnail(
  api: ArtifactThumbnailApi | undefined,
  artifactId: string,
  updatedAt: string,
): Promise<string | undefined> {
  const key = artifactThumbnailCacheKey(artifactId, updatedAt);
  const cached = memoryUrls.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = inFlightLoads.get(key);
  if (pending !== undefined) return pending;
  const getter = api?.getArtifactThumbnail;
  if (getter === undefined) return Promise.resolve(undefined);

  const task = getter({ artifactId, updatedAt })
    .then((bytes) => {
      if (bytes === undefined || bytes.byteLength === 0) return undefined;
      const existing = memoryUrls.get(key);
      if (existing !== undefined) return existing;
      const url = bytesToObjectUrl(bytes);
      memoryUrls.set(key, url);
      return url;
    })
    .catch(() => undefined)
    .finally(() => {
      inFlightLoads.delete(key);
    });
  inFlightLoads.set(key, task);
  return task;
}

/** 写入缓存缩略图：立即更新内存与监听者，同时异步落盘。 */
export function storeArtifactThumbnail(
  api: ArtifactThumbnailApi | undefined,
  artifactId: string,
  updatedAt: string,
  pngBytes: Uint8Array,
): string | undefined {
  if (pngBytes.byteLength === 0) return undefined;
  const key = artifactThumbnailCacheKey(artifactId, updatedAt);
  const prev = memoryUrls.get(key);
  const url = bytesToObjectUrl(pngBytes);
  memoryUrls.set(key, url);
  if (prev !== undefined && prev !== url) {
    URL.revokeObjectURL(prev);
  }
  for (const listener of listeners) {
    listener(key, url);
  }
  const saver = api?.saveArtifactThumbnail;
  if (saver !== undefined) {
    void saver({ artifactId, updatedAt, data: pngBytes }).catch(() => undefined);
  }
  return url;
}

/** 订阅某作品新截得缩略图的通知。 */
export function subscribeArtifactThumbnails(
  listener: (key: string, url: string) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 仅供测试清理内存缓存。 */
export function clearArtifactThumbnailMemoryCache(): void {
  for (const url of memoryUrls.values()) {
    URL.revokeObjectURL(url);
  }
  memoryUrls.clear();
  inFlightLoads.clear();
}
