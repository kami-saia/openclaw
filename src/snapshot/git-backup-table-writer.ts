import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * `chunks` is set only when a table was split; absent means one `${table}.jsonl`.
 * `sha256`/`rows` always cover the concatenated chunk stream, so a split table
 * verifies exactly like a single-file one.
 */
export type GitBackupTableEntry = { rows: number; sha256: string; chunks?: number };

// Git stores blobs above core.bigFileThreshold (512 MiB) whole, never as deltas,
// so one multi-GB transcript table cost a full compressed copy per daily commit.
// Content-defined chunks keep every blob deltifiable and keep unchanged ranges
// byte-identical: boundaries depend on the row key, not on byte offsets, so an
// insert only rewrites the chunk it lands in. Rows sort by primary key, so
// appends land mid-table in every active session; small chunks keep each
// backup's new loose objects near the real change (measured 1544 -> 484 MiB).
export type GitBackupChunking = { minBytes: number; maxBytes: number; boundaryModulus: number };
export const DEFAULT_GIT_BACKUP_CHUNKING: GitBackupChunking = {
  minBytes: 1024 * 1024,
  maxBytes: 8 * 1024 * 1024,
  boundaryModulus: 256,
};
export const MAX_GIT_BACKUP_CHUNKS = 9999;

// Bound table I/O by a batch plus the largest row, never by the complete table.
export const TABLE_BATCH_BYTES = 1024 * 1024;

export function gitBackupTableFiles(table: string, entry: GitBackupTableEntry): string[] {
  if (entry.chunks === undefined) {
    return [`${table}.jsonl`];
  }
  return Array.from({ length: entry.chunks }, (_, index) => gitBackupChunkFile(table, index));
}

export function isValidGitBackupChunkCount(chunks: unknown): boolean {
  return (
    chunks === undefined ||
    (typeof chunks === "number" &&
      Number.isSafeInteger(chunks) &&
      chunks >= 1 &&
      chunks <= MAX_GIT_BACKUP_CHUNKS)
  );
}

function gitBackupChunkFile(table: string, index: number): string {
  return `${table}.${String(index).padStart(4, "0")}.jsonl`;
}

/** Batched JSONL writer that rotates to a new chunk on content-defined row boundaries. */
export class GitBackupTableWriter {
  private pending: string[] = [];
  private pendingBytes = 0;
  private chunkIndex = 0;
  private chunkBytes = 0;
  private chunked = false;

  private constructor(
    private readonly directory: string,
    private readonly table: string,
    private readonly chunking: GitBackupChunking,
    private handle: FileHandle | undefined,
  ) {}

  static async open(
    directory: string,
    table: string,
    chunking: GitBackupChunking,
  ): Promise<GitBackupTableWriter> {
    const handle = await fs.open(path.join(directory, `${table}.jsonl`), "wx", 0o600);
    return new GitBackupTableWriter(directory, table, chunking, handle);
  }

  /** `key` identifies the row; boundaries hash it so edits inside a row never move them. */
  async write(line: string, key: string): Promise<void> {
    const bytes = Buffer.byteLength(line);
    this.pending.push(line);
    this.pendingBytes += bytes;
    this.chunkBytes += bytes;
    if (this.pendingBytes >= TABLE_BATCH_BYTES) {
      await this.flush();
    }
    if (this.isBoundary(key)) {
      await this.rotate();
    }
  }

  /** Close the output and return the chunk count, or undefined for a single file. */
  async finish(): Promise<number | undefined> {
    await this.flush();
    await this.close();
    if (!this.chunked) {
      return undefined;
    }
    // A boundary on the final row leaves an empty trailing chunk; drop it so
    // identical content always yields an identical file set.
    if (this.chunkBytes === 0) {
      await fs.rm(path.join(this.directory, gitBackupChunkFile(this.table, this.chunkIndex)));
      return this.chunkIndex;
    }
    return this.chunkIndex + 1;
  }

  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    await handle?.close();
  }

  private async flush(): Promise<void> {
    if (this.handle && this.pending.length > 0) {
      await this.handle.writeFile(this.pending.join(""));
      this.pending = [];
      this.pendingBytes = 0;
    }
  }

  private isBoundary(key: string): boolean {
    const { minBytes, maxBytes, boundaryModulus } = this.chunking;
    if (this.chunkBytes >= maxBytes) {
      return true;
    }
    if (this.chunkBytes < minBytes) {
      return false;
    }
    return createHash("sha256").update(key).digest().readUInt32BE(0) % boundaryModulus === 0;
  }

  private async rotate(): Promise<void> {
    await this.flush();
    await this.close();
    if (!this.chunked) {
      await fs.rename(
        path.join(this.directory, `${this.table}.jsonl`),
        path.join(this.directory, gitBackupChunkFile(this.table, 0)),
      );
      this.chunked = true;
    }
    this.chunkIndex += 1;
    if (this.chunkIndex >= MAX_GIT_BACKUP_CHUNKS) {
      throw new Error(`Git backup table ${this.table} exceeds ${MAX_GIT_BACKUP_CHUNKS} chunks.`);
    }
    this.handle = await fs.open(
      path.join(this.directory, gitBackupChunkFile(this.table, this.chunkIndex)),
      "wx",
      0o600,
    );
    this.chunkBytes = 0;
  }
}
