import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeProvider } from "@nocturne/core";
import { createRpcClient } from "@nocturne/rpc/client";
import {
  AGENT_READONLY_METHODS,
  AGENT_RUN_METHODS,
  createMemoryTransportPair,
  createRpcServer,
  REMOTE_METHODS,
} from "@nocturne/rpc/server";

import { cleanupTmp, connectManyWithConfig, MODEL, textScript, tmpDir } from "./harness.js";

afterEach(cleanupTmp);

const greeting = textScript("你好");

function validPngBase64(): string {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(32, 16);
  bytes.writeUInt32BE(32, 20);
  return bytes.toString("base64");
}

function writeMemoryMd(
  dir: string,
  entry: { name: string; description: string; type: string; content: string },
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${entry.name}.md`),
    `---\nname: ${entry.name}\ndescription: ${entry.description}\ntype: ${entry.type}\n---\n\n${entry.content}\n`,
    "utf8",
  );
}

async function waitOpeningIdle(
  api: Awaited<ReturnType<typeof connectManyWithConfig>>["client"]["runtime"],
  id: string,
): Promise<void> {
  await vi.waitFor(async () => {
    const current = (await api.getAssistant(id))?.current?.sessionId;
    const summary = (await api.listSessions()).find((s) => s.id === current);
    expect(summary).toMatchObject({ openHere: true });
    expect(summary).not.toHaveProperty("status");
  });
}

describe("远程助理设置权限（ADR-0147 修订第 7 节）", () => {
  it("第 16 条：允许的每个字段可远程修改；创建、删除和聊天软件操作被拒且不调用 Core", async () => {
    const provider = new FakeProvider({
      scripts: [greeting],
      models: [
        {
          ref: { provider: "fake", model: "fake-model" },
          capabilities: {
            toolCalls: true,
            parallelToolCalls: true,
            reasoning: "visible",
            reasoningEffort: ["low", "high"],
            imageInput: true,
            promptCache: false,
            editTool: "edit",
          },
        },
        {
          ref: { provider: "fake", model: "fast-model" },
          capabilities: {
            toolCalls: true,
            parallelToolCalls: true,
            reasoning: "none",
            imageInput: false,
            promptCache: false,
            editTool: "edit",
          },
        },
      ],
    });
    const h = await connectManyWithConfig({ scheduler: true, provider });
    const phone = await h.add();
    const api = h.client.runtime;
    const remote = phone.client.runtime;

    const core = h.runtimes[0];
    if (!core) throw new Error("缺少 runtime");
    const createSpy = vi.spyOn(core, "createAssistant");
    const deleteSpy = vi.spyOn(core, "deleteAssistant");
    const listChatsSpy = vi.spyOn(core, "listAssistantChats");
    const pairChatSpy = vi.spyOn(core, "pairAssistantChat");
    const disconnectChatSpy = vi.spyOn(core, "disconnectAssistantChat");
    const setBriefingSpy = vi.spyOn(core, "setAssistantChatBriefing");

    // 远程不能创建助理（且 Core 未被调用）
    await expect(remote.createAssistant({ name: "黑客助理", model: MODEL })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    expect(createSpy).not.toHaveBeenCalled();

    // 本机创建助理和一个项目会话
    const { id } = await api.createAssistant({
      name: "助理",
      model: MODEL,
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
    });
    await waitOpeningIdle(api, id);
    const { session: projSession } = await api.createSession({ model: MODEL, cwd: h.ws });
    await projSession.close();

    // 远程可以修改全部允许字段
    const updated1 = await remote.updateAssistant({
      id,
      name: "小夜",
      model: MODEL,
      reasoningEffort: "high",
      permissionPreset: "smart",
      alwaysAllow: { start: true, send: true },
      addWorkspaces: [h.ws],
      instructions: "周末不用发简报",
      avatar: { figure: "cat", looks: { cat: { color: "ink", acc: "nightcap" } } },
    });
    expect(updated1).toMatchObject({
      id,
      name: "小夜",
      model: MODEL,
      reasoningEffort: "high",
      permissionPreset: "smart",
      alwaysAllow: { start: true, send: true },
      workspaces: [h.ws],
      instructions: "周末不用发简报",
      avatar: { figure: "cat", looks: { cat: { color: "ink", acc: "nightcap" } } },
    });

    // 清除思考档位、换模型、移除工作目录、上传形象图片
    const updated2 = await remote.updateAssistant({
      id,
      model: "fake/fast-model",
      reasoningEffort: null,
      removeWorkspaces: [h.ws],
    });
    expect(updated2.model).toBe("fake/fast-model");
    expect(updated2.reasoningEffort).toBeUndefined();
    expect(updated2.workspaces).toEqual([]);

    const png = validPngBase64();
    const withImage = await remote.setAssistantImage({ id, data: png });
    expect(withImage.avatar?.figure).toBe("image");
    expect(await remote.readAssistantImage(id)).toMatchObject({ data: png });

    // 远程不能删除助理、不能操作聊天软件，且 Core 未被调用
    await expect(remote.deleteAssistant(id)).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(remote.listAssistantChats()).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      remote.startAssistantChatPairing({ platform: "weixin", pairingId: "p1" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      remote.submitAssistantChatPairingCode({ pairingId: "p1", code: "1234" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(remote.cancelAssistantChatPairing({ pairingId: "p1" })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    await expect(remote.disconnectAssistantChat("weixin")).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    await expect(
      remote.setAssistantChatBriefing({ platform: "weixin", enabled: true }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(listChatsSpy).not.toHaveBeenCalled();
    expect(pairChatSpy).not.toHaveBeenCalled();
    expect(disconnectChatSpy).not.toHaveBeenCalled();
    expect(setBriefingSpy).not.toHaveBeenCalled();

    await h.client.shutdown();
    await Promise.all([h.served, phone.served]);
  });

  it("第 16 条：请求携带白名单外字段或未来新字段时被拒绝且不调用 Core", async () => {
    const h = await connectManyWithConfig({ scheduler: true, scripts: [greeting] });
    const phone = await h.add();
    const api = h.client.runtime;
    const { id } = await api.createAssistant({
      name: "原名",
      model: MODEL,
      permissionPreset: "default",
      workspaces: [],
      instructions: "原指令",
    });
    await waitOpeningIdle(api, id);
    const core = h.runtimes[0];
    if (!core) throw new Error("缺少 runtime");
    const updateSpy = vi.spyOn(core, "updateAssistant");

    // 未来新字段、内部字段、嵌套越权字段一律被拒
    const badPayloads: Record<string, unknown>[] = [
      { id, openingPending: true },
      { id, futureSetting: "evil" },
      { id, name: "改名", unknownField: 1 },
      { id, alwaysAllow: { start: true, shell: true } },
      { id, avatar: { figure: "image", image: "../../secret.png" } },
      { id, workspaces: [h.ws] },
    ];
    for (const payload of badPayloads) {
      await expect(phone.client.call("assistant.update", payload as never)).rejects.toMatchObject({
        code: "remote_not_allowed",
      });
    }
    await expect(
      phone.client.call("assistant.setAvatarImage", {
        id,
        data: validPngBase64(),
        extra: "bad",
      } as never),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    expect(updateSpy).not.toHaveBeenCalled();
    const after = await api.getAssistant(id);
    expect(after).toMatchObject({ name: "原名", instructions: "原指令", workspaces: [] });

    await h.client.shutdown();
    await Promise.all([h.served, phone.served]);
  });

  it("第 17 条：工作目录按真实路径比对已有会话，未信任项目可添不授信，拒绝越权路径与整表替换，不存在目录可移除", async () => {
    const h = await connectManyWithConfig({ scheduler: true, scripts: [greeting] });
    const phone = await h.add();
    const api = h.client.runtime;
    const remote = phone.client.runtime;

    // 1. 已有会话的未信任项目（含项目配置 .nocturne/config.json）
    const untrustedProj = tmpDir("nct-rpc-untrusted-");
    mkdirSync(path.join(untrustedProj, ".nocturne"), { recursive: true });
    writeFileSync(path.join(untrustedProj, ".nocturne", "config.json"), '{"rules":[]}');
    const { session: s1 } = await api.createSession({ model: MODEL, cwd: untrustedProj });
    await s1.close();

    // 2. 没有会话的目录
    const unusedDir = tmpDir("nct-rpc-unused-");

    // 3. 稍后会被删掉、但先在本机加进助理的目录
    const removableDir = tmpDir("nct-rpc-removed-");

    // 4. 符号链接指向没有会话的目录
    const linkParent = tmpDir("nct-rpc-link-parent-");
    const symlinkDir = path.join(linkParent, "link-to-unused");
    symlinkSync(unusedDir, symlinkDir, process.platform === "win32" ? "junction" : "dir");

    const { id } = await api.createAssistant({
      name: "助理",
      model: MODEL,
      permissionPreset: "default",
      workspaces: [removableDir],
      instructions: "",
    });
    await waitOpeningIdle(api, id);

    // 删除磁盘上的 removableDir，验证远程仍可移除不存在的目录
    rmSync(removableDir, { recursive: true, force: true });

    // 未信任但已有会话的目录可以添加，且添加不等于信任项目
    const added = await remote.updateAssistant({ id, addWorkspaces: [untrustedProj] });
    expect(added.workspaces).toContain(untrustedProj);
    const grantWorkspaces = await api.listGrantWorkspaces();
    const untrustedGrant = grantWorkspaces.find((w) => w.workspace === untrustedProj);
    expect(untrustedGrant?.trusted ?? false).toBe(false);

    // 没有会话的目录被拒绝
    await expect(remote.updateAssistant({ id, addWorkspaces: [unusedDir] })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });

    // 相对路径被拒绝
    await expect(
      remote.updateAssistant({ id, addWorkspaces: ["./relative"] }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    // 不存在的目录被拒绝
    await expect(
      remote.updateAssistant({ id, addWorkspaces: [path.join(unusedDir, "does-not-exist")] }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    // 符号链接指向无会话目录被拒绝
    await expect(remote.updateAssistant({ id, addWorkspaces: [symlinkDir] })).rejects.toMatchObject(
      { code: "remote_not_allowed" },
    );

    // 整列表替换 workspaces 被拒绝
    await expect(remote.updateAssistant({ id, workspaces: [unusedDir] })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });

    // 已经不存在的目录可以移除
    const afterRemove = await remote.updateAssistant({ id, removeWorkspaces: [removableDir] });
    expect(afterRemove.workspaces).toEqual([untrustedProj]);

    await h.client.shutdown();
    await Promise.all([h.served, phone.served]);
  });

  it("第 18 条：仅可新建与修改助理简报/检查的时间间隔和开关，其他字段保持电脑原值，普通任务与提醒被拒", async () => {
    const h = await connectManyWithConfig({ scheduler: true, scripts: [greeting] });
    const phone = await h.add();
    const api = h.client.runtime;
    const remote = phone.client.runtime;

    const { id } = await api.createAssistant({
      name: "助理",
      model: MODEL,
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
    });
    await waitOpeningIdle(api, id);

    // 1. 没有任务时可以远程新建每日简报和定期检查
    const createdBriefing = await remote.saveAssistantTask({
      id,
      kind: "briefing",
      schedule: { type: "daily", time: "08:30" },
      enabled: true,
    });
    expect(createdBriefing).toMatchObject({
      kind: "briefing",
      name: "每日简报",
      prompt: "",
      enabled: true,
      schedule: { type: "daily", time: "08:30" },
    });

    const createdCheck = await remote.saveAssistantTask({
      id,
      kind: "check",
      schedule: { type: "interval", minutes: 240 },
      enabled: false,
    });
    expect(createdCheck).toMatchObject({
      kind: "check",
      name: "定期检查",
      prompt: "",
      enabled: false,
      schedule: { type: "interval", minutes: 240 },
    });

    // 2. 电脑上给简报设置了自定义提示词、模型、权限、工作区和名称
    await api.saveSchedule({
      id: createdBriefing.id,
      target: { assistantId: id },
      kind: "briefing",
      name: "自定义早报",
      prompt: "电脑上的专属简报提示词",
      workspace: h.ws,
      model: MODEL,
      permissionPreset: "read-only",
      reasoningEffort: "low",
      maxDurationMinutes: 30,
      schedule: { type: "daily", time: "07:00" },
      enabled: true,
    });

    // 3. 电脑上另建普通任务和提醒
    const normalTask = await api.saveSchedule({
      name: "普通定时任务",
      prompt: "检查构建",
      workspace: h.ws,
      schedule: { type: "daily", time: "09:00" },
      enabled: true,
    });
    const reminderTask = await api.saveSchedule({
      target: { assistantId: id },
      kind: "reminder",
      name: "喝水提醒",
      prompt: "记得喝水",
      schedule: { type: "once", at: "2099-01-01T09:00" },
      enabled: true,
    });

    // 4. 远程只改简报的时间和开关：其他字段保持电脑原值
    const updatedBriefing = await remote.saveAssistantTask({
      id,
      kind: "briefing",
      schedule: { type: "daily", time: "09:15" },
      enabled: false,
    });
    expect(updatedBriefing).toMatchObject({
      id: createdBriefing.id,
      name: "自定义早报",
      prompt: "电脑上的专属简报提示词",
      workspace: h.ws,
      model: MODEL,
      permissionPreset: "read-only",
      reasoningEffort: "low",
      maxDurationMinutes: 30,
      schedule: { type: "daily", time: "09:15" },
      enabled: false,
    });

    // 5. 请求里试图改提示词、模型、权限、工作目录：全部被拒绝且存下来的值不变
    for (const extra of [
      { prompt: "篡改提示词" },
      { model: "evil/model" },
      { permissionPreset: "bypass" },
      { workspace: tmpDir("nct-rpc-other-") },
      { name: "篡改名称" },
      { maxDurationMinutes: 999 },
      { taskId: normalTask.id },
      { target: { assistantId: "other-assistant" } },
    ]) {
      await expect(
        phone.client.call("assistant.saveTask", {
          id,
          kind: "briefing",
          schedule: { type: "daily", time: "10:00" },
          enabled: true,
          ...extra,
        } as never),
      ).rejects.toMatchObject({ code: "remote_not_allowed" });
    }

    // 6. 指向提醒、别的 assistantId、普通任务（含直接调 schedule.save / schedule.delete）全部被拒且任务不变
    await expect(
      phone.client.call("assistant.saveTask", {
        id,
        kind: "reminder",
        schedule: { type: "once", at: "2099-01-02T09:00" },
        enabled: false,
      } as never),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    await expect(
      remote.saveAssistantTask({
        id: "non-existent-assistant",
        kind: "briefing",
        schedule: { type: "daily", time: "10:00" },
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: "assistant_not_found" });

    await expect(
      remote.saveSchedule({
        id: normalTask.id,
        name: "改普通任务",
        prompt: "改",
        schedule: { type: "daily", time: "11:00" },
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    await expect(
      remote.saveSchedule({
        id: reminderTask.id,
        target: { assistantId: id },
        kind: "reminder",
        name: "改提醒",
        prompt: "改",
        schedule: { type: "once", at: "2099-01-02T09:00" },
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    await expect(remote.deleteSchedule({ id: normalTask.id })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });

    // 核对全部任务落盘值都没有被篡改
    const afterOverview = await api.getAssistant(id);
    expect(afterOverview?.tasks.find((t) => t.id === createdBriefing.id)).toMatchObject({
      name: "自定义早报",
      prompt: "电脑上的专属简报提示词",
      workspace: h.ws,
      model: MODEL,
      permissionPreset: "read-only",
      schedule: { type: "daily", time: "09:15" },
      enabled: false,
    });
    expect(afterOverview?.tasks.find((t) => t.id === reminderTask.id)).toMatchObject({
      name: "喝水提醒",
      prompt: "记得喝水",
      enabled: true,
    });
    expect((await api.listSchedules()).tasks.find((t) => t.id === normalTask.id)).toMatchObject({
      name: "普通定时任务",
      prompt: "检查构建",
      enabled: true,
    });

    await h.client.shutdown();
    await Promise.all([h.served, phone.served]);
  });

  it("第 19 条：仅限助理记忆列表/读取/删除，不泄露用户/项目记忆和绝对路径，拒绝 .. 和清空", async () => {
    const h = await connectManyWithConfig({ scheduler: true, scripts: [greeting] });
    const phone = await h.add();
    const api = h.client.runtime;
    const remote = phone.client.runtime;

    const { id } = await api.createAssistant({
      name: "助理",
      model: MODEL,
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
    });
    await waitOpeningIdle(api, id);

    // 用本机文件系统直接写入全局、项目、助理三条记忆
    const desc = await api.describeMemory({ workspaceRoot: h.ws, assistantId: id });
    writeMemoryMd(desc.global.dir, {
      name: "secret-global",
      description: "用户隐私描述",
      type: "user",
      content: "全局机密内容",
    });
    if (!desc.project || !desc.assistant) throw new Error("缺少项目或助理记忆目录");
    writeMemoryMd(desc.project.dir, {
      name: "secret-project",
      description: "项目隐私描述",
      type: "project",
      content: "项目机密内容",
    });
    writeMemoryMd(desc.assistant.dir, {
      name: "assistant-note",
      description: "助理备忘",
      type: "feedback",
      content: "周末不发简报",
    });

    // 远程列出助理记忆：只包含助理记忆，不含用户/项目记忆和绝对路径
    const listed = await remote.listAssistantMemory({ id });
    expect(listed.entries).toHaveLength(1);
    expect(listed.entries[0]).toMatchObject({
      name: "assistant-note",
      description: "助理备忘",
      type: "feedback",
    });
    const rawListed = JSON.stringify(listed);
    expect(rawListed).not.toContain("secret-global");
    expect(rawListed).not.toContain("secret-project");
    expect(rawListed).not.toContain("用户隐私");
    expect(rawListed).not.toContain("项目隐私");
    expect(rawListed).not.toContain(h.home);
    expect(rawListed).not.toContain(desc.assistant.dir);
    expect(rawListed).not.toContain("otherProjects");
    expect(rawListed).not.toContain("global");

    // 远程读取助理记忆正文
    const entry = await remote.readAssistantMemory({ id, name: "assistant-note" });
    expect(entry).toMatchObject({
      scope: "assistant",
      name: "assistant-note",
      content: "周末不发简报",
    });
    expect(JSON.stringify(entry)).not.toContain(h.home);

    // 拒绝其他范围、带 .. 的名称、额外参数、memory.* 全家桶和清空
    await expect(remote.describeMemory({ assistantId: id })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    await expect(
      remote.readMemory({ scope: "global", name: "secret-global" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      remote.readMemory({ scope: "project", workspaceRoot: h.ws, name: "secret-project" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      remote.deleteMemory({ scope: "global", name: "secret-global" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(remote.clearMemory({ scope: "assistant", key: id })).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    await expect(
      remote.readAssistantMemory({ id, name: "../global/secret-global" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      remote.deleteAssistantMemory({ id, name: "../global/secret-global" }),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      phone.client.call("assistant.listMemory", { id, scope: "global" } as never),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(
      phone.client.call("assistant.readMemory", {
        id,
        name: "secret-global",
        scope: "global",
      } as never),
    ).rejects.toMatchObject({ code: "remote_not_allowed" });

    // 远程删除助理记忆成功，用户和项目记忆丝毫未动
    await remote.deleteAssistantMemory({ id, name: "assistant-note" });
    expect((await remote.listAssistantMemory({ id })).entries).toEqual([]);
    const afterDesc = await api.describeMemory({ workspaceRoot: h.ws, assistantId: id });
    expect(afterDesc.global.entries.map((e) => e.name)).toEqual(["secret-global"]);
    expect(afterDesc.project?.entries.map((e) => e.name)).toEqual(["secret-project"]);

    await h.client.shutdown();
    await Promise.all([h.served, phone.served]);
  });

  it("第 20、21 条：外部 agent 白名单不变；会话级修改对助理段依然被拒；initialize 暴露能力标识", async () => {
    // 外部 agent 白名单不含任何助理/任务/记忆写方法
    const assistantMethods = REMOTE_METHODS.filter((m) => m.startsWith("assistant."));
    for (const method of assistantMethods) {
      expect(AGENT_READONLY_METHODS).not.toContain(method);
      expect(AGENT_RUN_METHODS).not.toContain(method);
    }

    const h = await connectManyWithConfig({ scheduler: true, scripts: [greeting] });
    const phone = await h.add();
    const api = h.client.runtime;
    const { id } = await api.createAssistant({
      name: "助理",
      model: MODEL,
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
    });
    await waitOpeningIdle(api, id);
    const currentId = (await api.getAssistant(id))?.current?.sessionId;
    if (!currentId) throw new Error("缺少当前段");

    // 远程会话级 setModel / setReasoningEffort / setPermissionPreset 对助理段仍拒绝
    const { session } = await phone.client.runtime.resumeSession(currentId);
    await expect(session.setModel(MODEL)).rejects.toMatchObject({ code: "remote_not_allowed" });
    await expect(session.setReasoningEffort("high")).rejects.toMatchObject({
      code: "remote_not_allowed",
    });
    await expect(session.setPermissionPreset("smart")).rejects.toMatchObject({
      code: "remote_not_allowed",
    });

    const core = h.runtimes[0];
    if (!core) throw new Error("缺少 runtime");
    // initialize 返回 assistantSettings: true 且协议版本不变
    const [clientTransport, serverTransport] = createMemoryTransportPair();
    const extraServer = createRpcServer({
      nocturneVersion: "0.82.0",
      createRuntime: () => Promise.resolve({ runtime: core }),
    });
    const extraServed = extraServer.serve(serverTransport, { origin: "local" });
    const extraClient = createRpcClient(clientTransport, { clientName: "probe" });
    const init = await extraClient.initialize();
    expect(init.protocolVersion).toBe(1);
    expect(init.assistantSettings).toBe(true);
    extraClient.close();
    await extraServed;

    await h.client.shutdown();
    await Promise.all([h.served, phone.served]);
  });
});
