import "dotenv/config";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import mysql, { type Pool } from "mysql2/promise";

/**
 * A real MySQL database for the poller/loop tests.
 *
 * The resurrection rule and the redemption upsert ARE SQL — a fake that records
 * query strings would assert that we wrote the SQL we wrote, not that it does
 * what we claim. So these tests need a server. They build the schema from
 * db/schema.sql (the shared source of truth) so the test DB cannot drift from
 * production, and they refuse to run against anything not named *_test.
 *
 * Tradeoff: `npm test` needs the local MySQL/MariaDB on DATABASE_HOST.
 */
const TEST_DB = "kingshotcat_test";

const SCHEMA_PATH = fileURLToPath(new URL("../../../db/schema.sql", import.meta.url));

function connectionConfig() {
  return {
    host: process.env.DATABASE_HOST ?? "127.0.0.1",
    port: Number(process.env.DATABASE_PORT ?? 3306),
    user: process.env.DATABASE_USER ?? "root",
    password: process.env.DATABASE_PASSWORD ?? "",
  };
}

/** Drop and rebuild the test schema, then hand back a pool pointed at it. */
export async function createTestDb(): Promise<Pool> {
  if (!TEST_DB.endsWith("_test")) throw new Error("refusing to build a schema outside a *_test database");

  const raw = await readFile(SCHEMA_PATH, "utf8");
  // The shared file targets the real database by name; point it at the test one.
  const schema = raw
    .replace(/CREATE DATABASE[\s\S]*?;/i, "")
    .replace(/USE\s+kingshotcat\s*;/i, "");

  const admin = await mysql.createConnection({ ...connectionConfig(), multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${TEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await admin.changeUser({ database: TEST_DB });
  await admin.query(schema);
  await admin.end();

  return mysql.createPool({
    ...connectionConfig(),
    database: TEST_DB,
    waitForConnections: true,
    connectionLimit: 3,
    dateStrings: true,
  });
}

export async function truncateAll(db: Pool): Promise<void> {
  await db.query("SET FOREIGN_KEY_CHECKS = 0");
  for (const t of ["redemptions", "gift_codes", "players"]) await db.query(`TRUNCATE TABLE \`${t}\``);
  await db.query("SET FOREIGN_KEY_CHECKS = 1");
}

export async function insertPlayer(db: Pool, fid: number, kid = 111): Promise<number> {
  const [r] = await db.query<mysql.ResultSetHeader>("INSERT INTO players (fid, kid) VALUES (?, ?)", [fid, kid]);
  return r.insertId;
}

export async function insertCode(
  db: Pool,
  code: string,
  state: "active" | "dead" = "active",
  deadReason: string | null = null,
): Promise<number> {
  const [r] = await db.query<mysql.ResultSetHeader>(
    "INSERT INTO gift_codes (code, state, dead_reason, dead_at) VALUES (?, ?, ?, IF(? = 'dead', UTC_TIMESTAMP(), NULL))",
    [code, state, deadReason, state],
  );
  return r.insertId;
}
