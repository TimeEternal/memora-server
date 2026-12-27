import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { createDsqlClient } from "../services/aws-clients.js";

function resolveMigrationSqlPath(): string {
  const relativeToModule = fileURLToPath(new URL("../../sql/001_init.sql", import.meta.url));
  if (fs.existsSync(relativeToModule)) {
    return relativeToModule;
  }
  return path.resolve(process.cwd(), "sql", "001_init.sql");
}

function splitSqlStatements(rawSql: string): string[] {
  return rawSql
    .split(";")
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim()
    )
    .filter(Boolean);
}

async function main() {
  const endpoint = process.env.DSQL_CLUSTER_ENDPOINT?.trim() || env.dsqlClusterEndpoint;
  const region = process.env.AWS_REGION?.trim() || env.awsRegion;
  if (!endpoint) {
    throw new Error("DSQL_CLUSTER_ENDPOINT is required");
  }

  const client = await createDsqlClient(endpoint, region, undefined, {
    connectionTimeoutMillis: 10_000,
    queryTimeoutMillis: 30_000,
  });

  await client.connect();
  try {
    console.log(`Connected to Aurora DSQL: ${endpoint}`);

    const sqlPath = resolveMigrationSqlPath();
    const rawSql = fs.readFileSync(sqlPath, "utf8");
    const statements = splitSqlStatements(rawSql);

    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i];
      const header = stmt.split("\n")[0].slice(0, 72);
      await client.query(stmt);
      console.log(`[${i + 1}/${statements.length}] OK: ${header}`);
    }

    const tables = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );
    console.log(
      "Verified tables:",
      tables.rows.map((r: { table_name: string }) => r.table_name).join(", ")
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
