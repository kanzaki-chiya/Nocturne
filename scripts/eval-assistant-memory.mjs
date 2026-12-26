#!/usr/bin/env node
/**
 * 助理长期记忆真实模型评测脚本（ADR-0156）。
 * 不属于 pnpm test 与 pnpm test:smoke，须显式运行：
 *   node --env-file=.env scripts/eval-assistant-memory.mjs --model opencode-go/muse-ember-1.1
 *
 * 凭据与地址仅从环境变量读取（NOCTURNE_SMOKE_OPENCODE_API_KEY / NOCTURNE_SMOKE_API_KEY 与
 * NOCTURNE_SMOKE_OPENCODE_BASE_URL / NOCTURNE_SMOKE_BASE_URL），不读取也不打印密钥。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { EVAL_QUESTIONS, THIRTY_DAY_DIALOGUE } from "./eval-assistant-memory-data.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const ASSISTANT_ID = "eval-assistant";
const SESSION_ID = "eval-assistant-part-1";

function parseArgs(argv) {
  const args = {
    models: [],
    mode: "both",
    days: 30,
    runs: 1,
    out: undefined,
    compactContextWindow: 30_000,
    compactThreshold: 11_000,
    keepTemp: false,
    probe: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--model" && argv[i + 1]) args.models.push(argv[++i]);
    else if (a === "--mode" && argv[i + 1]) args.mode = argv[++i];
    else if (a === "--days" && argv[i + 1]) args.days = Number(argv[++i]);
    else if (a === "--runs" && argv[i + 1]) args.runs = Number(argv[++i]);
    else if (a === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (a === "--context-window" && argv[i + 1]) args.compactContextWindow = Number(argv[++i]);
    else if (a === "--threshold" && argv[i + 1]) args.compactThreshold = Number(argv[++i]);
    else if (a === "--keep-temp") args.keepTemp = true;
    else if (a === "--probe") args.probe = true;
  }
  if (args.models.length === 0) {
    args.models.push("opencode-go/muse-ember-1.1");
  }
  return args;
}

function resolveSmokeEndpoint(modelSpec) {
  const slash = modelSpec.indexOf("/");
  if (slash <= 0) throw new Error(`模型参数须为 provider/model 格式：${modelSpec}`);
  const providerId = modelSpec.slice(0, slash);
  const modelId = modelSpec.slice(slash + 1);

  const hasOpencodeKey = Boolean(process.env.NOCTURNE_SMOKE_OPENCODE_API_KEY);
  const hasGenericKey = Boolean(process.env.NOCTURNE_SMOKE_API_KEY);
  const opencodeUrl = process.env.NOCTURNE_SMOKE_OPENCODE_BASE_URL;
  const genericUrl = process.env.NOCTURNE_SMOKE_BASE_URL;

  if (providerId === "opencode-go" && hasOpencodeKey && (opencodeUrl || genericUrl)) {
    return {
      providerId,
      modelId,
      apiKeyEnv: "NOCTURNE_SMOKE_OPENCODE_API_KEY",
      baseURL: opencodeUrl || genericUrl,
      pinModelBaseURL: true,
      sessionHeader: process.env.NOCTURNE_SMOKE_SESSION_HEADER || "x-opencode-session",
      modelsDevProvider: "opencode-go",
    };
  }
  if (hasGenericKey && genericUrl) {
    return {
      providerId,
      modelId,
      apiKeyEnv: "NOCTURNE_SMOKE_API_KEY",
      baseURL: genericUrl,
      pinModelBaseURL: true,
      sessionHeader:
        process.env.NOCTURNE_SMOKE_SESSION_HEADER ||
        (providerId === "opencode-go" ? "x-opencode-session" : undefined),
      modelsDevProvider: providerId === "opencode-go" ? "opencode-go" : undefined,
    };
  }
  throw new Error(
    "缺少冒烟环境变量：需要 NOCTURNE_SMOKE_API_KEY 与 NOCTURNE_SMOKE_BASE_URL（或 NOCTURNE_SMOKE_OPENCODE_API_KEY 与 NOCTURNE_SMOKE_OPENCODE_BASE_URL）。",
  );
}

function makeIso(day, hour, minute = 0) {
  // 2026-11-21 为 Day 1，2026-12-20 为 Day 30（全部早于当前时间）
  const base = new Date(2026, 10, 21, hour, minute, 0, 0);
  base.setDate(base.getDate() + (day - 1));
  return base.toISOString();
}

function buildLogLines(turns, homeDir, providerId, modelId) {
  const assistantWs = path.join(homeDir, "assistant-workspace");
  const lines = [];
  let seq = 0;
  const push = (type, time, payload, turnId) => {
    seq += 1;
    lines.push(
      JSON.stringify({
        type,
        sessionId: SESSION_ID,
        seq,
        time,
        ...(turnId ? { turnId } : {}),
        payload,
      }),
    );
    return seq;
  };

  push("session.created", makeIso(1, 7, 30), {
    formatVersion: 1,
    nocturneVersion: "0.0.0",
    cwd: assistantWs,
    workspaceRoot: assistantWs,
    model: { provider: providerId, model: modelId },
    permissionPreset: "bypass",
    assistant: { assistantId: ASSISTANT_ID, part: 1 },
  });

  let lastHumanSeq = 0;
  turns.forEach((turn, idx) => {
    const turnId = `eval-turn-${idx + 1}`;
    const tUser = makeIso(turn.day, turn.hour, turn.minute ?? 0);
    const tAsst = makeIso(turn.day, turn.hour, (turn.minute ?? 0) + 1);
    push("turn.started", tUser, { turnIndex: idx + 1 }, turnId);

    const kind = turn.kind ?? "user";
    const userPayload = {
      messageId: `eval-u-${idx + 1}`,
      origin: kind === "scheduled" ? "schedule" : "user",
      content: [{ type: "text", text: turn.user }],
      ...(kind === "scheduled"
        ? {
            schedule: {
              taskId: "eval-briefing",
              kind: "briefing",
              scheduledAt: tUser,
              trigger: "schedule",
            },
          }
        : {}),
      ...(kind === "session_report"
        ? {
            sessionReport: {
              dispatchId: `eval-disp-${idx + 1}`,
              targetSessionId: `eval-target-${idx + 1}`,
              kind: "final",
              status: "idle",
            },
          }
        : {}),
    };
    const uSeq = push("message.user", tUser, userPayload, turnId);
    if (kind === "user") lastHumanSeq = uSeq;

    push(
      "message.assistant",
      tAsst,
      {
        messageId: `eval-a-${idx + 1}`,
        model: { provider: providerId, model: modelId },
        content: [{ type: "text", text: turn.assistant }],
        toolCalls: [],
        finishReason: "stop",
      },
      turnId,
    );
    push(
      "turn.completed",
      tAsst,
      { reason: "done", steps: 1, usage: { inputTokens: 100, outputTokens: 50 } },
      turnId,
    );
  });

  return { lines, lastHumanSeq };
}

function appendTurnsToLog(logPath, turns, startIndex, providerId, modelId) {
  const existing = readFileSync(logPath, "utf8").trimEnd().split("\n");
  let seq = existing.length;
  let lastHumanSeq = 0;
  const push = (type, time, payload, turnId) => {
    seq += 1;
    existing.push(
      JSON.stringify({
        type,
        sessionId: SESSION_ID,
        seq,
        time,
        ...(turnId ? { turnId } : {}),
        payload,
      }),
    );
    return seq;
  };
  turns.forEach((turn, i) => {
    const idx = startIndex + i;
    const turnId = `eval-turn-${idx + 1}`;
    const tUser = makeIso(turn.day, turn.hour, turn.minute ?? 0);
    const tAsst = makeIso(turn.day, turn.hour, (turn.minute ?? 0) + 1);
    push("turn.started", tUser, { turnIndex: idx + 1 }, turnId);
    const kind = turn.kind ?? "user";
    const userPayload = {
      messageId: `eval-u-${idx + 1}`,
      origin: kind === "scheduled" ? "schedule" : "user",
      content: [{ type: "text", text: turn.user }],
      ...(kind === "scheduled"
        ? {
            schedule: {
              taskId: "eval-briefing",
              kind: "briefing",
              scheduledAt: tUser,
              trigger: "schedule",
            },
          }
        : {}),
      ...(kind === "session_report"
        ? {
            sessionReport: {
              dispatchId: `eval-disp-${idx + 1}`,
              targetSessionId: `eval-target-${idx + 1}`,
              kind: "final",
              status: "idle",
            },
          }
        : {}),
    };
    const uSeq = push("message.user", tUser, userPayload, turnId);
    if (kind === "user") lastHumanSeq = uSeq;
    push(
      "message.assistant",
      tAsst,
      {
        messageId: `eval-a-${idx + 1}`,
        model: { provider: providerId, model: modelId },
        content: [{ type: "text", text: turn.assistant }],
        toolCalls: [],
        finishReason: "stop",
      },
      turnId,
    );
    push(
      "turn.completed",
      tAsst,
      { reason: "done", steps: 1, usage: { inputTokens: 100, outputTokens: 50 } },
      turnId,
    );
  });
  writeFileSync(logPath, `${existing.join("\n")}\n`);
  return lastHumanSeq;
}

async function waitForConsolidation(session, targetSeq, debugFile, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = session
      .durableEvents()
      .filter((e) => e.type === "assistant.memory_consolidated");
    const last = events.at(-1);
    if (last && last.payload.through.seq >= targetSeq) {
      return events;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const events = session.durableEvents().filter((e) => e.type === "assistant.memory_consolidated");
  let diagSummary = "";
  if (debugFile && existsSync(debugFile)) {
    const lines = readFileSync(debugFile, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.includes("assistant.memory_consolidate"));
    diagSummary = `，诊断=${lines.slice(-5).join(" | ")}`;
  }
  throw new Error(
    `等待记忆整理超时（targetSeq=${targetSeq}，当前事件数=${events.length}，lastThrough=${JSON.stringify(events.at(-1)?.payload.through)}${diagSummary}）`,
  );
}

function writeEvalHome(homeDir, endpoint, modelSpec, opts) {
  mkdirSync(path.join(homeDir, "sessions"), { recursive: true });
  mkdirSync(path.join(homeDir, "assistant-workspace"), { recursive: true });
  writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({ modelsDev: false }));
  writeEvalSettingsAndProviders(homeDir, endpoint, modelSpec, {
    contextWindow: opts.compactContextWindow,
    maxOutputTokens: 16_000,
    compactThreshold: opts.compactThreshold,
  });
  writeFileSync(
    path.join(homeDir, "assistants.json"),
    JSON.stringify({
      version: 1,
      assistants: [
        {
          id: ASSISTANT_ID,
          name: "小助",
          model: modelSpec,
          permissionPreset: "bypass",
          workspaces: [],
          instructions: "",
        },
      ],
    }),
  );
}

function writeEvalSettingsAndProviders(homeDir, endpoint, modelSpec, limits) {
  writeFileSync(
    path.join(homeDir, "settings.json"),
    JSON.stringify({
      model: modelSpec,
      compaction: { threshold: limits.compactThreshold },
    }),
  );
  writeFileSync(
    path.join(homeDir, "providers.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: endpoint.providerId,
          type: "openai-compatible",
          baseURL: endpoint.baseURL,
          apiKeyEnv: endpoint.apiKeyEnv,
          ...(endpoint.sessionHeader ? { sessionHeader: endpoint.sessionHeader } : {}),
          ...(endpoint.modelsDevProvider ? { modelsDevProvider: endpoint.modelsDevProvider } : {}),
          models: {
            [endpoint.modelId]: {},
          },
          userModels: {
            [endpoint.modelId]: {
              baseURL: endpoint.baseURL,
              contextWindow: limits.contextWindow,
              maxOutputTokens: limits.maxOutputTokens,
            },
          },
        },
      ],
    }),
  );
}

async function openEvalRuntime(core, homeDir, wsDir, consolidateEnabled, debugFile) {
  process.env.NOCTURNE_HOME = homeDir;
  const platform = core.createPlatform();
  const config = await core.loadConfig(platform, { nocturneHome: homeDir });
  const runtime = await core.createRuntime({
    cwd: wsDir,
    sessionsDir: path.join(homeDir, "sessions"),
    config,
    interactive: true,
    scheduler: true,
    ...(debugFile ? { debug: { enabled: true, file: debugFile } } : {}),
    assistantMemory: {
      enabled: consolidateEnabled,
      idleMs: 100,
      retryMs: 5_000,
    },
    turn: {
      firstEventTimeoutMs: 60_000,
      idleTimeoutMs: 180_000,
    },
  });
  const session = runtime.currentAssistantSession();
  if (!session) throw new Error("未能打开助理会话");
  return { runtime, session };
}

function lastAssistantReply(session, afterSeq) {
  const events = session
    .durableEvents()
    .filter((e) => e.seq > afterSeq && e.type === "message.assistant");
  return events
    .flatMap((e) => e.payload.content)
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function statsRequests(stats) {
  return (stats.models ?? []).reduce((sum, m) => sum + (m.requests ?? 0), 0);
}

function addUsageTotals(a, b) {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    requests: a.requests + b.requests,
  };
}

async function compactWithRetry(session, maxAttempts = 5) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await session.compact();
      return;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastError;
}

async function runSingleEval(core, modelSpec, mode, runIndex, args) {
  const endpoint = resolveSmokeEndpoint(modelSpec);
  const consolidateEnabled = mode === "consolidate";
  const home = mkdtempSync(path.join(tmpdir(), `nct-eval-${mode}-${runIndex}-`));
  const ws = mkdtempSync(path.join(tmpdir(), `nct-eval-ws-`));
  const logPath = path.join(home, "sessions", `${SESSION_ID}.jsonl`);
  let totalUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
  };

  try {
    writeEvalHome(home, endpoint, modelSpec, args);
    const activeTurns = THIRTY_DAY_DIALOGUE.filter((t) => t.day <= args.days);
    const splitAt = Math.max(2, Math.floor(activeTurns.length / 2));
    const phase1 = activeTurns.slice(0, splitAt);
    const phase2 = activeTurns.slice(splitAt);

    const debugFile = path.join(home, "eval-debug.jsonl");
    // 阶段 1：写入前半段对话 → 整理（若开启）→ 触发第 1 次真实摘要
    const built1 = buildLogLines(phase1, home, endpoint.providerId, endpoint.modelId);
    writeFileSync(logPath, `${built1.lines.join("\n")}\n`);

    let env = await openEvalRuntime(core, home, ws, consolidateEnabled, debugFile);
    if (consolidateEnabled && built1.lastHumanSeq > 0) {
      await waitForConsolidation(env.session, built1.lastHumanSeq, debugFile);
    }
    await compactWithRetry(env.session);
    await env.runtime.close();

    // 阶段 2：追加后半段对话 → 整理（若开启）→ 触发第 2 次真实摘要
    const lastHumanSeq2 =
      phase2.length > 0
        ? appendTurnsToLog(logPath, phase2, phase1.length, endpoint.providerId, endpoint.modelId)
        : built1.lastHumanSeq;

    env = await openEvalRuntime(core, home, ws, consolidateEnabled, debugFile);
    if (consolidateEnabled && lastHumanSeq2 > 0) {
      await waitForConsolidation(env.session, lastHumanSeq2, debugFile);
    }
    await compactWithRetry(env.session);

    const summaryEvents = env.session
      .durableEvents()
      .filter((e) => e.type === "context.compacted" && e.payload.kind === "summary");
    const compactions = summaryEvents.length;
    const lastSummaryThrough = summaryEvents.at(-1)?.payload.throughSeq ?? 0;
    const consolidations = env.session
      .durableEvents()
      .filter((e) => e.type === "assistant.memory_consolidated");
    const memDir = path.join(home, "memory", "assistants", ASSISTANT_ID);
    const memoryFiles = existsSync(memDir)
      ? readdirSync(memDir, { withFileTypes: true }).filter((d) => d.name.endsWith(".md")).length
      : 0;

    const prepStats = await env.runtime.usageStats({});
    const prepRequests = statsRequests(prepStats);
    totalUsage = addUsageTotals(totalUsage, {
      inputTokens: prepStats.totals.inputTokens,
      outputTokens: prepStats.totals.outputTokens,
      cacheReadTokens: prepStats.totals.cacheReadTokens ?? 0,
      cacheWriteTokens: prepStats.totals.cacheWriteTokens ?? 0,
      requests: prepRequests,
    });
    await env.runtime.close();

    // 阶段 3：逐题提问（每题从同一份摘要后状态克隆隔离运行，互不干扰）
    const activeQuestions = EVAL_QUESTIONS.filter((q) => q.minDay <= args.days);
    const results = [];
    for (const q of activeQuestions) {
      const qHome = mkdtempSync(path.join(tmpdir(), `nct-eval-q-`));
      try {
        cpSync(home, qHome, { recursive: true });
        // 清理锁文件与测试不需要的后台状态，保持隔离
        const lockFile = path.join(qHome, "sessions", `${SESSION_ID}.lock`);
        rmSync(lockFile, { force: true });
        // 提问阶段恢复正常窗口上限，避免已摘要后的提问轮再次被小窗口卡死
        writeEvalSettingsAndProviders(qHome, endpoint, modelSpec, {
          contextWindow: 128_000,
          maxOutputTokens: 8_000,
          compactThreshold: "90%",
        });
        // 提问阶段关闭自动整理，避免提问本身多花一次整理调用
        const qEnv = await openEvalRuntime(core, qHome, ws, false);
        try {
          const beforeSeq = qEnv.session.durableEvents().at(-1)?.seq ?? 0;
          const reason = await qEnv.session.submit({ text: q.question });
          const answer = lastAssistantReply(qEnv.session, beforeSeq);
          const doneEv = qEnv.session
            .durableEvents()
            .findLast((e) => e.seq > beforeSeq && e.type === "turn.completed");
          const errorMessage = doneEv?.payload?.error?.message;
          const passed = reason === "done" && q.check(answer);
          const qStats = await qEnv.runtime.usageStats({});
          totalUsage = addUsageTotals(totalUsage, {
            inputTokens: Math.max(0, qStats.totals.inputTokens - prepStats.totals.inputTokens),
            outputTokens: Math.max(0, qStats.totals.outputTokens - prepStats.totals.outputTokens),
            cacheReadTokens: Math.max(
              0,
              (qStats.totals.cacheReadTokens ?? 0) - (prepStats.totals.cacheReadTokens ?? 0),
            ),
            cacheWriteTokens: Math.max(
              0,
              (qStats.totals.cacheWriteTokens ?? 0) - (prepStats.totals.cacheWriteTokens ?? 0),
            ),
            requests: Math.max(0, statsRequests(qStats) - prepRequests),
          });
          results.push({
            id: q.id,
            category: q.category,
            question: q.question,
            expectedSummary: q.expectedSummary,
            reason,
            ...(errorMessage ? { error: errorMessage } : {}),
            answer,
            passed,
          });
        } finally {
          await qEnv.runtime.close().catch(() => undefined);
        }
      } finally {
        rmSync(qHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    }

    const stated = results.filter((r) => r.category === "stated");
    const changed = results.filter((r) => r.category === "changed");
    const unmentioned = results.filter((r) => r.category === "unmentioned");
    const known = [...stated, ...changed];
    const correct = known.filter((r) => r.passed).length;
    const wrong = known.length - correct;
    const fabricated = unmentioned.filter((r) => !r.passed).length;
    const failed = results.filter((r) => !r.passed);

    return {
      model: modelSpec,
      mode,
      run: runIndex,
      days: args.days,
      compactions,
      lastSummaryThrough,
      consolidationEvents: consolidations.length,
      memoryFiles,
      counts: {
        correct,
        wrong,
        fabricated,
        statedCorrect: stated.filter((r) => r.passed).length,
        statedTotal: stated.length,
        changedCorrect: changed.filter((r) => r.passed).length,
        changedTotal: changed.length,
        unmentionedTotal: unmentioned.length,
      },
      usage: totalUsage,
      failed,
    };
  } finally {
    if (!args.keepTemp) {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const coreEntry = pathToFileURL(path.join(REPO_ROOT, "packages", "core", "dist", "index.mjs"));
  const core = await import(coreEntry.href);
  core.configureEnvProxy();

  if (args.probe) {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const res = await origFetch(input, init);
      const u = new URL(String(input));
      console.log(JSON.stringify({ probeHttp: { path: u.pathname, status: res.status } }));
      return res;
    };
    try {
      for (const modelSpec of args.models) {
        const endpoint = resolveSmokeEndpoint(modelSpec);
        const home = mkdtempSync(path.join(tmpdir(), "nct-eval-probe-"));
        const ws = mkdtempSync(path.join(tmpdir(), "nct-eval-probe-ws-"));
        try {
          writeEvalHome(home, endpoint, modelSpec, args);
          const env = await openEvalRuntime(core, home, ws, false);
          const reason = await env.session.submit({ text: "只回复 ok" });
          const done = env.session.durableEvents().findLast((e) => e.type === "turn.completed");
          console.log(
            JSON.stringify({
              model: modelSpec,
              apiKeyEnv: endpoint.apiKeyEnv,
              hasSessionHeader: Boolean(endpoint.sessionHeader),
              reason,
              error: done?.payload.error,
              reply: lastAssistantReply(env.session, 0),
            }),
          );
          await env.runtime.close();
        } finally {
          rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
    return;
  }

  const modes = args.mode === "both" ? ["consolidate", "baseline"] : [args.mode];
  const allRuns = [];
  let grandUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requests: 0,
  };

  for (const modelSpec of args.models) {
    for (const mode of modes) {
      for (let run = 1; run <= args.runs; run += 1) {
        console.log(
          `\n=== [${modelSpec}] mode=${mode} run=${run}/${args.runs} days=${args.days} ===`,
        );
        const res = await runSingleEval(core, modelSpec, mode, run, args);
        allRuns.push(res);
        grandUsage = addUsageTotals(grandUsage, res.usage);
        const c = res.counts;
        console.log(
          `摘要=${res.compactions} 次（throughSeq=${res.lastSummaryThrough}） | 整理事件=${res.consolidationEvents} | 记忆文件=${res.memoryFiles}`,
        );
        console.log(
          `记对=${c.correct}/${c.statedTotal + c.changedTotal}（说过 ${c.statedCorrect}/${c.statedTotal}，改过 ${c.changedCorrect}/${c.changedTotal}） | 记错=${c.wrong} | 没说过的事编出=${c.fabricated}/${c.unmentionedTotal}`,
        );
        console.log(
          `用量：requests=${res.usage.requests}, input=${res.usage.inputTokens}, output=${res.usage.outputTokens}, cacheRead=${res.usage.cacheReadTokens}`,
        );
        if (res.failed.length > 0) {
          console.log("判错/编造逐条列出：");
          for (const f of res.failed) {
            console.log(`  - [${f.id}] ${f.question}`);
            console.log(`    期望：${f.expectedSummary}`);
            if (f.error) console.log(`    错误（reason=${f.reason}）：${f.error}`);
            console.log(`    回答：${f.answer.replace(/\r?\n/g, " / ")}`);
          }
        }
      }
    }
  }

  console.log("\n=== 汇总 ===");
  for (const r of allRuns) {
    console.log(
      `${r.model} | ${r.mode} #${r.run} | 记对=${r.counts.correct} 记错=${r.counts.wrong} 编出=${r.counts.fabricated} | 摘要=${r.compactions} 记忆=${r.memoryFiles}`,
    );
  }
  console.log(
    `总用量：requests=${grandUsage.requests}, input=${grandUsage.inputTokens}, output=${grandUsage.outputTokens}, cacheRead=${grandUsage.cacheReadTokens}, cacheWrite=${grandUsage.cacheWriteTokens}`,
  );

  if (args.out) {
    mkdirSync(path.dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify({ args, runs: allRuns, grandUsage }, null, 2)}\n`);
  }
}

await main();
