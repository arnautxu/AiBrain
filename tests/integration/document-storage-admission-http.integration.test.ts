import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileDocumentStorageGate } from "@/documents/storage-gate";
import { UploadValidationError } from "@/documents/upload-validation";

const state = vi.hoisted(() => ({ gate: null as FileDocumentStorageGate | null,
  bodyCalls: 0, parseFailure: null as unknown }));
vi.mock("server-only", () => ({}));
vi.mock("@/auth/session", () => ({ getSession: async () => ({ provider: "local",
  tenant: { id: "storage-lab" }, user: { id: "0198b9f0-6631-7000-8000-000000000501" } }) }));
vi.mock("@/auth/request-security", () => ({ isSameOriginMutation: async () => true }));
vi.mock("@/config/installation", () => ({ loadInstallationConfig: async () => ({ installationId: "storage-lab" }) }));
vi.mock("@/workbench/shared-access", () => ({ resolveThreadAccess: async () => ({ project: { id: "synthetic-project" } }) }));
vi.mock("@/library/server-resource-access", () => ({ assertLibraryResourceWritable: () => undefined,
  resolveThreadLibraryResource: vi.fn(), resourceLocationIndexForInstallation: vi.fn() }));
vi.mock("@/documents/server-service", () => ({ documentServicesForUser: async () => ({ storageGate: state.gate,
  staging: { rootDirectory: "/synthetic/staging" }, locks: {} }) }));
vi.mock("@/documents/multipart-upload", () => ({ parseStreamingDocumentUpload: async () => {
  state.bodyCalls += 1; throw state.parseFailure;
} }));
vi.mock("@/operations/server-logger", () => ({ operationalLogger: { warn: vi.fn() } }));

let root: string;
let available = 1_000_000_000n;
let measurementFailure: Error | null = null;
let missingCapacity = false;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "document-admission-http-"));
  available = 1_000_000_000n; measurementFailure = null; missingCapacity = false; state.bodyCalls = 0;
  state.parseFailure = Object.assign(new Error("/synthetic/private-path"), { code: "ENOSPC" });
  state.gate = new FileDocumentStorageGate({ rootDirectory: path.join(root, "locks"),
    capacityRoot: path.join(root, "data"), maxActiveUploads: 1,
    readCapacity: async () => {
      if (measurementFailure) throw measurementFailure;
      if (missingCapacity) return null as unknown as { bavail: bigint; bsize: bigint; blocks: bigint };
      return { bavail: available, bsize: 1n, blocks: 10_000_000_000n };
    } });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
async function post() {
  const { POST } = await import("@/app/api/threads/[threadId]/documents/route");
  return POST(new Request("http://localhost/api/threads/synthetic/documents", { method: "POST" }),
    { params: Promise.resolve({ threadId: "0198b9f0-6631-7000-8000-000000000501" }) });
}

describe("document upload admission HTTP errors", () => {
  it("returns clear 507 below 1 GB without parsing a body or exposing BigInts", async () => {
    available = 999_999_999n;
    const response = await post();
    expect(response.status).toBe(507);
    expect(await response.json()).toEqual({ code: "DOCUMENT_STORAGE_INSUFFICIENT_SPACE",
      error: "Cal almenys 1 GB d’espai lliure al servidor per adjuntar fitxers. Allibera espai i torna-ho a provar." });
    expect(state.bodyCalls).toBe(0);
    available = 1_000_000_000n;
    await expect(state.gate!.run(() => "slot released")).resolves.toBe("slot released");
  });
  it.each([false, true])("returns safe 503 for failed or null measurement (null: %s)", async (nullResult) => {
    if (nullResult) missingCapacity = true;
    else measurementFailure = new Error("/synthetic/private-volume: provider diagnostic");
    const response = await post();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "DOCUMENT_STORAGE_CAPACITY_UNAVAILABLE",
      error: "No s’ha pogut comprovar l’espai disponible per adjuntar fitxers. Torna-ho a provar." });
    expect(state.bodyCalls).toBe(0);
    measurementFailure = null; missingCapacity = false;
    await expect(state.gate!.run(() => "slot released")).resolves.toBe("slot released");
  });
  it.each([false, true])("admits at equality and reports later ENOSPC as 507 (wrapped: %s)", async (wrapped) => {
    if (wrapped) state.parseFailure = new UploadValidationError("UPLOAD_MULTIPART_INVALID",
      "Could not persist multipart upload.", { cause: state.parseFailure });
    const response = await post();
    expect(response.status).toBe(507);
    const payload = await response.json();
    expect(payload.code).toBe("DOCUMENT_STORAGE_INSUFFICIENT_SPACE");
    expect(JSON.stringify(payload)).not.toContain("synthetic");
    expect(state.bodyCalls).toBe(1);
    await expect(state.gate!.run(() => "slot released")).resolves.toBe("slot released");
  });
});
