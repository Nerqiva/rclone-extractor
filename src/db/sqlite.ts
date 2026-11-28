import { Database } from "bun:sqlite";
import { DB_PATH, ensureDataDir } from "../config";
import {
  SQLITE_SCHEMA,
  splitSchemaStatements,
  isTolerantSchemaStatement,
  CRITICAL_TABLES,
  schemaStmtPreview,
} from "./schema";
import type { Store } from "./index";

function openConnection(): Database {
  const db = new Database(DB_PATH, { create: true });
  // WAL mode lives in the database file; every connection inherits it.
  db.exec("PRAGMA busy_timeout=5000;");
  return db;
}

export class SqliteStore implements Store {
  private db: Database | null = null;
  private txConnections = new Set<Database>();
  // Writes wait in a promise chain instead of blocking the event loop on a
  // SQLite busy timeout. A transaction holds the chain until it commits.
  private writeChain: Promise<void> = Promise.resolve();

  backend(): "sqlite" | "postgres" {
    return "sqlite";
  }

  async init(): Promise<void> {
    if (!ensureDataDir()) {
      throw new Error(
        `SQLite backend requires a writable data directory, but could not create ${DB_PATH}. ` +
          `Set DATA_DIR to a writable path, or configure DATABASE_URL to use Postgres.`,
      );
    }
    this.db = openConnection();
    this.db.exec("PRAGMA journal_mode=WAL;");
    for (const stmt of splitSchemaStatements(SQLITE_SCHEMA)) {
      try {
        this.db.exec(`${stmt};`);
      } catch (e) {
        if (isTolerantSchemaStatement(stmt)) {
          console.warn(
            `schema: skipping index statement "${schemaStmtPreview(stmt)}": ${String(e)}`,
          );
          continue;
        }
        throw e;
      }
    }
    for (const table of CRITICAL_TABLES) {
      try {
        this.db.query(`SELECT 1 FROM ${table} LIMIT 1`).get();
      } catch (e) {
        throw new Error(
          `critical table "${table}" is missing or unreadable: ${String(e)}`,
        );
      }
    }
  }

  private get handle(): Database {
    if (!this.db) throw new Error("SqliteStore.init() was not called");
    return this.db;
  }

  private async exclusive<T>(fn: () => T): Promise<T> {
    const previous = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return fn();
    } finally {
      release();
    }
  }

  async run(sql: string, params: unknown[] = []): Promise<void> {
    await this.exclusive(() => {
      this.handle.query(sql).run(...(params as never[]));
    });
  }

  async insertReturningId(sql: string, params: unknown[] = []): Promise<number> {
    return this.exclusive(() => {
      const res = this.handle.query(sql).run(...(params as never[]));
      return Number(res.lastInsertRowid);
    });
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return this.handle.query(sql).all(...(params as never[])) as T[];
  }

  async get1<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T | null> {
    return (this.handle.query(sql).get(...(params as never[])) as T) ?? null;
  }

  async transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T> {
    // Each transaction gets its own connection so parallel callers cannot
    // interleave BEGIN/COMMIT on one shared handle.
    const db = openConnection();
    this.txConnections.add(db);
    const tx: Store = {
      backend: () => "sqlite",
      init: async () => {},
      run: async (sql: string, params: unknown[] = []) => {
        db.query(sql).run(...(params as never[]));
      },
      insertReturningId: async (sql: string, params: unknown[] = []) => {
        const res = db.query(sql).run(...(params as never[]));
        return Number(res.lastInsertRowid);
      },
      query: async <T = Record<string, unknown>>(
        sql: string,
        params: unknown[] = [],
      ) => db.query(sql).all(...(params as never[])) as T[],
      get1: async <T = Record<string, unknown>>(
        sql: string,
        params: unknown[] = [],
      ) => (db.query(sql).get(...(params as never[])) as T) ?? null,
      transaction: async (inner) => inner(tx),
      close: async () => {
        this.txConnections.delete(db);
        try {
          db.close();
        } catch {
        }
      },
    };
    // Hold the write chain across the whole transaction: ordinary writes
    // queue behind it and commit on the main connection after we finish.
    const previous = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      db.exec("BEGIN");
      const result = await fn(tx);
      db.exec("COMMIT");
      return result;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw e;
    } finally {
      release();
      this.txConnections.delete(db);
      try {
        db.close();
      } catch {
      }
    }
  }

  async close(): Promise<void> {
    for (const db of this.txConnections) {
      try {
        db.close();
      } catch {
      }
    }
    this.txConnections.clear();
    this.db?.close();
  }
}
