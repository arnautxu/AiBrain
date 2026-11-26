import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthSession } from "@/auth/types";
import type { InstallationConfig } from "@/config/installation-schema";
import { DEFAULT_AUTOMATION_EXECUTION_CONTEXT, type AutomationTask } from "@/automations/contracts";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  hostExecution: vi.fn(),
  runWorkerCodexTurn: vi.fn(),
  finishThreadTurn: vi.fn(),
  getThread: vi.fn(),
  beginThreadTurn: vi.fn(),
  recordAudience: vi.fn(),
  findLatestTaskThread: vi.fn(),
  messages: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/automations/host-analysis/execution", () => ({ hostExecution: mocks.hostExecution }));
vi.mock("@/runtime/worker-codex-turn", () => ({ runWorkerCodexTurn: mocks.runWorkerCodexTurn }));
vi.mock("@/runtime/config", () => ({
  readRuntimeConfig: () => ({ mode: "codex", approvalPolicy: "never", sandbox: "workspace-write" }),
}));
vi.mock("@/runtime/approval-store", () => ({ FileApprovalStore: class {} }));
vi.mock("@/memory", () => ({ LocalFileMemoryService: class {} }));
vi.mock("@/runtime/memory-turn", () => ({ FileMemoryTurnAuditSink: class {} }));
vi.mock("@/runtime/permission-turn", () => ({ resolveServerTurnPermissions: vi.fn(async () => ({})) }));
vi.mock("@/automations/audience-store", () => ({
  FileAutomationAudienceStore: class {
    record = mocks.recordAudience;
    findLatestTaskThread = mocks.findLatestTaskThread;
  },
}));
vi.mock("@/connectors/mentions", () => ({
  authorizedConnectorMentionIdsForTurn: vi.fn(async () => ["gmail", "attio"]),
}));
vi.mock("@/settings/server-service", () => ({
  featurePolicyForIdentity: vi.fn(async () => ({ "web-search": true, skills: true })),
}));
vi.mock("@/workbench/store", () => ({
  createThread: vi.fn(async () => ({ id: "30000000-0000-4000-8000-000000000001" })),
  getThreadRuntimeContext: vi.fn(async () => ({
    projectId: "20000000-0000-4000-8000-000000000001",
    workspaceKey: "workspace",
    projectName: "Operaciones",
    projectInstructions: "",
    projectMemory: "",
    projectSources: [],
    visibleProjects: [],
    runtimeThreadToken: "old-runtime",
    branchHistory: "old conversation",
  })),
  beginThreadTurn: mocks.beginThreadTurn,
  getThread: mocks.getThread,
  finishThreadTurn: mocks.finishThreadTurn,
}));

import { executeScheduledTurn } from "@/automations/executor";
import { createThread } from "@/workbench/store";

const session: AuthSession = {
  provider: "local",
  user: { id: "00000000-0000-4000-8000-000000000001", name: "David", email: "david@example.test" },
  tenant: { id: "automation-qa", name: "Automation QA" },
  expiresAt: "2030-01-01T00:00:00.000Z",
};

const installation = {
  installationId: "automation-qa",
  companyName: "Automation QA",
  branding: { productName: "AiBrain" },
  paths: { dataRoot: "/tmp/aibrain-executor-data", usersRoot: "/tmp/aibrain-executor-users" },
} as unknown as Readonly<InstallationConfig>;

const task: AutomationTask = {
  schemaVersion: 1,
  id: "10000000-0000-4000-8000-000000000001",
  installationId: installation.installationId,
  userId: session.user.id,
  audience: { membershipPolicy: "current", userIds: [session.user.id], groupIds: [] },
  name: "Hello",
  prompt: "Usa @gmail y la skill autorizada para preparar hello.",
  projectId: "20000000-0000-4000-8000-000000000001",
  projectName: "Operaciones",
  timeZone: "Europe/Madrid",
  schedule: { kind: "once", runAt: "2030-08-30T08:02:00.000Z" },
  executionContext: DEFAULT_AUTOMATION_EXECUTION_CONTEXT,
  state: "active",
  nextRunAt: "2030-08-30T08:02:00.000Z",
  lastRunAt: null,
  lastRunStatus: null,
  lastRunError: null,
  retryAt: null,
  manualRun: null,
  deletedAt: null,
  cancellationRequestedAt: null,
  lease: null,
  createdAt: "2030-08-30T08:00:00.000Z",
  updatedAt: "2030-08-30T08:00:00.000Z",
};

beforeEach(() => {
  mocks.messages = [];
  mocks.runWorkerCodexTurn.mockReset();
  mocks.finishThreadTurn.mockClear();
  mocks.getThread.mockReset();
  mocks.getThread.mockImplementation(async () => ({ messages: mocks.messages }));
  mocks.beginThreadTurn.mockReset();
  mocks.findLatestTaskThread.mockReset().mockResolvedValue(null);
  mocks.recordAudience.mockClear();
  vi.mocked(createThread).mockClear();
  mocks.beginThreadTurn.mockImplementation(async (_session, _threadId, userMessage, assistantMessage) => {
    mocks.messages = [userMessage, assistantMessage];
    return { outcome: "created", assistantMessage };
  });
  mocks.finishThreadTurn.mockImplementation(async (_session, _threadId, assistantMessage) => {
    mocks.messages = [mocks.messages[0]!, assistantMessage];
  });
  mocks.runWorkerCodexTurn.mockImplementation(async (...args: unknown[]) => {
    const emit = args[10] as (event: unknown) => Promise<void>;
    await emit({ type: "runtimeThread", threadToken: "private-occurrence-runtime" });
    await emit({ type: "content", value: "TEST-AUTO-P0-OK" });
    await emit({ type: "done" });
  });
});

describe("scheduled automation execution", () => {
  it("runs without a browser session with live web, current skills and authorized @ connectors", async () => {
    await expect(executeScheduledTurn({
      installation,
      session,
      task,
      runKey: `${task.id}:${task.nextRunAt}`,
    })).resolves.toEqual({ threadId: "30000000-0000-4000-8000-000000000001" });

    const call = mocks.runWorkerCodexTurn.mock.calls[0];
    expect(call?.[0]).toMatchObject({
      message: task.prompt,
      options: {
        webSearch: true,
        inheritAuthorizedSkills: true,
        connectorMentions: ["gmail", "attio"],
        attachments: [],
      },
    });
    expect(call?.[16]).toBeUndefined();
    expect(call?.[17]).toBe(session);
    expect(call?.[18]).toBe(true);
    expect(call?.[3]).toBeNull();
    expect(call?.[13]).toMatchObject({ runtimeThreadToken: null, branchHistory: null });
    expect(mocks.finishThreadTurn).toHaveBeenCalledOnce();
    expect(mocks.messages).toEqual([
      expect.objectContaining({ role: "user", content: task.prompt }),
      expect.objectContaining({ role: "assistant", status: "complete", content: "TEST-AUTO-P0-OK" }),
    ]);
  });

  it("keeps new occurrences in the existing result chat without replaying its context", async () => {
    const chat = "30000000-0000-4000-8000-000000000007";
    mocks.findLatestTaskThread.mockResolvedValue({ threadId: chat });
    const first = `${task.id}:2030-08-30T08:02:00.000Z`;
    const second = `${task.id}:2030-08-31T08:02:00.000Z`;
    const recorded = [] as Array<Record<string, unknown>>;
    mocks.beginThreadTurn.mockImplementation(async (_session, _threadId, userMessage, assistantMessage) => {
      recorded.push(userMessage, assistantMessage);
      mocks.messages = [...recorded];
      return { outcome: "created", assistantMessage };
    });
    mocks.finishThreadTurn.mockImplementation(async (_session, _threadId, assistantMessage) => {
      recorded[recorded.length - 1] = assistantMessage;
      mocks.messages = [...recorded];
    });

    await expect(executeScheduledTurn({ installation, session, task, runKey: first })).resolves.toEqual({ threadId: chat });
    await expect(executeScheduledTurn({ installation, session, task, runKey: second })).resolves.toEqual({ threadId: chat });

    expect(createThread).not.toHaveBeenCalled();
    expect(mocks.recordAudience.mock.calls.map(([delivery]) => [delivery.runKey, delivery.threadId]))
      .toEqual([[first, chat], [second, chat]]);
    expect(mocks.runWorkerCodexTurn.mock.calls.map((call) => [call[0].threadId, call[3], call[13].branchHistory]))
      .toEqual([[chat, null, null], [chat, null, null]]);
    expect(mocks.finishThreadTurn.mock.calls.map((call) => [call[1], call[3]]))
      .toEqual([[chat, null], [chat, null]]);
    expect(new Set(recorded.map(({ id }) => id)).size).toBe(4);
    expect(recorded.filter(({ role, status }) => role === "assistant" && status === "complete")).toHaveLength(2);
  });

  it("does not mark an occurrence successful when the result conversation is empty", async () => {
    mocks.runWorkerCodexTurn.mockImplementationOnce(async (...args: unknown[]) => {
      const emit = args[10] as (event: unknown) => Promise<void>;
      await emit({ type: "done" });
    });

    await expect(executeScheduledTurn({
      installation,
      session,
      task,
      runKey: `${task.id}:${task.nextRunAt}:empty`,
    })).rejects.toThrow("sin un resultado visible");
  });

  it("requires prompt and terminal content to survive durable thread readback", async () => {
    mocks.getThread.mockResolvedValueOnce({ messages: [] });
    await expect(executeScheduledTurn({
      installation,
      session,
      task,
      runKey: `${task.id}:${task.nextRunAt}:readback`,
    })).rejects.toThrow("no conserva el prompt y el resultado terminal");
  });

  it("rejects an empty terminal result recovered after a worker restart", async () => {
    mocks.beginThreadTurn.mockImplementationOnce(async (_session, _threadId, userMessage, assistantMessage) => {
      const empty = { ...assistantMessage, status: "complete" };
      mocks.messages = [userMessage, empty];
      return { outcome: "existing", assistantMessage: empty };
    });
    await expect(executeScheduledTurn({
      installation,
      session,
      task,
      runKey: `${task.id}:${task.nextRunAt}:recovered-empty`,
      existingThreadId: "30000000-0000-4000-8000-000000000001",
    })).rejects.toThrow("sin un resultado visible");
    expect(mocks.runWorkerCodexTurn).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.useRealTimers());

describe("host analysis terminal boundary", () => {
  const host = () => ({ message: "Prepared original sources", signal: new AbortController().signal,
    policy: { webSearch: false, businessReads: false }, dispose: vi.fn(),
    documents: vi.fn(async () => []), validate: vi.fn(async (text: string) => `restored:${text}`) });
  it("prepares exact host input/options and validates before any terminal success", async () => {
    const adapter = host(); mocks.hostExecution.mockResolvedValueOnce(adapter);
    const calls: string[] = [];
    adapter.validate.mockImplementation(async text => { calls.push("validate"); expect(mocks.finishThreadTurn).not.toHaveBeenCalled(); return `restored:${text}`; });
    await executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: `${task.id}:manual:test` });
    expect(calls).toEqual(["validate"]);
    expect(mocks.runWorkerCodexTurn.mock.calls[0][0]).toMatchObject({ message: adapter.message, preferences: { tone: "direct", language: "es" }, options: { experience: "smart", webSearch: false, imageGeneration: false, inheritAuthorizedSkills: false, connectorMentions: [] } });
    expect(mocks.runWorkerCodexTurn.mock.calls[0][21]).toBe(adapter.policy);
    expect(mocks.messages[1]).toMatchObject({ status: "complete", content: "restored:TEST-AUTO-P0-OK" });
    expect(adapter.dispose).toHaveBeenCalledOnce();
  });
  it("keeps exact coverage failure as an error and never persists unvalidated output as complete", async () => {
    const adapter = host(); adapter.validate.mockRejectedValueOnce(Error("AUTOMATION_SOURCE_COVERAGE_MISMATCH")); mocks.hostExecution.mockResolvedValueOnce(adapter);
    await expect(executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: `${task.id}:manual:test` })).rejects.toThrow("AUTOMATION_SOURCE_COVERAGE_MISMATCH");
    expect(mocks.messages[1]).toMatchObject({ status: "error", content: "TEST-AUTO-P0-OK", activity: expect.arrayContaining([expect.objectContaining({ detail: "AUTOMATION_SOURCE_COVERAGE_MISMATCH", status: "failed" })]) });
    expect(adapter.dispose).toHaveBeenCalledOnce();
  });
  it("preserves partial work and the actual timeout instead of calling it non-read-only", async () => {
    const controller = new AbortController();
    const adapter = { ...host(), signal: controller.signal };
    mocks.hostExecution.mockResolvedValueOnce(adapter);
    mocks.runWorkerCodexTurn.mockImplementationOnce(async (...args: unknown[]) => {
      const emit = args[10] as (event: unknown) => Promise<void>;
      await emit({ type: "content", value: "Partial analysis" });
      for (let i = 0; i < 36; i++) await emit({ type: "activity", item: { id: `step-${i}`, kind: "tool", label: `Read ${i}`, status: "complete" } });
      for (let i = 0; i < 22; i++) await emit({ type: "toolResult", item: { id: `read-${i}`, kind: "app", title: "Read", status: "complete", summary: null, output: "source", sourceIds: [], createdAt: new Date().toISOString() } });
      controller.abort(Error("HOST_EXECUTION_TIMEOUT"));
      await emit({ type: "stopped" });
    });
    await expect(executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: "timeout" })).rejects.toThrow("HOST_EXECUTION_TIMEOUT");
    expect(mocks.messages[1]).toMatchObject({ status: "error", content: "Partial analysis", activity: expect.arrayContaining([expect.objectContaining({ detail: "HOST_EXECUTION_TIMEOUT", status: "failed" })]) });
    expect(mocks.messages[1].activity).toHaveLength(37);
    expect(mocks.messages[1].toolResults).toHaveLength(22);
    expect(adapter.validate).not.toHaveBeenCalled();
  });
  it("preserves model errors separately from permission violations", async () => {
    const adapter = host(); mocks.hostExecution.mockResolvedValueOnce(adapter);
    mocks.runWorkerCodexTurn.mockImplementationOnce(async (...args: unknown[]) => {
      await (args[10] as (event: unknown) => Promise<void>)({ type: "error", message: "Provider unavailable" });
    });
    await expect(executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: "model-error" })).rejects.toThrow("HOST_MODEL_ERROR");
    expect(mocks.messages[1]).toMatchObject({ status: "error", content: "Provider unavailable", activity: expect.arrayContaining([expect.objectContaining({ detail: "HOST_MODEL_ERROR", output: "Provider unavailable" })]) });
    expect(adapter.validate).not.toHaveBeenCalled();
  });
  it("still rejects an actual approval request as non-read-only", async () => {
    const adapter = host(); mocks.hostExecution.mockResolvedValueOnce(adapter);
    mocks.runWorkerCodexTurn.mockImplementationOnce(async (...args: unknown[]) => {
      const emit = args[10] as (event: unknown) => Promise<void>;
      await emit({ type: "approval", item: { id: "approval", status: "pending" } });
      await emit({ type: "done" });
    });
    await expect(executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: "approval" })).rejects.toThrow("AUTOMATION_NON_READ_ONLY_RESULT");
    expect(adapter.validate).not.toHaveBeenCalled();
  });
  it("bounds cooperative shutdown even if the runtime ignores cancellation and ignores late events", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const adapter = { ...host(), signal: controller.signal };
    mocks.hostExecution.mockResolvedValueOnce(adapter);
    let lateEmit!: (event: unknown) => Promise<void>;
    let finish!: () => void;
    mocks.runWorkerCodexTurn.mockImplementationOnce(async (...args: unknown[]) => {
      lateEmit = args[10] as typeof lateEmit;
      await lateEmit({ type: "content", value: "Before deadline" });
      controller.abort(Error("HOST_EXECUTION_TIMEOUT"));
      await new Promise<void>(resolve => { finish = resolve; });
    });
    const execution = executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: "unresponsive" });
    const rejected = expect(execution).rejects.toThrow("HOST_EXECUTION_TIMEOUT");
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    const saved = structuredClone(mocks.messages[1]);
    await lateEmit({ type: "content", value: "LATE" });
    await lateEmit({ type: "done" });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.messages[1]).toEqual(saved);
    expect(mocks.finishThreadTurn).toHaveBeenCalledOnce();
    expect(adapter.validate).not.toHaveBeenCalled();
    expect(adapter.dispose).toHaveBeenCalledOnce();
  });
  it("revalidates already restored persisted results after recovery without inference", async () => {
    const adapter = host(); mocks.hostExecution.mockResolvedValueOnce(adapter);
    mocks.beginThreadTurn.mockImplementationOnce(async (_session, _threadId, userMessage, assistantMessage) => {
      const result = { ...assistantMessage, status: "complete", content: "restored result" };
      mocks.messages = [userMessage, result]; return { outcome: "existing", assistantMessage: result };
    });
    await executeScheduledTurn({ installation, session, task: { ...task, schedule: { kind: "external" } }, runKey: `${task.id}:manual:test` });
    expect(adapter.validate).toHaveBeenCalledWith("restored result", "30000000-0000-4000-8000-000000000001", true);
    expect(mocks.runWorkerCodexTurn).not.toHaveBeenCalled();
  });
});
