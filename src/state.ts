import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Collection = "settings" | "agents" | "sessions" | "operations" | "turns" | "tools" | "events" | "command" | "live-evidence";

export class State {
  private db: DatabaseSync;

  constructor(directory = process.env.CHH_STATE_DIR ?? ".chh") {
    const root = resolve(directory);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) {
      throw new Error("State must be in a real local directory");
    }
    const file = join(root, "platform.sqlite");
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) throw new Error("State database must be a regular file");
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.write(() => {
        const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0) {
          this.db.exec(`
            CREATE TABLE records (
              collection TEXT NOT NULL,
              id TEXT NOT NULL,
              owner TEXT NOT NULL,
              data TEXT NOT NULL CHECK (json_valid(data)),
              PRIMARY KEY (collection, id)
            ) STRICT;
            CREATE INDEX records_by_owner ON records (collection, owner);
            PRAGMA user_version = 1;
          `);
        } else if (version !== 1) throw new Error("Unsupported state schema version");
        if (!this.get("settings", "instance")) this.put("settings", "instance", randomUUID());
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get instance(): string {
    return this.get<string>("settings", "instance")!;
  }

  get<T>(collection: Collection, id: string): T | undefined {
    const row = this.db.prepare("SELECT data FROM records WHERE collection = ? AND id = ?").get(collection, id);
    return row ? JSON.parse(String(row.data)) as T : undefined;
  }

  list<T>(collection: Collection, owner?: string): T[] {
    const rows = owner === undefined
      ? this.db.prepare("SELECT data FROM records WHERE collection = ? ORDER BY rowid").all(collection)
      : this.db.prepare("SELECT data FROM records WHERE collection = ? AND owner = ? ORDER BY rowid").all(collection, owner);
    return rows.map((row) => JSON.parse(String(row.data)) as T);
  }

  put<T>(collection: Collection, id: string, data: T, owner = ""): void {
    this.db.prepare(`
      INSERT INTO records (collection, id, owner, data) VALUES (?, ?, ?, ?)
      ON CONFLICT (collection, id) DO UPDATE SET owner = excluded.owner, data = excluded.data
    `).run(collection, id, owner, JSON.stringify(data));
  }

  write<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
