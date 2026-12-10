import { createHash } from "node:crypto";
import fsSync from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { finished } from "node:stream/promises";
import { quoteSqliteIdentifier as quoteIdentifier } from "../infra/sqlite-schema-sql.js";
import { decodeUtf8Chunks } from "../infra/utf8-input.js";
import {
  GitBackupTableWriter,
  TABLE_BATCH_BYTES,
  type GitBackupChunking,
  type GitBackupTableEntry,
} from "./git-backup-table-writer.js";
import { encodeSqliteValue, escapedSqliteText } from "./sqlite-cell-codec.js";

type TableColumn = { name: string; pk: number };
type GitBackupTableDigest = { rows: number; sha256: string };
type GitBackupTableOutput = { directory: string; chunking: GitBackupChunking };

function readTableColumns(database: DatabaseSync, table: string): TableColumn[] {
  return database
    .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
    .all()
    .map((row) => {
      // SAFETY: PRAGMA table_info rows are plain objects; name/pk are type-checked below.
      const value = row as { name?: unknown; pk?: unknown };
      if (typeof value.name !== "string" || typeof value.pk !== "number") {
        throw new Error(`Unable to read columns for Git backup table ${table}.`);
      }
      return { name: value.name, pk: value.pk };
    });
}

export async function serializeGitBackupTable(
  database: DatabaseSync,
  table: string,
  output?: GitBackupTableOutput,
  rowFilter?: (row: Record<string, unknown>) => boolean,
): Promise<GitBackupTableEntry> {
  const columns = readTableColumns(database, table);
  if (columns.length === 0) {
    throw new Error(`Git backup table has no readable columns: ${table}`);
  }
  const primaryKey = columns
    .filter((column) => column.pk > 0)
    .toSorted((left, right) => left.pk - right.pk)
    .map((column) => `source.${quoteIdentifier(column.name)}`);
  const orderBy = primaryKey.length > 0 ? primaryKey.join(", ") : "source.rowid";
  // Escape TEXT before node:sqlite can truncate embedded NULs. Keep filtering
  // on decoded values and sorting on source columns, not escaped result aliases.
  const projection = columns.map(({ name }) => {
    const column = quoteIdentifier(name);
    return `${escapedSqliteText(column)} AS ${column}`;
  });
  const statement = database.prepare(
    `SELECT ${projection.join(", ")}
       FROM ${quoteIdentifier(table)} AS source ORDER BY ${orderBy}`,
  );
  statement.setReadBigInts(true);
  const keyColumns = columns
    .filter((column) => column.pk > 0)
    .toSorted((left, right) => left.pk - right.pk)
    .map((column) => column.name);
  const writer = output
    ? await GitBackupTableWriter.open(output.directory, table, output.chunking)
    : undefined;
  const hash = createHash("sha256");
  let rows = 0;
  try {
    for (const rawRow of statement.iterate()) {
      const source: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(rawRow)) {
        source[name] = typeof value === "string" ? JSON.parse(value) : value;
      }
      if (rowFilter && !rowFilter(source)) {
        continue;
      }
      const encoded: Record<string, unknown> = {};
      for (const column of columns) {
        encoded[column.name] = encodeSqliteValue(source[column.name]);
      }
      const line = `${JSON.stringify(encoded)}\n`;
      hash.update(line);
      rows += 1;
      // Without a primary key the whole row is its identity.
      await writer?.write(
        line,
        keyColumns.length > 0 ? JSON.stringify(keyColumns.map((name) => encoded[name])) : line,
      );
    }
    const chunks = await writer?.finish();
    const sha256 = hash.digest("hex");
    return chunks === undefined ? { rows, sha256 } : { rows, sha256, chunks };
  } finally {
    await writer?.close();
  }
}

function decodeSqliteValue(value: unknown): null | string | number | bigint | Buffer {
  if (value === null || typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Git backup row contains an invalid encoded value.");
  }
  // SAFETY: the guard above rejected non-object and array values; keys are type-checked below.
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 1 && typeof record.$int === "string") {
    return BigInt(record.$int);
  }
  if (
    Object.keys(record).length === 1 &&
    typeof record.$hex === "string" &&
    /^(?:[a-f0-9]{2})*$/u.test(record.$hex)
  ) {
    return Buffer.from(record.$hex, "hex");
  }
  throw new Error("Git backup row contains an invalid encoded object.");
}

/** Load and hash one JSONL table without retaining the whole artifact. */
export async function loadGitBackupTable(
  database: DatabaseSync,
  table: string,
  inputPaths: readonly string[],
): Promise<GitBackupTableDigest> {
  const columns = readTableColumns(database, table);
  const statement = database.prepare(
    `INSERT INTO ${quoteIdentifier(table)} (${columns.map((column) => quoteIdentifier(column.name)).join(", ")})
     VALUES (${columns.map(() => "?").join(", ")})`,
  );
  const hash = createHash("sha256");
  const pending: Array<ReturnType<typeof decodeSqliteValue>[]> = [];
  let pendingBytes = 0;
  let rows = 0;
  const flush = () => {
    if (pending.length === 0) {
      return;
    }
    // This database is private staging. Only verified publication exposes it;
    // disk reads stay outside these bounded synchronous insert transactions.
    database.exec("BEGIN IMMEDIATE;");
    try {
      for (const values of pending) {
        statement.run(...values);
      }
      database.exec("COMMIT;");
    } catch (error) {
      database.exec("ROLLBACK;");
      throw error;
    }
    pending.length = 0;
    pendingBytes = 0;
  };
  const loadLine = (record: string) => {
    const line = record.endsWith("\r") ? record.slice(0, -1) : record;
    if (!line) {
      return;
    }
    // SAFETY: rows are written by our own encoder as JSON objects; each value is decoded and validated.
    const parsed = JSON.parse(line) as Record<string, unknown>;
    pending.push(columns.map((column) => decodeSqliteValue(parsed[column.name])));
    pendingBytes += Buffer.byteLength(line);
    rows += 1;
    if (pendingBytes >= TABLE_BATCH_BYTES) {
      flush();
    }
  };
  // Chunks always split on record boundaries, so each file parses on its own
  // while the hash covers the concatenated stream the dump digested.
  for (const inputPath of inputPaths) {
    const input = fsSync.createReadStream(inputPath);
    input.on("data", (chunk: Buffer) => hash.update(chunk));
    try {
      let remainder = "";
      // JSONL records end at LF. U+2028/U+2029 are valid JSON string contents.
      for await (const decoded of decodeUtf8Chunks(input, inputPath)) {
        remainder += decoded;
        let start = 0;
        for (
          let newline = remainder.indexOf("\n");
          newline !== -1;
          newline = remainder.indexOf("\n", start)
        ) {
          loadLine(remainder.slice(start, newline));
          start = newline + 1;
        }
        remainder = remainder.slice(start);
      }
      loadLine(remainder);
    } finally {
      input.destroy();
      await finished(input).catch(() => undefined);
    }
  }
  flush();
  return { rows, sha256: hash.digest("hex") };
}
