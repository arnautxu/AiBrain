import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDocumentStorageGate } from "@/documents/storage-gate";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "aibrain-document-storage-gate-"));
  roots.push(root);
  return {
    root,
    lockRoot: path.join(root, "locks"),
    capacityRoot: path.join(root, "data"),
  };
}

const GiB = 1024n * 1024n * 1024n;

function capacity(availableBytes: bigint, totalBytes = 100n * GiB) {
  return async () => ({ bavail: availableBytes, blocks: totalBytes, bsize: 1n });
}

describe("installation-wide document storage admission", () => {
  it.each([1_000_000_000n, 1_000_000_001n])("admits at the decimal 1 GB boundary: %s bytes", async (available) => {
    const { lockRoot, capacityRoot } = await fixture();
    const gate = new FileDocumentStorageGate({
      rootDirectory: lockRoot,
      capacityRoot,
      readCapacity: capacity(available),
    });
    await expect(gate.run(() => "admitted")).resolves.toBe("admitted");
  });

  it("rejects one byte below 1 GB before invoking the operation", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    let invoked = false;
    const gate = new FileDocumentStorageGate({
      rootDirectory: lockRoot,
      capacityRoot,
      retryAfterMs: 7_500,
      readCapacity: capacity(999_999_999n),
    });
    await expect(gate.run(() => { invoked = true; })).rejects.toMatchObject({
      code: "DOCUMENT_STORAGE_INSUFFICIENT_SPACE",
      retryable: true,
      availableBytes: 999_999_999n,
      requiredBytes: 1_000_000_000n,
    });
    expect(invoked).toBe(false);
  });

  it("ignores legacy byte, ratio and burst settings even on a large volume", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    vi.stubEnv("AIBRAIN_MINIMUM_FREE_BYTES", "15000000000");
    vi.stubEnv("AIBRAIN_MINIMUM_FREE_RATIO", "0.20");
    vi.stubEnv("AIBRAIN_DOCUMENT_WORST_CASE_ACTIVE_BYTES", "4294967296");
    for (const overrides of [{}, { minimumFreeBytes: 15_000_000_000, minimumFreeRatioPpm: 200_000, worstCaseActiveBytes: 4_294_967_296 }]) {
      const gate = new FileDocumentStorageGate({
        rootDirectory: lockRoot,
        capacityRoot,
        maxActiveUploads: 64,
        ...overrides,
        readCapacity: capacity(1_000_000_000n, 10_000n * GiB),
      });
      await expect(gate.run(() => "admitted")).resolves.toBe("admitted");
    }
    // Legacy zero values also cannot lower the fixed admission threshold.
    const gate = new FileDocumentStorageGate({ rootDirectory: lockRoot, capacityRoot,
      minimumFreeBytes: 0, minimumFreeRatioPpm: 0, worstCaseActiveBytes: 0,
      readCapacity: capacity(999_999_999n) });
    await expect(gate.run(() => "unsafe")).rejects.toMatchObject({ code: "DOCUMENT_STORAGE_INSUFFICIENT_SPACE" });
  });

  it("allows two occupied slots at 1 GB without multiplying a byte reservation", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    const options = { rootDirectory: lockRoot, capacityRoot, maxActiveUploads: 2,
      readCapacity: capacity(1_000_000_000n) };
    let release!: () => void;
    let started!: () => void;
    const admitted = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const first = new FileDocumentStorageGate(options).run(async () => { started(); await held; });
    await admitted;
    try { await expect(new FileDocumentStorageGate(options).run(() => "second")).resolves.toBe("second"); }
    finally { release(); await first; }
  });

  it("propagates ENOSPC from later writes and releases the shared slot", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    const options = { rootDirectory: lockRoot, capacityRoot, maxActiveUploads: 1,
      readCapacity: capacity(1_000_000_000n) };
    const error = Object.assign(new Error("synthetic disk full"), { code: "ENOSPC" });
    await expect(new FileDocumentStorageGate(options).run(() => { throw error; })).rejects.toBe(error);
    await expect(new FileDocumentStorageGate(options).run(() => "released")).resolves.toBe("released");
  });

  it.each([
    null,
    { bavail: -1n, bsize: 1n, blocks: 1n },
    { bavail: 1n, bsize: 0n, blocks: 1n },
    { bavail: 1n, bsize: 1n, blocks: 0n },
    { bavail: 2n, bsize: 1n, blocks: 1n },
    { bavail: 1_000_000_000, bsize: 1n, blocks: 10_000_000_000n },
  ])("fails closed for invalid filesystem capacity: %#", async (invalid) => {
    const { lockRoot, capacityRoot } = await fixture();
    const gate = new FileDocumentStorageGate({ rootDirectory: lockRoot, capacityRoot,
      readCapacity: async () => invalid as unknown as { bavail: bigint; bsize: bigint; blocks: bigint } });
    await expect(gate.run(() => "unsafe")).rejects.toMatchObject({ code: "DOCUMENT_STORAGE_CAPACITY_UNAVAILABLE" });
  });

  it("applies active-upload backpressure across independent instances", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    const options = {
      rootDirectory: lockRoot,
      capacityRoot,
      maxActiveUploads: 1,
      minimumFreeBytes: 0,
      minimumFreeRatioPpm: 0,
      worstCaseActiveBytes: 128 * 1024 * 1024,
      readCapacity: capacity(10n * GiB),
    };
    const first = new FileDocumentStorageGate(options);
    const second = new FileDocumentStorageGate(options);
    let started!: () => void;
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const running = first.run(async () => {
      started();
      await held;
      return "first";
    });
    await admitted;

    await expect(second.run(() => "second")).rejects.toMatchObject({
      code: "DOCUMENT_STORAGE_BACKPRESSURE",
    });
    release();
    await expect(running).resolves.toBe("first");
    await expect(second.run(() => "second")).resolves.toBe("second");
  });

  it("fails closed when filesystem capacity cannot be measured", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    const gate = new FileDocumentStorageGate({
      rootDirectory: lockRoot,
      capacityRoot,
      maxActiveUploads: 1,
      minimumFreeBytes: 0,
      minimumFreeRatioPpm: 0,
      worstCaseActiveBytes: 128 * 1024 * 1024,
      readCapacity: async () => { throw new Error("synthetic statfs failure"); },
    });

    await expect(gate.run(() => "unsafe")).rejects.toMatchObject({
      code: "DOCUMENT_STORAGE_CAPACITY_UNAVAILABLE",
    });
    await expect(gate.run(() => "still retryable")).rejects.toMatchObject({
      code: "DOCUMENT_STORAGE_CAPACITY_UNAVAILABLE",
    });
  });

  it("rejects unsafe roots and capacity settings", async () => {
    const { lockRoot, capacityRoot } = await fixture();
    expect(() => new FileDocumentStorageGate({
      rootDirectory: path.parse(lockRoot).root,
      capacityRoot,
    })).toThrow(expect.objectContaining({ code: "DOCUMENT_STORAGE_GATE_INVALID" }));
    expect(() => new FileDocumentStorageGate({
      rootDirectory: lockRoot,
      capacityRoot,
      maxActiveUploads: 65,
    })).toThrow(expect.objectContaining({ code: "DOCUMENT_STORAGE_GATE_INVALID" }));
  });
});
