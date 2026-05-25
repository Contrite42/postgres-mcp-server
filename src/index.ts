#!/usr/bin/env node
/**
 * Postgres MCP Server
 *
 * Inspect Postgres schemas + run queries from Claude Desktop, Cursor, or any
 * MCP-compatible client.
 *
 * SAFETY:
 *   - Read-only mode by default. Only SELECT-class queries allowed.
 *   - To enable writes, set PG_ALLOW_WRITES=true in env (separate tool).
 *   - All queries run inside a transaction that ROLLBACKs unless the tool
 *     explicitly commits. Belt and suspenders.
 *
 * Requires: DATABASE_URL (standard postgres:// URL).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import pg from "pg";

const URL = process.env.DATABASE_URL;
const ALLOW_WRITES = process.env.PG_ALLOW_WRITES === "true";
const STATEMENT_TIMEOUT_MS = Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 30000);

if (!URL) {
  console.error("DATABASE_URL env var is required (postgres://user:pass@host:port/db)");
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: URL,
  statement_timeout: STATEMENT_TIMEOUT_MS,
  query_timeout: STATEMENT_TIMEOUT_MS,
  max: 5,
});

function isWrite(sql: string): boolean {
  const trimmed = sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
  return /^\s*(insert|update|delete|alter|drop|create|truncate|grant|revoke|copy)\b/i.test(trimmed);
}

const ok = (p: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(p, null, 2) }] });

const server = new McpServer({ name: "postgres-mcp-server", version: "0.1.0" });

server.registerTool(
  "list_schemas",
  {
    title: "List schemas",
    description: "All non-system schemas in the database with their owner.",
    inputSchema: {},
  },
  async () => {
    const r = await pool.query(
      `SELECT nspname AS schema, pg_catalog.pg_get_userbyid(nspowner) AS owner
       FROM pg_namespace
       WHERE nspname NOT LIKE 'pg_%' AND nspname != 'information_schema'
       ORDER BY 1`
    );
    return ok(r.rows);
  }
);

server.registerTool(
  "list_tables",
  {
    title: "List tables in a schema",
    description: "Tables, their estimated row count, and total size on disk for one schema.",
    inputSchema: { schema: z.string().default("public") },
  },
  async ({ schema }) => {
    const r = await pool.query(
      `SELECT
         c.relname AS table,
         c.reltuples::bigint AS estimated_rows,
         pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relkind = 'r'
       ORDER BY pg_total_relation_size(c.oid) DESC`,
      [schema]
    );
    return ok(r.rows);
  }
);

server.registerTool(
  "describe_table",
  {
    title: "Describe a table",
    description: "Columns, types, defaults, nullability, indexes, foreign keys for one table.",
    inputSchema: {
      schema: z.string().default("public"),
      table: z.string(),
    },
  },
  async ({ schema, table }) => {
    const cols = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema, table]
    );
    const idx = await pool.query(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = $1 AND tablename = $2`,
      [schema, table]
    );
    const fk = await pool.query(
      `SELECT
         tc.constraint_name,
         kcu.column_name,
         ccu.table_schema || '.' || ccu.table_name AS references_table,
         ccu.column_name AS references_column
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu USING (constraint_name, table_schema)
       JOIN information_schema.constraint_column_usage ccu USING (constraint_name, table_schema)
       WHERE tc.table_schema = $1 AND tc.table_name = $2 AND tc.constraint_type = 'FOREIGN KEY'`,
      [schema, table]
    );
    return ok({ columns: cols.rows, indexes: idx.rows, foreign_keys: fk.rows });
  }
);

server.registerTool(
  "query",
  {
    title: "Run a read-only query",
    description:
      "Execute a SELECT-class query (SELECT, WITH, EXPLAIN, SHOW). Blocked: INSERT/UPDATE/DELETE/DDL. Runs inside a transaction that always ROLLBACKs. Set `limit` to cap row count (default 100).",
    inputSchema: {
      sql: z.string(),
      limit: z.number().int().min(1).max(10000).optional(),
    },
  },
  async ({ sql, limit }) => {
    if (isWrite(sql)) {
      throw new Error("query tool is read-only. Use unsafe_write tool for mutations (requires PG_ALLOW_WRITES=true)");
    }
    const max = limit ?? 100;
    const finalSql = /\blimit\s+\d+/i.test(sql) ? sql : `${sql.trim().replace(/;$/, "")} LIMIT ${max}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query(finalSql);
      await client.query("ROLLBACK");
      return ok({
        rowCount: r.rowCount,
        rows: r.rows,
        fields: r.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      });
    } finally {
      client.release();
    }
  }
);

server.registerTool(
  "explain",
  {
    title: "EXPLAIN ANALYZE a query",
    description:
      "Run EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) on a query and return the plan. Read-only — does not commit anything.",
    inputSchema: { sql: z.string() },
  },
  async ({ sql }) => {
    if (isWrite(sql)) throw new Error("explain only supports SELECT-class queries");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`);
      await client.query("ROLLBACK");
      return ok({ plan: r.rows.map((row) => row["QUERY PLAN"]).join("\n") });
    } finally {
      client.release();
    }
  }
);

server.registerTool(
  "slow_queries",
  {
    title: "Top slow queries (requires pg_stat_statements)",
    description:
      "Show top N queries by total time. Requires the pg_stat_statements extension. Returns mean exec time, total time, calls, and a normalized query.",
    inputSchema: { limit: z.number().int().min(1).max(50).default(10) },
  },
  async ({ limit }) => {
    const r = await pool.query(
      `SELECT
         calls,
         round(mean_exec_time::numeric, 2) AS mean_ms,
         round(total_exec_time::numeric, 2) AS total_ms,
         round(stddev_exec_time::numeric, 2) AS stddev_ms,
         left(query, 300) AS query
       FROM pg_stat_statements
       ORDER BY mean_exec_time DESC
       LIMIT $1`,
      [limit]
    );
    return ok(r.rows);
  }
);

server.registerTool(
  "table_bloat",
  {
    title: "Estimated table bloat",
    description: "Estimate of wasted disk space per table (heuristic; not exact). Useful before deciding to VACUUM FULL.",
    inputSchema: { schema: z.string().default("public") },
  },
  async ({ schema }) => {
    const r = await pool.query(
      `SELECT
         schemaname,
         tablename,
         pg_size_pretty(pg_total_relation_size(schemaname || '.' || tablename)) AS total_size,
         n_dead_tup AS dead_tuples,
         n_live_tup AS live_tuples,
         CASE WHEN n_live_tup > 0 THEN round(100.0 * n_dead_tup / n_live_tup, 1) ELSE 0 END AS dead_pct
       FROM pg_stat_user_tables
       WHERE schemaname = $1
       ORDER BY n_dead_tup DESC NULLS LAST
       LIMIT 20`,
      [schema]
    );
    return ok(r.rows);
  }
);

server.registerTool(
  "unsafe_write",
  {
    title: "Run a write query (requires PG_ALLOW_WRITES=true)",
    description:
      "Execute INSERT/UPDATE/DELETE/DDL. Returns rowCount. Use only when you trust the caller — this commits.",
    inputSchema: { sql: z.string() },
  },
  async ({ sql }) => {
    if (!ALLOW_WRITES) {
      throw new Error("Writes disabled. Set PG_ALLOW_WRITES=true to enable.");
    }
    const r = await pool.query(sql);
    return ok({ rowCount: r.rowCount, command: r.command });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`postgres-mcp-server running on stdio (writes: ${ALLOW_WRITES ? "ENABLED" : "disabled"})`);
