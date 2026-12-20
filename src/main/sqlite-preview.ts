import { open, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { previewKindForPath, SQLITE_PREVIEW_BYTES, type SqlitePreview } from "@shared/preview-kind";
import { runInWorker } from "./browser/perf/worker";

let reading = 0;

// The IPC handler checks the file grant. Only bytes cross into SQLite, which
// otherwise may touch journal files next to even a read-only database.
export async function readSqlitePreview(path: string, table?: string): Promise<SqlitePreview> {
  if (!isAbsolute(path) || previewKindForPath(path) !== "sqlite") {
    throw new Error("Open a local SQLite database to preview tables.");
  }
  if (table !== undefined && (typeof table !== "string" || table.length > 512)) throw new Error("Invalid table.");
  if (reading >= 3) throw new Error("Other databases are loading. Try again shortly.");
  reading++;
  try {
    if (!(await stat(path)).isFile()) throw new Error("Select a regular database file.");
    const file = await open(path, "r");
    let bytes: Uint8Array;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > SQLITE_PREVIEW_BYTES) throw new Error("SQLite previews are limited to 32 MB.");
      bytes = new Uint8Array(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error("The database changed. Reopen it to try again.");
        offset += bytesRead;
      }
      const after = await file.stat();
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error("The database changed. Reopen it to try again.");
    } finally {
      await file.close();
    }
    return await runInWorker(readTable, { bytes, table }, { timeoutMs: 5000, maxOldGenerationSizeMb: 96 });
  } finally {
    reading--;
  }
}

// Self-contained for runInWorker. Electron's Node supports deserialize, but
// the project's Node 20 types predate node:sqlite.
function readTable({ bytes, table }: { bytes: Uint8Array; table?: string }): SqlitePreview {
  interface Database {
    deserialize(buffer: Uint8Array): void;
    enableDefensive(on: boolean): void;
    exec(sql: string): void;
    prepare(sql: string): {
      setReadBigInts(on: boolean): void;
      iterate(): Iterable<Record<string, string | bigint | number | Uint8Array | null>>;
    };
    close(): void;
  }
  if (bytes.length < 100 || String.fromCharCode(...bytes.slice(0, 16)) !== "SQLite format 3\0") {
    throw new Error("This file is not a readable SQLite 3 database.");
  }
  // An in-memory image has no write-ahead log. Show the checkpoint only
  // and tell the reader it may be behind the live database.
  const checkpoint = bytes[18] === 2 && bytes[19] === 2;
  if (checkpoint) bytes[18] = bytes[19] = 1;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => Database };
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(bytes);
    db.enableDefensive(true);
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON");
    const tables: string[] = [];
    let limited = false;
    for (const row of db.prepare("PRAGMA main.table_list").iterate()) {
      if (row.type !== "table" || typeof row.name !== "string" || /^sqlite_/i.test(row.name)) continue;
      if (tables.length >= 200 || row.name.length > 512) { limited = true; continue; }
      tables.push(row.name);
    }
    if (!tables.length) throw new Error("No ordinary tables to preview.");
    tables.sort();
    const active = table === undefined ? 0 : tables.indexOf(table);
    if (active < 0) throw new Error("Table no longer available.");
    // Only ordinary stored columns, never views or generated expressions.
    // Identifiers come exclusively from the schema and are always quoted.
    const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
    const name = quote(tables[active]);
    const columns: string[] = [];
    for (const field of db.prepare(`PRAGMA main.table_xinfo(${name})`).iterate()) {
      if (field.hidden || typeof field.name !== "string" || field.name.length > 512 || columns.length >= 100) {
        limited = true;
        continue;
      }
      columns.push(field.name);
    }
    if (!columns.length) throw new Error("No stored columns to preview.");
    const rows: SqlitePreview["rows"] = [columns];
    const query = db.prepare(`SELECT ${columns.map(quote).join(",")} FROM main.${name} NOT INDEXED LIMIT 10001`);
    query.setReadBigInts(true);
    let remaining = 2_000_000;
    for (const record of query.iterate()) {
      if (rows.length > 10_000 || rows.length * columns.length > 250_000) { limited = true; break; }
      const row = columns.map(column => {
        const value = record[column];
        if (value === null) return null;
        if (value instanceof Uint8Array) return `[BLOB · ${value.length} bytes]`;
        const text = String(value);
        remaining -= text.length;
        return text;
      });
      if (remaining < 0) { limited = true; break; }
      rows.push(row);
    }
    return { tables, active, rows, limited, checkpoint };
  } finally {
    db.close();
  }
}
