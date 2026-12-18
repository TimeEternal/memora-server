import fs from "node:fs";
import path from "node:path";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import { env } from "../config/env.js";

const { Client } = pg;

async function main() {
  const endpoint = process.env.DSQL_CLUSTER_ENDPOINT || env.dsqlClusterEndpoint;
  const region = process.env.AWS_REGION || env.awsRegion;
  if (!endpoint) {
    throw new Error("DSQL_CLUSTER_ENDPOINT is required");
  }

  const signer = new DsqlSigner({ hostname: endpoint, region });
  const token = await signer.getDbConnectAdminAuthToken();

  const client = new Client({
    host: endpoint,
    port: 5432,
    user: "admin",
    database: "postgres",
    password: token,
    ssl: { rejectUnauthorized: true },
  });

  await client.connect();
  console.log(`Connected to Aurora DSQL: ${endpoint}`);

  const sqlPath = path.resolve(process.cwd(), "sql", "001_init.sql");
  const rawSql = fs.readFileSync(sqlPath, "utf8");
  const statements = rawSql
    .split(";")
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim()
    )
    .filter(Boolean);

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
  await client.end();
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
