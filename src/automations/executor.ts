import { createHash } from "node:crypto";
import type { AuthSession } from "@/auth/types";
import type { InstallationConfig } from "@/config/installation-schema";
import type { ChatMessage, ChatRequest, ChatStreamEvent } from "@/lib/chat-contract";
import { applyChatStreamEvent } from "@/lib/chat-contract";
import { readRuntimeConfig } from "@/runtime/config";
import { FileApprovalStore } from "@/runtime/approval-store";
import { LocalFileMemoryService } from "@/memory";
import { FileMemoryTurnAuditSink } from "@/runtime/memory-turn";
import { resolveServerTurnPermissions } from "@/runtime/permission-turn";
import { runWorkerCodexTurn, type WorkerCodexTurnEvent } from "@/runtime/worker-codex-turn";
import {
  beginThreadTurn,
  createThread,
  finishThreadTurn,
  getThread,
  getThreadRuntimeContext,
} from "@/workbench/store";
import { WorkbenchNotFoundError } from "@/workbench/errors";
import type { AutomationTask } from "@/automations/contracts";
import { FileAutomationAudienceStore } from "@/automations/audience-store";
import { authorizedConnectorMentionIdsForTurn } from "@/connectors/mentions";
import { featurePolicyForIdentity } from "@/settings/server-service";
import { awaitHostTurn, hostFailure } from "@/automations/host-analysis/outcome";
import { hostExecution } from "@/automations/host-analysis/execution";
import { turnDocumentChatAttachments } from "@/documents/turn-attachments";
import { scheduledTurnOptions } from "@/automations/execution-context";

function stableUuid(value: string) {
  const bytes = createHash("sha256").update(value).digest("hex").slice(0, 32).split("");
  bytes[12] = "4";
  bytes[16] = "8";
  const hex = bytes.join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function message(id: string, role: ChatMessage["role"], content: string, status: ChatMessage["status"], createdAt: string): ChatMessage {
  return {
    id,
    role,
    content,
    status,
    createdAt,
    activity: [],
    plan: [],
    approvals: [],
    diff: "",
    attachments: [],
    artifacts: [],
    sources: [],
    toolResults: [],
  };
}

export type ScheduledExecutionInput = {
  installation: Readonly<InstallationConfig>;
  session: AuthSession;
  task: AutomationTask;
  runKey: string;
  existingThreadId?: string | null;
  onThreadPrepared?: (threadId: string) => Promise<void>;
  signal?: AbortSignal;
};

/** Executes the prompt as a real persistent AiBrain turn. It never sends an external message by itself. */
export async function executeScheduledTurn(input: ScheduledExecutionInput) {
  if (input.task.installationId !== input.installation.installationId || input.task.userId !== input.session.user.id || input.session.tenant.id !== input.installation.installationId) {
    throw new Error("La automatización no pertenece a este empleado o instalación.");
  }
  const host = input.task.schedule.kind === "external" ? await hostExecution(input) : null;
  try { return await executeTurn(input, host); } finally { host?.dispose(); }
}

async function executeTurn(input: ScheduledExecutionInput, host: Awaited<ReturnType<typeof hostExecution>> | null) {
  // The worker constructs its session from the installation's provisioned
  // employee record; retain this boundary immediately before a durable task
  // can enter the runtime as defence in depth against tenant/user mix-ups.
  if (input.task.installationId !== input.installation.installationId || input.task.userId !== input.session.user.id) {
    throw new Error("La automatización no pertenece a este empleado o instalación.");
  }
  const signal = host?.signal ?? input.signal ?? new AbortController().signal;
  const audience = new FileAutomationAudienceStore({
    installationId: input.installation.installationId,
    dataRoot: input.installation.paths.dataRoot,
  });
  const binding = {
    taskId: input.task.id,
    ownerUserId: input.task.userId,
    projectId: input.task.projectId,
  };
  let threadId = input.existingThreadId;
  let persistedContext: Awaited<ReturnType<typeof getThreadRuntimeContext>> | undefined;
  if (!threadId) {
    const previous = await audience.findLatestTaskThread(binding);
    if (previous) {
      try {
        const context = await getThreadRuntimeContext(input.session, previous.threadId);
        if (context.projectId !== binding.projectId) throw new Error("El proyecto de la automatización ha cambiado.");
        threadId = previous.threadId;
        persistedContext = context;
      } catch (error) {
        if (!(error instanceof WorkbenchNotFoundError)) throw error;
      }
    }
    if (!threadId) {
      // A process can stop after creating the chat but before recording the
      // occurrence. The stable task ID lets the next attempt reuse it.
      const stableId = stableUuid(JSON.stringify([
        "automation-workbench-thread", input.installation.installationId,
        binding.ownerUserId, binding.projectId, binding.taskId, previous?.threadId ?? null,
      ]));
      const thread = await createThread(input.session, binding.projectId, `Programada · ${input.task.name}`, { id: stableId });
      threadId = thread.id;
    }
  }
  await input.onThreadPrepared?.(threadId);
  await audience.record({ ...binding, runKey: input.runKey, threadId }, { reuseTaskThread: true });
  persistedContext ??= await getThreadRuntimeContext(input.session, threadId);
  // The workbench chat remains the durable result log. Every occurrence starts
  // its own Codex thread, with no previous conversation or inherited transcript.
  const context = { ...persistedContext, runtimeThreadToken: null, branchHistory: null };
  if (context.projectId !== input.task.projectId) throw new Error("El proyecto de la automatización ha cambiado.");
  const runtimeConfig = readRuntimeConfig(input.installation.installationId, context.workspaceKey);
  if (runtimeConfig.mode !== "codex") throw new Error("El runtime real de Codex no está activo.");
  const featurePolicy = await featurePolicyForIdentity(input.installation.installationId, input.session.user.id);
  if ((!host || host.policy.webSearch) && !featurePolicy["web-search"]) {
    throw new Error("La búsqueda web de esta automatización ya no está autorizada para el usuario.");
  }
  const connectorMentions = !host && input.task.executionContext.inheritAuthorizedConnectors
    ? await authorizedConnectorMentionIdsForTurn(input.session)
    : [];

  const prompt = host?.message ?? input.task.prompt;
  const userMessageId = stableUuid(`${input.runKey}:user`);
  const assistantMessageId = stableUuid(`${input.runKey}:assistant`);
  const assertPersistedResult = async (result: ChatMessage) => {
    if (result.status !== "complete" || !result.content.trim()) {
      throw new Error(result.content || "La ejecución programada terminó sin un resultado visible.");
    }
    const persisted = await getThread(input.session, threadId);
    const persistedPrompt = persisted.messages.find(({ id }) => id === userMessageId);
    const persistedResult = persisted.messages.find(({ id }) => id === assistantMessageId);
    if (persistedPrompt?.role !== "user" || persistedPrompt.content !== prompt ||
        persistedResult?.role !== "assistant" || persistedResult.status !== "complete" ||
        !persistedResult.content.trim()) {
      throw new Error("La conversación programada no conserva el prompt y el resultado terminal.");
    }
  };
  const startedAt = new Date().toISOString();
  const request: ChatRequest = {
    projectId: input.task.projectId,
    threadId,
    userMessageId,
    assistantMessageId,
    message: prompt,
    preferences: { tone: host ? "direct" : "balanced", language: "es", showActivity: true },
    options: scheduledTurnOptions({
      skillsAuthorized: !host && input.task.executionContext.inheritAuthorizedSkills && featurePolicy.skills,
      connectorMentions,
    }),
  };
  if (host) request.options = { ...request.options, experience: "smart", model: null, effort: null,
    webSearch: host.policy.webSearch, inheritAuthorizedSkills: false, connectorMentions: [] };
  const permissions = await resolveServerTurnPermissions(input.installation, {
    installationId: input.installation.installationId, userId: input.session.user.id,
    projectId: input.task.projectId, turnId: assistantMessageId,
  });
  const documents = host ? await host.documents(threadId, permissions) : [];
  if (host) request.options.documentUploadIds = documents.map(({ document }) => document.uploadId);
  const userMessage = message(userMessageId, "user", prompt, "complete", startedAt);
  userMessage.attachments = turnDocumentChatAttachments(documents);
  let assistantMessage = message(assistantMessageId, "assistant", "", "streaming", new Date(Date.now() + 1).toISOString());
  const begun = await beginThreadTurn(
    input.session,
    threadId,
    userMessage,
    assistantMessage,
    { retryExistingFailure: true },
  );
  assistantMessage = begun.assistantMessage;
  if (begun.outcome === "existing" && assistantMessage.status !== "streaming") {
    if (assistantMessage.status !== "complete") throw new Error(assistantMessage.content || "La ejecución anterior falló.");
    if (host) await host.validate(assistantMessage.content, threadId, true);
    await assertPersistedResult(assistantMessage);
    return { threadId, ...(host ? { deadlineAt: host.terminalDeadlineAt, finalize: host.finalize } : {}) };
  }

  const approvals = new FileApprovalStore({
    installationId: input.installation.installationId,
    userId: input.session.user.id,
    usersRoot: input.installation.paths.usersRoot,
  });
  const memory = {
    memoryService: new LocalFileMemoryService({ config: input.installation }),
    auditSink: new FileMemoryTurnAuditSink({
      installationId: input.installation.installationId,
      userId: input.session.user.id,
      usersRoot: input.installation.paths.usersRoot,
    }),
  };
  let hostEventsClosed = false;
  let runtimeFailure: string | undefined;
  let hostFailureCode: string | undefined;
  const emit = async (event: WorkerCodexTurnEvent) => {
    if (host && (hostEventsClosed || signal.aborted)) return;
    if (event.type === "error") runtimeFailure = event.message;
    if (event.type === "runtimeThread" || event.type === "runtimeTurn" || event.type === "runtimeUsage") return;
    assistantMessage = applyChatStreamEvent(assistantMessage, event as ChatStreamEvent);
  };

  try {
    const run = () => runWorkerCodexTurn(
      request,
      input.installation.installationId,
      input.session.user.id,
      null,
      runtimeConfig,
      permissions,
      approvals,
      memory,
      documents,
      signal,
      emit,
      undefined,
      input.installation.branding.productName,
      context,
      undefined,
      undefined,
      undefined,
      input.session,
      true,
      null,
      begun.outcome === "existing",
      host?.policy,
    );
    if (host) await awaitHostTurn(run, signal);
    else await run();
    if (host) {
      if (assistantMessage.approvals.length) throw Error("AUTOMATION_NON_READ_ONLY_RESULT");
      if (assistantMessage.status !== "complete") throw Error(runtimeFailure ?? (assistantMessage.status === "stopped" ? "HOST_ANALYSIS_STOPPED" : "HOST_MODEL_ERROR"));
      assistantMessage = { ...assistantMessage, content: await host.validate(assistantMessage.content, threadId) };
    }
  } catch (error) {
    if (host) {
      const failure = hostFailure(error, signal);
      hostFailureCode = failure.code;
      assistantMessage = { ...assistantMessage,
        content: assistantMessage.content || `${failure.label} (${failure.code})`,
        toolResults: assistantMessage.toolResults?.map(item => item.status === "running" ? { ...item, status: "stopped" as const } : item),
        activity: [...assistantMessage.activity.map(item => item.status === "running" || item.status === "waiting" ? { ...item, status: "stopped" as const } : item),
          { id: "host-analysis-outcome", kind: "system", status: "failed", label: failure.label, detail: failure.code,
            ...(failure.output || failure.cancellation ? { output: [failure.output, failure.cancellation].filter(Boolean).join("\n") } : {}) }],
      };
    }
    assistantMessage = applyChatStreamEvent(assistantMessage, {
      type: "error",
      message: error instanceof Error ? error.message : "La ejecución programada ha fallado.",
    });
  } finally {
    hostEventsClosed = true;
  }
  if (assistantMessage.status === "streaming") assistantMessage = { ...assistantMessage, status: "error" };
  // The execution's runtime is private to the occurrence and its recovery
  // journal. Keep any interactive runtime already bound to the visible chat.
  await finishThreadTurn(input.session, threadId, assistantMessage, null);
  if (hostFailureCode) throw Error(hostFailureCode);
  await assertPersistedResult(assistantMessage);
  return { threadId, ...(host ? { deadlineAt: host.terminalDeadlineAt, finalize: host.finalize } : {}) };
}
