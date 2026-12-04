/**
 * 外部 agent 订阅额度的 Runtime 级读取（ADR-0138 §12）。
 *
 * 设置页与所有外部会话共用一份缓存：键为启动命令与环境变量，结果保留 60 秒，
 * 同时发起的读取合并为一次。读取跟随 Runtime 关闭中止；单个读取者的信号中止
 * 只让该读取者得到 null，不影响共享的读取。配置变化后不再属于任何已启用 agent
 * 的键被丢弃，在途读取随之中止。
 */
import type {
  ExternalAgentConfig,
  ExternalSessionQuota,
  ExternalSessionQuotaSpec,
} from "./protocol/index.js";
import type { ExternalAgentConnector } from "./tools/types.js";

const QUOTA_CACHE_MS = 60_000;

export interface ExternalQuotaReader {
  read(
    config: ExternalAgentConfig,
    spec: ExternalSessionQuotaSpec,
    signal?: AbortSignal,
  ): Promise<ExternalSessionQuota | null>;
  /** 只保留仍属于已启用 agent 的键；其余丢弃，在途读取中止 */
  retain(configs: readonly ExternalAgentConfig[]): void;
}

interface QuotaEntry {
  controller: AbortController;
  promise: Promise<ExternalSessionQuota | null>;
  expiresAt: number;
}

export function externalQuotaKey(config: ExternalAgentConfig): string {
  return JSON.stringify([config.command, config.env]);
}

function untilAborted<T>(promise: Promise<T | null>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const abort = () => {
      resolve(null);
    };
    signal.addEventListener("abort", abort, { once: true });
    void promise.then((value) => {
      signal.removeEventListener("abort", abort);
      resolve(signal.aborted ? null : value);
    });
  });
}

export function createExternalQuotaReader(options: {
  connector: ExternalAgentConnector | undefined;
  closeSignal: AbortSignal;
}): ExternalQuotaReader {
  const entries = new Map<string, QuotaEntry>();
  const drop = (key: string) => {
    entries.get(key)?.controller.abort();
    entries.delete(key);
  };
  options.closeSignal.addEventListener(
    "abort",
    () => {
      for (const key of [...entries.keys()]) drop(key);
    },
    { once: true },
  );

  return {
    read(config, spec, signal) {
      const connector = options.connector;
      if (
        options.closeSignal.aborted ||
        signal?.aborted === true ||
        connector?.readSessionQuota === undefined
      ) {
        return Promise.resolve(null);
      }
      const key = externalQuotaKey(config);
      let entry = entries.get(key);
      if (entry === undefined || Date.now() >= entry.expiresAt) {
        if (entry !== undefined) drop(key);
        const controller = new AbortController();
        let reading: Promise<ExternalSessionQuota | null>;
        try {
          reading = connector.readSessionQuota(config, spec, controller.signal).catch(() => null);
        } catch {
          reading = Promise.resolve(null);
        }
        const created: QuotaEntry = {
          controller,
          expiresAt: Infinity,
          promise: untilAborted(reading, controller.signal),
        };
        void created.promise.then(() => {
          if (entries.get(key) === created) created.expiresAt = Date.now() + QUOTA_CACHE_MS;
        });
        entries.set(key, created);
        entry = created;
      }
      return signal === undefined ? entry.promise : untilAborted(entry.promise, signal);
    },
    retain(configs) {
      const keep = new Set(configs.map(externalQuotaKey));
      for (const key of [...entries.keys()]) if (!keep.has(key)) drop(key);
    },
  };
}
