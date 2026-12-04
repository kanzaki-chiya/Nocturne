import { parentPort, workerData } from "node:worker_threads";

import { createPlatform } from "../platform/index.js";
import { createSessionSearch } from "./search.js";
import type { SearchWorkerRequest, SearchWorkerResponse } from "./search-worker-client.js";
import { createSessionStore } from "./store.js";

const port = parentPort;
if (port === null) throw new Error("会话搜索 worker 需要父线程");
const sessionsDir = workerData as string;
const platform = createPlatform();
const search = createSessionSearch(
  platform,
  createSessionStore({ platform, sessionsDir }),
  sessionsDir,
);
const active = new Map<number, AbortController>();

port.on("message", (message: SearchWorkerRequest) => {
  const { id } = message;
  if (message.type === "cancel") {
    active.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  const { signal } = controller;
  active.set(id, controller);
  const send = (response: SearchWorkerResponse) => {
    if (!signal.aborted) port.postMessage(response);
  };
  void search(message.query, {
    signal,
    includeArchived: message.includeArchived,
    onProgress: (results, progress) => {
      send({ type: "progress", id, results, progress });
    },
  }).then(
    (results) => {
      active.delete(id);
      send({ type: "done", id, results });
    },
    () => {
      active.delete(id);
      send({ type: "failed", id });
    },
  );
});
