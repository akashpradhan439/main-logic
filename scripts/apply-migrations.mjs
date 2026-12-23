import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, "..", "supabase", "migrations");
const baselineMode = process.argv.includes("--baseline");
const throughIndex = process.argv.indexOf("--through");
const baselineThrough = throughIndex >= 0 ? process.argv[throughIndex + 1] : null;

const pool = new pg.Pool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: parseInt(process.env.DB_PORT || "5432", 10),
  database: process.env.DB_NAME || "main_logic_db",
  user: process.env.DB_USER || "root_user",
  password: process.env.DB_PASSWORD || "",
});

async function main() {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename   text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const { rows } = await client.query("SELECT filename FROM public.schema_migrations");
    const applied = new Set(rows.map((r) => r.filename));

    if (baselineMode) {
      let marked = 0;
      for (const file of files) {
        if (baselineThrough && file > baselineThrough) continue;
        if (applied.has(file)) continue;
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING",
          [file]
        );
        console.log(`[baseline] Marked applied: ${file}`);
        marked++;
      }
      console.log(`Baseline complete: ${marked} migration(s) recorded.`);
      return;
    }

    let executed = 0;
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[skip] Already applied: ${file}`);
        continue;
      }
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`[apply] Running: ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
        executed++;
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Failed migration ${file}: ${err.message}`);
      }
    }
    console.log(`Migrations complete: ${executed} applied, ${files.length - executed} skipped.`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
