import { statfs } from "node:fs/promises";
import path from "node:path";
import { ResourceLockTimeoutError, StorageError } from "@/storage/errors";
import { ResourceLockManager, type ResourceLockLease } from "@/storage/resource-lock";

const DEFAULT_MAX_ACTIVE_UPLOADS = 2;
const DEFAULT_RETRY_AFTER_MS = 5_000;

/** Free space required at upload admission, in decimal bytes; not a file-size limit. */
export const DOCUMENT_UPLOAD_MINIMUM_FREE_BYTES = 1_000_000_000;

type FilesystemCapacity = {
  bavail: bigint;
  bsize: bigint;
  blocks: bigint;
};

function configuredInteger(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^(0|[1-9][0-9]*)$/u.test(raw)) {
    throw new StorageError("DOCUMENT_STORAGE_GATE_INVALID", `${name} must be a non-negative integer.`);
  }
  return checkedInteger(name, Number(raw), minimum, maximum);
}

function checkedInteger(name: string, value: number, minimum: number, maximum: number) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new StorageError(
      "DOCUMENT_STORAGE_GATE_INVALID",
      `${name} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return value;
}

export class DocumentStorageBackpressureError extends StorageError {
  readonly retryable = true;

  constructor(
    readonly retryAfterMs: number,
    readonly availableBytes: bigint,
    readonly requiredBytes: bigint,
  ) {
    super(
      "DOCUMENT_STORAGE_BACKPRESSURE",
      "Too many document uploads are active.",
    );
  }
}

export class DocumentStorageInsufficientSpaceError extends StorageError {
  readonly retryable = true;

  constructor(readonly availableBytes: bigint, readonly requiredBytes: bigint) {
    super(
      "DOCUMENT_STORAGE_INSUFFICIENT_SPACE",
      "At least 1 GB of free document storage is required to admit an upload.",
    );
  }
}

/**
 * Installation-wide admission for the complete upload + preview lifecycle.
 *
 * Each admission requires at least 1,000,000,000 available bytes, independently
 * of volume size or slot count. Shared slots still bound concurrent lifecycles;
 * this admission check does not reserve bytes or guarantee space for later writes.
 */
export class FileDocumentStorageGate {
  readonly rootDirectory: string;
  readonly capacityRoot: string;
  readonly maxActiveUploads: number;
  readonly minimumFreeBytes = DOCUMENT_UPLOAD_MINIMUM_FREE_BYTES;
  /** @deprecated Compatibility projection; admission no longer uses a ratio. */
  readonly minimumFreeRatioPpm = 0;
  /** @deprecated Compatibility projection; admission no longer reserves a burst. */
  readonly worstCaseActiveBytes = 0;
  readonly retryAfterMs: number;
  private readonly locks: ResourceLockManager;
  private readonly readCapacity: () => Promise<FilesystemCapacity>;

  constructor(options: {
    rootDirectory: string;
    capacityRoot: string;
    maxActiveUploads?: number;
    /** @deprecated Ignored: the admission threshold is fixed at 1 GB. */
    minimumFreeBytes?: number;
    /** @deprecated Ignored: volume ratios do not affect upload admission. */
    minimumFreeRatioPpm?: number;
    /** @deprecated Ignored: slot count does not multiply the admission threshold. */
    worstCaseActiveBytes?: number;
    retryAfterMs?: number;
    staleAfterMs?: number;
    heartbeatIntervalMs?: number;
    readCapacity?: () => Promise<FilesystemCapacity>;
  }) {
    if (
      !path.isAbsolute(options.rootDirectory)
      || options.rootDirectory === path.parse(options.rootDirectory).root
      || !path.isAbsolute(options.capacityRoot)
      || options.capacityRoot === path.parse(options.capacityRoot).root
    ) {
      throw new StorageError(
        "DOCUMENT_STORAGE_GATE_INVALID",
        "Storage gate roots must be non-root absolute paths.",
      );
    }
    this.rootDirectory = path.resolve(options.rootDirectory);
    this.capacityRoot = path.resolve(options.capacityRoot);
    this.maxActiveUploads = checkedInteger(
      "maxActiveUploads",
      options.maxActiveUploads ?? configuredInteger(
        "AIBRAIN_DOCUMENT_MAX_ACTIVE_UPLOADS",
        DEFAULT_MAX_ACTIVE_UPLOADS,
        1,
        64,
      ),
      1,
      64,
    );
    this.retryAfterMs = checkedInteger(
      "retryAfterMs",
      options.retryAfterMs ?? configuredInteger(
        "AIBRAIN_DOCUMENT_STORAGE_RETRY_AFTER_MS",
        DEFAULT_RETRY_AFTER_MS,
        1,
        60_000,
      ),
      1,
      60_000,
    );
    this.locks = new ResourceLockManager({
      rootDirectory: this.rootDirectory,
      staleAfterMs: options.staleAfterMs ?? 30_000,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      defaultTimeoutMs: 0,
    });
    this.readCapacity = options.readCapacity ?? (async () => statfs(this.capacityRoot, { bigint: true }));
  }

  private async acquire(signal?: AbortSignal): Promise<ResourceLockLease> {
    for (let slot = 0; slot < this.maxActiveUploads; slot += 1) {
      try {
        return await this.locks.acquire(`document-storage-slot:${slot}`, { timeoutMs: 0, signal });
      } catch (error) {
        if (!(error instanceof ResourceLockTimeoutError)) throw error;
      }
    }
    throw new DocumentStorageBackpressureError(this.retryAfterMs, 0n, 0n);
  }

  private async assertCapacity() {
    let capacity: FilesystemCapacity;
    try {
      capacity = await this.readCapacity();
    } catch (error) {
      throw new StorageError(
        "DOCUMENT_STORAGE_CAPACITY_UNAVAILABLE",
        "Document storage capacity could not be measured safely.",
        { cause: error },
      );
    }
    if (
      !capacity || typeof capacity.bavail !== "bigint" || typeof capacity.bsize !== "bigint"
      || typeof capacity.blocks !== "bigint" || capacity.bavail < 0n
      || capacity.bsize <= 0n || capacity.blocks <= 0n || capacity.bavail > capacity.blocks
    ) {
      throw new StorageError(
        "DOCUMENT_STORAGE_CAPACITY_UNAVAILABLE",
        "Document storage capacity returned invalid filesystem values.",
      );
    }
    const availableBytes = capacity.bavail * capacity.bsize;
    const requiredBytes = BigInt(DOCUMENT_UPLOAD_MINIMUM_FREE_BYTES);
    if (availableBytes < requiredBytes) {
      throw new DocumentStorageInsufficientSpaceError(availableBytes, requiredBytes);
    }
  }

  async run<T>(operation: () => T | Promise<T>, options: { signal?: AbortSignal } = {}) {
    const lease = await this.acquire(options.signal);
    try {
      await this.assertCapacity();
      return await operation();
    } finally {
      await lease.release();
    }
  }
}
