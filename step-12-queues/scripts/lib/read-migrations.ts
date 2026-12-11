import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MigrationFile } from "./migrations.ts";

/** The project's Neon migrations folder. */
export const MIGRATIONS_DIR = "db/migrations";

/** Every .sql file in the folder (none if it doesn't exist yet). Node only. */
export async function readMigrationFiles(dir: string = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw error;
  }
  return Promise.all(
    names.filter((name) => name.endsWith(".sql")).map(async (fileName) => ({ fileName, sql: await readFile(join(dir, fileName), "utf8") })),
  );
}
