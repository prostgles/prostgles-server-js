import express from "express";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pgPromise from "pg-promise";
import type { ProstglesInitOptions, SchemaConfigAudit, TableDefinition } from "prostgles-server";
import {
  AUDIT_TABLE_COLUMNS,
  AUDIT_TABLE_COLUMN_DEFINITIONS,
  AUDIT_TABLE_COLUMN_NAMES,
  getLocalStorageClient,
  type AuditTableRow,
  type PublishObject,
} from "prostgles-server";
import { getConnectionDetails } from "prostgles-server/dist/DboBuilder/runSql/getAdminClient";
import { Prostgles, type DB } from "prostgles-server/dist/Prostgles";
import { PublishParser } from "prostgles-server/dist/PublishParser/PublishParser";
import { runJobControl } from "prostgles-server/dist/ExecutionContext";
import { executeSqlWithRollback } from "prostgles-server/dist/TableConfig/getFutureTableSchema";
import { getMergedTableConfig } from "prostgles-server/dist/TableConfig/getMergedTableConfig";
import {
  AUDIT_TRIGGER_PREFIX,
  TABLE_CONFIG_TRIGGER_PREFIX,
} from "prostgles-server/dist/TableConfig/managedTriggerNames";
import { checkGeneratedTypes } from "./checkGeneratedTypes";

// Keep the public schema and column inference checked alongside the integration tests.
const typedAudit: SchemaConfigAudit<{
  items: { columns: { id: {}; secret: {} } };
}> = {
  tableName: "events",
  tables: { items: { idColumns: ["id"], excludeColumns: ["secret"] } },
};
const invalidColumn: typeof typedAudit = {
  tableName: "events",
  tables: {
    items: {
      // @ts-expect-error Unknown column
      idColumns: ["missing"],
    },
  },
};
void invalidColumn;

export async function testAudit(parentDb: DB) {
  await test(
    "Managed audit setup, row history, protection, access and query readiness",
    { timeout: 60000 },
    async () => {
      await parentDb.none("DROP SCHEMA IF EXISTS audit_test_main CASCADE");
      await parentDb.none("CREATE SCHEMA audit_test_main");
      const pgp = pgPromise();
      const dbConnection = {
        ...getConnectionDetails(parentDb),
        options: "-c search_path=audit_test_main,public",
      };
      const db = pgp(dbConnection as unknown as Parameters<typeof pgp>[0]);
      const dir = await mkdtemp(join(tmpdir(), "prostgles-audit-"));
      const sqlFilePath = join(dir, "init.sql");
      const fileTable = "audit_test_files";
      const documentTable = "audit_test_documents";
      const maskedTable = "audit_test_masked";
      const wideTable = "audit_test_wide";
      const wideColumns = Array.from({ length: 51 }, (_, index) => `field_${index}`);
      await writeFile(
        sqlFilePath,
        `
      DROP SCHEMA IF EXISTS audit_test CASCADE;
      CREATE SCHEMA IF NOT EXISTS audit_test;
      CREATE TABLE IF NOT EXISTS audit_test_existing (id int PRIMARY KEY, value text);
      CREATE TABLE IF NOT EXISTS audit_test_child (id int PRIMARY KEY, parent int REFERENCES audit_test_existing ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS audit_test_nopk (key text, secret text);
      CREATE TABLE IF NOT EXISTS audit_test_partitioned (id int PRIMARY KEY) PARTITION BY RANGE (id);
      CREATE TABLE IF NOT EXISTS audit_test_partition PARTITION OF audit_test_partitioned FOR VALUES FROM (0) TO (100);
      CREATE TABLE IF NOT EXISTS ${maskedTable} (id int, secret text, PRIMARY KEY (id, secret));
      CREATE TABLE IF NOT EXISTS ${wideTable} (id int PRIMARY KEY, payload json, "other payload" json, ${wideColumns.map((name) => `${name} int`).join(", ")});
      CREATE OR REPLACE VIEW audit_test_view AS SELECT * FROM audit_test_existing;
    `,
      );
      const audit: SchemaConfigAudit = {
        tableName: `audit_events`,
        tables: {
          audit_test_source: {
            excludeColumns: ["secret"],
          },
          audit_test_existing: 1,
          audit_test_child: 1,
          audit_test_nopk: { idColumns: ["key"], excludeColumns: ["secret"] },
          [fileTable]: 1,
          [maskedTable]: 1,
          [wideTable]: { excludeColumns: ["payload", "other payload"] },
        },
      };
      const sourcePublish = {
        audit_test_source: {
          select: { fields: { a: 1 }, forcedFilter: { b: "one" } },
        },
        [maskedTable]: { select: { fields: { id: 1 } } },
        /* Overlapping field lists must produce a single projection per column. */
        [wideTable]: { select: { fields: wideColumns.concat(wideColumns) } },
      } as const;
      let pauseSchema = false;
      let releaseSchema: (() => void) | undefined;
      let schemaStarted: (() => void) | undefined;
      const prgl = new Prostgles({
        dbConnection: getConnectionDetails(db) as unknown as ProstglesInitOptions["dbConnection"],
        sqlFilePath,
        audit,
        publish: sourcePublish,
        transactions: true,
        joins: "inferred",
        schemaFilter: { audit_test_main: 1, audit_test: 1 },
        fileTable: {
          tableName: fileTable,
          expressApp: express(),
          storageClient: getLocalStorageClient({
            localFolderPath: join(process.cwd(), "debug", "audit-access-files"),
          }),
        },
        tableConfig: {
          audit_test_diff: {
            columns: {
              id: "serial PRIMARY KEY",
              old_row: "jsonb",
              new_row: "jsonb",
            },
          },
          audit_test_source: {
            columns: {
              a: "int NOT NULL",
              b: "text NOT NULL",
              value: "text",
              secret: "text",
            },
            constraints: ["PRIMARY KEY (a, b)"],
            triggers: {
              audit_test_custom: {
                type: "after",
                actions: ["insert"],
                forEach: "row",
                query: "BEGIN RETURN NULL; END;",
              },
            },
            onMount: async ({ dbo }) => {
              await dbo.audit_test_source!.insert({
                a: 100,
                b: "mount",
                value: "mounted",
              });
            },
          },
          [documentTable]: {
            columns: {
              id: "serial PRIMARY KEY",
              file_id: `uuid NOT NULL REFERENCES ${fileTable}(id)`,
            },
          },
        },
        onLog: async (event) => {
          if (
            pauseSchema &&
            event.type === "debug" &&
            event.command === "DboBuilder.getTablesForSchemaPostgresSQL"
          ) {
            pauseSchema = false;
            schemaStarted?.();
            await new Promise<void>((resolve) => {
              releaseSchema = resolve;
            });
          }
        },
        onReady: () => {},
      });
      let result: Awaited<ReturnType<typeof prgl.init>> | undefined;
      try {
        result = await prgl.init(() => {}, { type: "init" });
        // Audit lookups need indexes for the event ID and both versions of the source key.
        const auditIndexes = await db.any<{ indexdef: string }>(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1",
          [audit.tableName],
        );
        for (const column of ["id", "old_id", "new_id"]) {
          assert(
            auditIndexes.some(({ indexdef }) =>
              indexdef.endsWith(`(schema_name, table_name, ${column})`),
            ),
            `Missing audit index for ${column}`,
          );
        }
        assert(!auditIndexes.some(({ indexdef }) => indexdef.includes("execution_context")));
        checkGeneratedTypes(
          (await prgl.dboBuilder.getTsDefinitions()).tsSchema,
          `
          import type { DBHandlerServer } from "prostgles-server";
          declare const db: DBHandlerServer<DBGeneratedSchema>;
          declare const auditInput: DBSchemaForInsert["audit_events"];
          const check = async () => {
            await db.audit_events.insert(auditInput);
            const row = await db.audit_events.findOne({}, { select: "*" });
            const diff = await db.audit_events.findOne({}, {
              select: { changes: { $jsonb_diff: ["old_row", "new_row"] } },
            });
            diff?.changes satisfies Record<string, [string | null, string | null]> | undefined;
            /* @ts-expect-error Diff objects must not fall back to any. */
            diff?.changes satisfies string;
            diff?.changes.value?.[0] satisfies string | null | undefined;
            /* @ts-expect-error Diff values must be text or null, not numbers. */
            diff?.changes.value?.[0] satisfies number | undefined;
            if (row) row.table_name satisfies string;
            row?.execution_context?.runId satisfies string | undefined;
            /* @ts-expect-error Execution metadata must retain its generated JSONB type. */
            row?.execution_context?.runId satisfies number;
            // @ts-expect-error Audit history cannot be updated.
            await db.audit_events.update({}, { table_name: "tampered" });
            // @ts-expect-error Empty updates are also forbidden.
            await db.audit_events.update({}, {});
            // @ts-expect-error Batch updates must respect audit protection.
            await db.audit_events.updateBatch([[{}, { table_name: "tampered" }]]);
            await db.audit_test_source.update({}, { value: "updated" });
            // Generated types must retain the selected audit column type through a computed join.
            const joined = await db.audit_test_source.find({}, {
              select: { a: 1, history: {
                $leftJoin: [{ table: "audit_events" }],
                select: { operation: 1 },
              } },
            });
            joined[0]!.history[0]!.operation satisfies string;
            // @ts-expect-error Computed joins retain the target column type.
            joined[0]!.history[0]!.operation satisfies number;
          };
        `,
        );
        const source = result.db.audit_test_source!;
        if (!prgl.opts.tableConfig) {
          throw new Error("tableConfig is not defined");
        }
        prgl.opts.tableConfig.audit_events = {};
        assert.throws(() => getMergedTableConfig(prgl), /cannot also be defined/);
        delete prgl.opts.tableConfig.audit_events;
        const sourceConfig = prgl.opts.tableConfig.audit_test_source as TableDefinition;
        for (const prefix of [AUDIT_TRIGGER_PREFIX, TABLE_CONFIG_TRIGGER_PREFIX]) {
          const name = prefix + "user_trigger";
          sourceConfig.triggers![name] = sourceConfig.triggers!.audit_test_custom!;
          assert.throws(() => getMergedTableConfig(prgl), /prefix reserved for prostgles/);
          delete sourceConfig.triggers![name];
        }
        await result.sql(`CREATE OR REPLACE FUNCTION audit_test_manual() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END;';
          CREATE TRIGGER audit_test_manual AFTER INSERT ON audit_test_source FOR EACH ROW EXECUTE FUNCTION audit_test_manual();`);
        assert.equal(prgl.resolvedAuditConfig?.tableName, audit.tableName);
        assert.deepEqual(prgl.resolvedAuditConfig.tables.audit_test_source, {
          idColumns: ["a", "b"],
          excludeColumns: ["secret"],
        });
        assert.deepEqual(prgl.resolvedAuditConfig.tables.audit_test_nopk, {
          idColumns: ["key"],
          excludeColumns: ["secret"],
        });
        assert.equal(prgl.resolvedAuditConfig.tables[audit.tableName], undefined);
        assert(!("audit" in prgl.mergedTableConfig.tableConfig!.audit_test_source!));
        const originalModifyClientSchema = prgl.opts.modifyClientSchema;
        let auditCallbacks = 0;
        prgl.opts.modifyClientSchema = (table, tableConfig, userData, resolvedAuditConfig) => {
          assert.deepEqual(resolvedAuditConfig, prgl.resolvedAuditConfig);
          auditCallbacks++;
          return table;
        };
        await source.getInfo!();
        await source.getColumns!();
        assert.equal(auditCallbacks, 2);
        prgl.opts.modifyClientSchema = originalModifyClientSchema;
        const mergedTriggers = prgl.mergedTableConfig.tableConfig!.audit_test_source!.triggers!;
        assert(mergedTriggers.audit_test_custom);
        const tableTriggers = await db.any<{ tgname: string }>(
          "SELECT tgname FROM pg_trigger WHERE tgrelid = 'audit_test_source'::regclass",
        );
        assert(tableTriggers.some(({ tgname }) => tgname.startsWith(AUDIT_TRIGGER_PREFIX)));

        const history = () => db.any(`SELECT * FROM "audit_events" ORDER BY id`);
        assert.equal((await history())[0].new_row.value, "mounted");
        assert.deepEqual(Object.keys((await history())[0]), AUDIT_TABLE_COLUMNS);
        assert.deepEqual(Object.keys(AUDIT_TABLE_COLUMN_DEFINITIONS), AUDIT_TABLE_COLUMNS);
        assert.deepEqual(Object.values(AUDIT_TABLE_COLUMN_NAMES), AUDIT_TABLE_COLUMNS);
        const auditRow: AuditTableRow = (await history())[0];
        assert.equal(auditRow.operation, "INSERT");
        assert.equal(auditRow.execution_context, null);
        /* Diff pairs preserve before/after direction and stringify changed values without unchanged keys. */
        const diffCases = [
          {
            old_row: null,
            new_row: { status: "needs_review" },
            changes: { status: [null, "needs_review"] },
          },
          {
            old_row: { status: "needs_review" },
            new_row: null,
            changes: { status: ["needs_review", null] },
          },
          {
            old_row: { unchanged: "omit me", status: "needs_review" },
            new_row: { unchanged: "omit me", status: "approved" },
            changes: { status: ["needs_review", "approved"] },
          },
          {
            old_row: { value: "" },
            new_row: { value: null },
            changes: { value: ["", null] },
          },
          {
            old_row: {},
            new_row: { value: null },
            changes: { value: [null, null] },
          },
          {
            old_row: { value: null },
            new_row: {},
            changes: { value: [null, null] },
          },
          {
            old_row: { value: null },
            new_row: { value: "null" },
            changes: { value: [null, "null"] },
          },
          {
            old_row: { value: 0 },
            new_row: { value: false },
            changes: { value: ["0", "false"] },
          },
          {
            old_row: { value: { a: 1, b: 2 } },
            new_row: { value: { b: 2, a: 1 } },
            changes: {},
          },
          {
            old_row: { value: { a: 1 } },
            new_row: { value: { a: 2 } },
            changes: { value: ['{"a": 1}', '{"a": 2}'] },
          },
          {
            old_row: { value: [1] },
            new_row: { value: [2] },
            changes: { value: ["[1]", "[2]"] },
          },
          { old_row: null, new_row: null, changes: {} },
          {
            old_row: {},
            new_row: { z: "last", a: "A&B_100%\\path\n**literal**" },
            changes: {
              a: [null, "A&B_100%\\path\n**literal**"],
              z: [null, "last"],
            },
          },
        ];
        const diffTable = result.db.audit_test_diff!;
        await diffTable.insertMany!(
          diffCases.map(({ old_row, new_row }) => ({ old_row, new_row })),
        );
        const diffExpression = {
          $jsonb_diff: ["old_row", "new_row"],
        };
        assert.deepEqual(
          await diffTable.find!({}, { select: { changes: diffExpression }, orderBy: { id: 1 } }),
          diffCases.map(({ changes }) => ({ changes })),
        );
        assert.equal(
          await diffTable.count!({
            $filter: [diffExpression, "?", "unchanged"],
          }),
          0,
        );
        assert.equal(
          await diffTable.count!({
            $filter: [diffExpression, "?", "status"],
          }),
          3,
        );
        /* Text searches of diff expressions match both snapshots, excluding unchanged fields. */
        for (const [operator, term, expectedCount] of [
          ["$ilike", "%UNCHANGED%", 0],
          ["$ilike", "%STATUS%", 3],
          ["$like", "%STATUS%", 0],
          ["$like", "%last%", 1],
          ["$nilike", "%STATUS%", diffCases.length - 3],
          ["$nlike", "%last%", diffCases.length - 1],
        ] as const) {
          assert.equal(
            await diffTable.count!({
              $filter: [diffExpression, operator, term],
            }),
            expectedCount,
          );
        }
        await result.sql("INSERT INTO audit_test_diff(old_row, new_row) VALUES ('null', 'null')");
        assert.equal(await diffTable.count!({ $filter: [diffExpression, "=", "{}"] }), 3);
        for (const columns of [["old_row"], ["old_row", "new_row", "id"], ["old_row", "id"]]) {
          await assert.rejects(() =>
            diffTable.find!({}, { select: { changes: { $jsonb_diff: columns } } }),
          );
        }
        assert.equal(Object.keys(prgl.mergedTableConfig.tableConfig!)[0], audit.tableName);
        // Comments are ordinary metadata and have no role in reconciliation or publishing.
        await result.sql(`COMMENT ON TABLE "audit_events" IS 'History shown in the UI'`);
        // Avoid duplicate bootstrap rows on subsequent initialization.
        (prgl.opts.tableConfig.audit_test_source as TableDefinition).onMount = async () => {};
        await source.insert!({
          a: 1,
          b: "one",
          value: "before",
          secret: "never stored",
        });
        await source.update!({ a: 1 }, { secret: "also excluded" });
        assert.equal((await history()).length, 2);
        await source.update!({ a: 1 }, { a: 2, value: "after" });
        await source.delete!({ a: 2 });
        const rows = await history();
        assert.deepEqual(rows[2].old_id, { a: 1, b: "one" });
        assert.deepEqual(rows[2].new_id, { a: 2, b: "one" });
        assert.equal(rows[2].table_name, "audit_test_source");
        assert.equal(rows[3].operation, "DELETE");
        assert.equal(rows[3].new_row, null);
        assert(!JSON.stringify(rows).includes("secret"));
        await assert.rejects(
          prgl.dboBuilder.getTX(async (tx) => {
            await tx.audit_test_source!.insert({ a: 5, b: "rollback" });
            throw new Error("rollback");
          }),
          /rollback/,
        );
        assert.equal((await history()).length, 4);
        await result.sql(
          `INSERT INTO audit_test_existing VALUES (1, 'raw'); INSERT INTO audit_test_child VALUES (1, 1); DELETE FROM audit_test_existing WHERE id = 1;`,
        );
        assert.equal((await history()).filter((r) => r.operation === "DELETE").length, 3);
        await result.sql(
          `BEGIN; SET LOCAL "prostgles.user" = '{"id":"actor"}'; INSERT INTO audit_test_nopk VALUES ('k', 'hidden'); COMMIT;`,
        );
        assert.deepEqual((await history()).at(-1).actor, { id: "actor" });
        // Database context captures transaction identity, statement times, roles and application name.
        await db.tx(async (tx) => {
          await tx.none("SET LOCAL application_name = 'audit context test'");
          const expected = await tx.one(`SELECT
            pg_current_xact_id()::text AS transaction_id,
            to_jsonb(transaction_timestamp()) AS transaction_started_at,
            current_role, session_user,
            current_setting('application_name') AS application_name`);
          for (const key of ["context1", "context2"]) {
            const { statement_started_at } = await tx.one(
              `INSERT INTO audit_test_nopk VALUES ($1, 'hidden')
               RETURNING to_jsonb(statement_timestamp()) AS statement_started_at`,
              [key],
            );
            const row = await tx.one(
              "SELECT db_context FROM audit_events WHERE new_id = $1::jsonb",
              [{ key }],
            );
            assert.deepEqual(row.db_context, { ...expected, statement_started_at });
          }
        });
        await result.sql(
          `INSERT INTO ${maskedTable} VALUES (1, 'mySecret'); DELETE FROM ${maskedTable} WHERE id = 1`,
        );
        /* Explicit job control persists its identity without copying the target row payload. */
        const jobTableHandler = prgl.dboBuilder.dboMap.get("audit_test_nopk");
        assert(jobTableHandler);
        await result.db.tx(async (dbx, tx) => {
          const jobs = await Promise.all(
            ["job one", "job two"].map((key) =>
              runJobControl(
                jobTableHandler,
                { key, secret: "private" },
                { jobName: key, operation: "rerun" },
                async () => {
                  await dbx.audit_test_nopk!.insert!({ key, secret: "private" });
                  const execution = prgl.getExecution();
                  assert(execution);
                  return { key, execution };
                },
              ),
            ),
          );
          for (const { key, execution } of jobs) {
            const row = await tx.one<AuditTableRow>(
              "SELECT * FROM audit_events WHERE new_id = $1::jsonb",
              [{ key }],
            );
            assert.deepEqual(row.execution_context, {
              runId: execution.runId,
              initiatedBy: null,
              invocations: [
                {
                  type: "jobControl",
                  id: execution.invocations[0]!.id,
                  tableName: jobTableHandler.name,
                  jobName: key,
                  operation: "rerun",
                },
              ],
            });
          }
        });
        const storedMaskedHistory = await db.any<AuditTableRow>(
          `SELECT * FROM "audit_events" WHERE table_name = $1 ORDER BY id`,
          [maskedTable],
        );
        assert.equal(storedMaskedHistory[0]?.new_row?.secret, "mySecret");
        assert.equal(storedMaskedHistory[1]?.old_row?.secret, "mySecret");
        for (const sql of [
          `UPDATE "audit_events" SET table_name = 'tampered'`,
          `DELETE FROM "audit_events"`,
          `TRUNCATE "audit_events"`,
          "TRUNCATE audit_test_source",
        ]) {
          await assert.rejects(result.sql(sql), {
            message: /Audit protection/,
          });
        }
        const parser = new PublishParser(prgl);
        const auditName = prgl.dboBuilder.tables.find(
          (t) => t.qualifiedNameParts.name === audit.tableName,
        )!.name;
        const parseAuditRule = (rule: PublishObject[string]) =>
          parser.getTableRules({
            tableName: auditName,
            clientReq: undefined,
            clientInfo: undefined,
            resolvedPublishObject: { [auditName]: rule },
            scope: undefined,
          });
        for (const rule of [
          "*",
          true,
          { select: "*", insert: false, update: false, delete: false },
        ] as const) {
          const rules = await parseAuditRule(rule);
          assert(rules?.select);
          assert(!rules.insert && !rules.update && !rules.delete);
        }
        for (const command of ["insert", "update", "delete"]) {
          await assert.rejects(
            parseAuditRule({ select: "*", [command]: "*" }),
            /is disabled by tableConfig.*publishRestrictions/,
          );
        }

        const clientRequest = {
          httpReq: {
            ip: "127.0.0.1",
            headers: { authorization: "Bearer dGVzdA==" },
            connection: { remoteAddress: "127.0.0.1" },
          },
          res: {},
        } as never;
        // Excluded columns are absent from stored snapshots, so they cannot safely be used to enforce inferred audit access.
        await assert.rejects(
          parser.getTableRules({
            tableName: auditName,
            clientReq: clientRequest,
            clientInfo: undefined,
            scope: undefined,
            resolvedPublishObject: {
              audit_test_source: {
                select: { fields: { a: 1 }, forcedFilter: { secret: null } },
              },
            },
          }),
          /secret.*invalid\/disallowed|invalid\/disallowed.*secret/,
        );
        await result.update({
          publish: ["*", { select: true, insert: true, update: true, delete: true }],
        });
        const wildcardClient = await result.getClientDBHandlers(clientRequest, undefined);
        assert.equal(wildcardClient.clientSchema.err, undefined);
        assert(wildcardClient.clientDb[auditName]!.find);
        for (const command of ["insert", "update", "delete"] as const) {
          assert.equal(wildcardClient.clientDb[auditName]![command], undefined);
        }
        await result.update({ publish: sourcePublish });
        const sourceClient = await result.getClientDBHandlers(clientRequest, undefined);
        assert(sourceClient.clientSchema.tableSchema.some(({ name }) => name === auditName));
        const clientAudit = sourceClient.clientDb[auditName]!;
        /* More than 50 fields exceed jsonb_build_object's argument limit. The excluded
           JSON escape is valid in json but cannot be converted to jsonb. */
        await result.db.tx((dbx, rawTx) =>
          executeSqlWithRollback(rawTx, async (tx) => {
            await tx.none(`
              INSERT INTO ${wideTable} (id, payload, "other payload") VALUES (1, '"\\u0000"', '"\\u0000"');
              CREATE DOMAIN audit_payload AS json NOT NULL;
              ALTER TABLE ${wideTable} ALTER COLUMN payload TYPE audit_payload;
            `);
            const reader = sourceClient.getClientDbForTransaction(dbx)[auditName]!;
            const event = await reader.findOne!({ table_name: wideTable });
            assert(event);
            assert.deepEqual(event.new_id, {});
            assert.deepEqual(
              event.new_row,
              Object.fromEntries(wideColumns.map((key) => [key, null])),
            );
            assert.equal(event.old_row, null);

            /* Migrations backfill new columns before triggers are synchronized. */
            await tx.none(`
              ALTER TABLE ${wideTable} ADD COLUMN state text;
              ALTER TABLE ${wideTable} RENAME COLUMN ${wideColumns[0]} TO renamed;
              UPDATE ${wideTable} SET state = 'ready';
            `);
            const backfill = await tx.one<AuditTableRow>(
              "SELECT * FROM audit_events WHERE table_name = $1 AND operation = 'UPDATE'",
              [wideTable],
            );
            assert.equal(backfill.old_row?.state, null);
            assert.equal(backfill.new_row?.state, "ready");
            assert.equal(backfill.new_row.renamed, null);
            assert.equal(backfill.new_row.payload, undefined);
            assert.equal(backfill.new_row["other payload"], undefined);

            const renamedTable = `${wideTable}_renamed`;
            await tx.none(`
              ALTER TABLE ${wideTable} RENAME TO ${renamedTable};
              UPDATE ${renamedTable} SET state = 'renamed';
            `);
            const migrated = await tx.one<AuditTableRow>(
              "SELECT * FROM audit_events WHERE table_name = $1",
              [renamedTable],
            );
            assert.deepEqual(migrated.old_row, backfill.new_row);
            assert.deepEqual(migrated.new_row, { ...backfill.new_row, state: "renamed" });

            /* A stale exclusion must reject writes until the audit trigger is synchronized. */
            for (const change of [
              "RENAME COLUMN payload TO private_payload",
              "DROP COLUMN payload",
            ]) {
              await assert.rejects(
                tx.tx(async (migration) => {
                  await migration.none(`ALTER TABLE ${renamedTable} ${change}`);
                  await migration.none(`UPDATE ${renamedTable} SET state = 'changed'`);
                }),
                { code: "42703", message: /payload/ },
              );
            }
          }),
        );
        /* Time the newest visible page with the source table's inferred row and field rules. */
        await result.db.tx((dbx, rawTx) =>
          executeSqlWithRollback(rawTx, async (tx) => {
            const auditReader = sourceClient.getClientDbForTransaction(dbx)[auditName]!;
            const eventCount = 10_000;
            await tx.none(
              `
              INSERT INTO audit_test_source (a, b)
              SELECT id, CASE WHEN id % 2 = 1 THEN 'one' ELSE 'hidden' END
              FROM generate_series(1, $1) AS id ORDER BY id;
              ANALYZE audit_events;
            `,
              [eventCount],
            );
            const expectedSnapshots = Array.from({ length: 20 }, (_, i) => ({
              a: eventCount - 1 - 2 * i,
            }));
            const timeLatestPage = async () => {
              const durationsMs: number[] = [];
              for (let sample = 0; sample < 3; sample++) {
                const started = performance.now();
                const page = await auditReader.find!(
                  {},
                  {
                    orderBy: [{ key: "created_at", asc: false, nulls: "last" }],
                    limit: expectedSnapshots.length,
                  },
                );
                durationsMs.push(performance.now() - started);
                assert.deepEqual(
                  page.map(({ new_row }) => new_row),
                  expectedSnapshots,
                );
              }
              return Math.min(...durationsMs);
            };
            const latestPageMs = await timeLatestPage();
            await tx.none("SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off");
            const fullScanMs = await timeLatestPage();
            assert(
              latestPageMs * 4 < fullScanMs,
              `Inferred audit page took ${latestPageMs.toFixed(2)}ms, expected under ¼ of a full scan (${fullScanMs.toFixed(2)}ms)`,
            );
          }),
        );
        await assert.rejects(() => clientAudit.find!({ invalid_audit_column: 1 }));
        await assert.rejects(() =>
          clientAudit.find!({}, { select: { invalid_audit_column: 1 } as never }),
        );
        const auditTableFilter = {
          schema_name: "audit_test_main",
          table_name: "audit_test_source",
        };
        const visibleHistory = await clientAudit.find!(auditTableFilter, {
          orderBy: { id: 1 },
        });
        assert.deepEqual(
          visibleHistory.map(({ operation, old_id, new_id, old_row, new_row }) => ({
            operation,
            old_id,
            new_id,
            old_row,
            new_row,
          })),
          [
            {
              operation: "INSERT",
              old_id: null,
              new_id: { a: 1 },
              old_row: null,
              new_row: { a: 1 },
            },
            {
              operation: "UPDATE",
              old_id: { a: 1 },
              new_id: { a: 2 },
              old_row: { a: 1 },
              new_row: { a: 2 },
            },
            {
              operation: "DELETE",
              old_id: { a: 2 },
              new_id: null,
              old_row: { a: 2 },
              new_row: null,
            },
          ],
        );
        // Unscoped audit reads must combine permitted tables and paginate the combined history.
        const allVisibleHistory = await clientAudit.find!({}, { orderBy: { id: 1 } });
        assert.equal(allVisibleHistory.length, 5);
        assert.deepEqual(
          await clientAudit.find!({}, { orderBy: { id: -1 }, limit: 2, offset: 1 }),
          allVisibleHistory.toReversed().slice(1, 3),
        );
        assert.deepEqual(
          [...new Set(allVisibleHistory.map((row) => row.table_name))].sort(),
          ["audit_test_source", maskedTable].sort(),
        );
        // Combined history must hide masked values and internal join columns.
        assert(!JSON.stringify(allVisibleHistory).includes("mySecret"));
        assert(
          allVisibleHistory.every(
            (row) => !Object.keys(row).some((column) => column.startsWith("prostgles_audit_join_")),
          ),
        );
        // Schema/table filters and counts must use the same inferred audit permissions.
        assert.deepEqual(
          await clientAudit.find!({ schema_name: "audit_test_main" }, { orderBy: { id: 1 } }),
          allVisibleHistory,
        );
        assert.deepEqual(
          await clientAudit.find!({ table_name: "audit_test_source" }, { orderBy: { id: 1 } }),
          visibleHistory,
        );
        assert.deepEqual(await clientAudit.find!({ table_name: "not_published" }), []);
        assert.equal(await clientAudit.count!({}), 5);
        // OR filters must not expose history through a masked snapshot field.
        assert.deepEqual(
          await clientAudit.find!(
            {
              $or: [{ table_name: "audit_test_source" }, { "new_row->>secret": "mySecret" }],
            },
            { orderBy: { id: 1 } },
          ),
          visibleHistory,
        );
        // Internal join columns must also be unavailable when explicitly selected.
        await assert.rejects(() =>
          clientAudit.find!(
            {},
            {
              select: { prostgles_audit_join_old_id: 1 } as never,
            },
          ),
        );
        assert.deepEqual(
          (
            await clientAudit.find!({
              $and: [auditTableFilter, { "new_row->>a": "1" }],
            })
          ).map(({ operation }) => operation),
          ["INSERT"],
        );
        const maskedAuditTableFilter = {
          schema_name: "audit_test_main",
          table_name: maskedTable,
        };
        const serverAudit = result.db[auditName]!;
        /* Both selecting and searching the diff must use permission-filtered snapshots. */
        const maskedDiffFilter = {
          ...maskedAuditTableFilter,
          $filter: [diffExpression, "?", "secret"] satisfies [typeof diffExpression, "?", string],
        };
        assert.equal(await serverAudit.count!(maskedDiffFilter), 2);
        assert.equal(await clientAudit.count!(maskedDiffFilter), 0);
        assert.deepEqual(
          await clientAudit.find!(maskedAuditTableFilter, {
            select: { changes: diffExpression },
            orderBy: { id: 1 },
          }),
          [{ changes: { id: [null, "1"] } }, { changes: { id: ["1", null] } }],
        );
        await assert.rejects(() =>
          sourceClient.clientDb.audit_test_source!.find!(
            {},
            {
              select: { changes: { $jsonb_diff: ["a", "secret"] } },
            },
          ),
        );
        for (const snapshotColumn of [
          AUDIT_TABLE_COLUMN_NAMES.old_id,
          AUDIT_TABLE_COLUMN_NAMES.new_id,
          AUDIT_TABLE_COLUMN_NAMES.old_row,
          AUDIT_TABLE_COLUMN_NAMES.new_row,
        ]) {
          const secretFilter = {
            $and: [maskedAuditTableFilter, { [`${snapshotColumn}->>secret`]: "mySecret" }],
          };
          assert.deepEqual(
            (await serverAudit.find!(secretFilter)).map(({ operation }) => operation),
            [snapshotColumn.startsWith("old_") ? "DELETE" : "INSERT"],
          );
          assert.deepEqual(await clientAudit.find!(secretFilter), []);
        }
        assert.deepEqual(
          await clientAudit.find!(
            {
              $and: [
                { schema_name: "audit_test_main" },
                { table_name: { $eq: "audit_test_source" } },
              ],
            },
            { orderBy: { id: 1 } },
          ),
          visibleHistory,
        );

        // Unjoined EXISTS can read permitted audit rows without an explicit table filter.
        const clientSource = sourceClient.clientDb.audit_test_source!;
        assert.deepEqual(
          await clientSource.find!({
            $exists: { [auditName]: { operation: "INSERT" } },
          }),
          [],
        );
        await source.insert!({ a: 3, b: "one" });
        // Audit joins advertise and enforce the multi-hop restriction in both directions.
        const historyPath = [auditName];
        const auditJoins = sourceClient.clientSchema.joins.filter((join) =>
          join.tables.includes(auditName),
        );
        assert(auditJoins.length);
        assert(auditJoins.every((join) => !join.supportsMultiHop));
        for (const [handler, path] of [
          [clientSource, [...historyPath, "audit_test_source"]],
          [clientAudit, ["audit_test_source", ...historyPath]],
        ] as const) {
          await assert.rejects(
            () =>
              handler.find!(
                {},
                {
                  select: { joined: { $leftJoin: [...path], select: "*" } },
                },
              ),
            { message: /Multi-hop joins are disabled for table:/ },
          );
          await assert.rejects(
            () =>
              handler.find!({
                $existsJoined: { path: [...path], filter: {} },
              }),
            { message: /Multi-hop joins are disabled for table:/ },
          );
        }
        // Direct history joins remain available and return only published source-key fields.
        assert.deepEqual(
          await clientSource.find!(
            {},
            {
              select: {
                a: 1,
                history: { $leftJoin: historyPath, select: { operation: 1, new_id: 1 } },
              },
            },
          ),
          [{ a: 3, history: [{ operation: "INSERT", new_id: { a: 3 } }] }],
        );
        assert.deepEqual(
          await clientSource.find!({
            $existsJoined: { path: historyPath, filter: { operation: "INSERT" } },
          }),
          [{ a: 3 }],
        );
        // Joined filters must not match the unpublished part of a composite source key.
        assert.deepEqual(
          await clientSource.find!({
            $existsJoined: { path: historyPath, filter: { "new_id->>b": "one" } },
          }),
          [],
        );
        // Reverse audit joins must also work in filters, CASE expressions and filtered aggregates.
        const matchingSource = {
          $existsJoined: {
            path: ["audit_test_source"],
            filter: { a: 3 },
          },
        };
        assert.deepEqual(
          await clientAudit.find!(matchingSource, {
            select: { operation: 1, new_id: 1 },
          }),
          [{ operation: "INSERT", new_id: { a: 3 } }],
        );
        assert.deepEqual(
          await clientAudit.find!(matchingSource, {
            select: { matches: { $case: [[matchingSource, true]], $else: false } },
          }),
          [{ matches: true }],
        );
        assert.deepEqual(
          await clientAudit.find!(
            {},
            {
              select: { total: { $count: [], $filter: matchingSource } },
            },
          ),
          [{ total: "1" }],
        );
        assert.deepEqual(
          await clientSource.find!({
            $exists: {
              [auditName]: {
                schema_name: "audit_test_main",
                table_name: "audit_test_source",
              },
            },
          }),
          [{ a: 3 }],
        );

        const file = await result._db.one<{ id: string }>(
          `INSERT INTO ${fileTable} (original_name, data) VALUES ('test.txt', decode('01', 'hex')) RETURNING id`,
        );
        await result.db[documentTable]!.insert!({ file_id: file.id });
        await result.update({
          publish: { [documentTable]: { select: { fields: "*" } } },
        });
        const fileClient = await result.getClientDBHandlers(clientRequest, undefined);
        assert.deepEqual(
          fileClient.clientSchema.tableSchema.map(({ name }) => name).sort(),
          [auditName, documentTable, fileTable].sort(),
        );
        const fileHistory = await fileClient.clientDb[auditName]!.find!({
          schema_name: "audit_test_main",
          table_name: fileTable,
        });
        assert.equal(fileHistory.length, 1);
        assert.equal(fileHistory[0]!.new_row.id, file.id);

        const originalTableConfig = prgl.opts.tableConfig;
        await result.update({
          tableConfig: {
            ...originalTableConfig,
            [fileTable]: {
              ...originalTableConfig[fileTable],
              publishRestrictions: { select: false },
            },
          },
        });
        const restrictedFileClient = await result.getClientDBHandlers(clientRequest, undefined);
        assert.equal(restrictedFileClient.clientSchema.err, undefined);
        assert.deepEqual(
          restrictedFileClient.clientSchema.tableSchema.map(({ name }) => name),
          [documentTable],
        );
        await assert.rejects(fileClient.clientDb[fileTable]!.find!());
        await assert.rejects(
          fileClient.clientDb[auditName]!.find!({
            schema_name: "audit_test_main",
            table_name: fileTable,
          }),
        );
        await result.update({ tableConfig: originalTableConfig });

        const triggerOids = () =>
          db.any("SELECT oid FROM pg_trigger WHERE left(tgname, length($1)) = $1 ORDER BY oid", [
            AUDIT_TRIGGER_PREFIX,
          ]);
        const beforeTriggers = await triggerOids();
        await result.sql(`CREATE TRIGGER audit_test_custom_insert AFTER INSERT ON audit_test_source
          FOR EACH ROW EXECUTE FUNCTION audit_test_custom();`);
        await result.restart();
        assert.deepEqual(await triggerOids(), beforeTriggers);
        assert.equal(
          await db.oneOrNone(
            "SELECT oid FROM pg_trigger WHERE tgrelid = 'audit_test_source'::regclass AND tgname = 'audit_test_custom_insert'",
          ),
          null,
        );
        /* An instance without schema configuration must preserve existing managed triggers. */
        const managedTriggers = () =>
          db.any(
            "SELECT oid FROM pg_trigger WHERE starts_with(tgname, $1) OR starts_with(tgname, $2) ORDER BY oid",
            [AUDIT_TRIGGER_PREFIX, TABLE_CONFIG_TRIGGER_PREFIX],
          );
        const beforeReaderTriggers = await managedTriggers();
        const reader = new Prostgles({
          dbConnection: prgl.opts.dbConnection,
          schemaFilter: prgl.opts.schemaFilter,
          disableRealtime: true,
          onReady: () => {},
        });
        const readerResult = await reader.init(() => {}, { type: "init" });
        try {
          assert.deepEqual(await managedTriggers(), beforeReaderTriggers);
          await readerResult.update({ publish: () => "*" });
          assert.deepEqual(await managedTriggers(), beforeReaderTriggers);
          await readerResult.restart();
          assert.deepEqual(await managedTriggers(), beforeReaderTriggers);
          /* The shared tableConfig check rejects an audit table excluded by schemaFilter. */
          await assert.rejects(
            readerResult.update({
              audit: { tableName: audit.tableName },
              schemaFilter: { audit_test: 1 },
            }),
            /Table config name must exactly match a schema table name: audit_events/,
          );
        } finally {
          await readerResult.destroy();
        }
        /* Explicit empty tableConfig removes obsolete application triggers on a fresh instance. */
        const fresh = new Prostgles({
          ...prgl.opts,
          fileTable: undefined,
          tableConfig: {},
          audit: {
            ...audit,
            tables: {
              audit_test_source: {
                excludeColumns: ["secret"],
              },
            },
          },
        });
        const freshResult = await fresh.init(() => {}, { type: "init" });
        try {
          assert.equal(fresh.resolvedAuditConfig?.tables.audit_test_existing, undefined);
          const sourceTriggers = await db.any<{ tgname: string }>(
            "SELECT tgname FROM pg_trigger WHERE tgrelid = 'audit_test_source'::regclass",
          );
          assert(sourceTriggers.some((t) => t.tgname === "audit_test_manual"));
          assert(!sourceTriggers.some((t) => t.tgname.startsWith(TABLE_CONFIG_TRIGGER_PREFIX)));
          const count = (await history()).length;
          await freshResult.sql("INSERT INTO audit_test_existing VALUES (10, 'deselected')");
          assert.equal((await history()).length, count);
        } finally {
          await freshResult.destroy();
        }
        await result.restart();
        // Existing transaction contexts remain usable while new database calls wait.
        let releaseTx: () => void;
        let startedTx: () => void;
        const txStarted = new Promise<void>((resolve) => {
          startedTx = resolve;
        });
        const txRelease = new Promise<void>((resolve) => {
          releaseTx = resolve;
        });
        const transaction = prgl.dboBuilder.getTX(async (tx) => {
          startedTx();
          await txRelease;
          await tx.audit_test_source!.insert({
            a: 6,
            b: "existing_transaction",
          });
        });
        await txStarted;
        pauseSchema = true;
        const schemaPaused = new Promise<void>((resolve) => {
          schemaStarted = resolve;
        });
        const restart = result.restart();
        await schemaPaused;
        // Schema queries explicitly use the original database and must pass through.
        assert.equal((await prgl.dbForSchema!.one("SELECT 1 AS value")).value, 1);
        const sharedDb = prgl.db!;
        const finished: string[] = [];
        const waitingDbQueries = Promise.all([
          sharedDb.any("SELECT 1").then(() => finished.push("any")),
          sharedDb.result("SELECT 1").then(() => finished.push("result")),
          sharedDb.task(async (t) => {
            await t.one("SELECT 1");
            // Nested use of the root database must not wait on its own task.
            await sharedDb.one("SELECT 1");
            finished.push("task");
          }),
          sharedDb.tx(async (t) => {
            await t.tx((nested) => nested.one("SELECT 1"));
            finished.push("tx");
          }),
        ]);
        let queryFinished = false;
        const waiting = source.insert!({ a: 7, b: "waiting" }).then(() => {
          queryFinished = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert(!queryFinished);
        assert.deepEqual(finished, []);
        releaseTx!();
        await transaction;
        assert(!queryFinished);
        assert.deepEqual(finished, []);
        releaseSchema!();
        await restart;
        await waiting;
        await waitingDbQueries;
        assert.deepEqual(finished.sort(), ["any", "result", "task", "tx"]);
        assert((await history()).some((r) => r.new_id?.a === 7));

        for (const tables of [
          { audit_test_source: 1, audit_test_existing: 0 },
          { missing_table: 1 },
          { audit_test_nopk: 1 },
          { audit_test_view: 1 },
          { audit_test_source: { excludeColumns: ["a"] } },
        ]) {
          prgl.opts.audit = { ...audit, tables: tables as any };
          await assert.rejects(result.restart());
          await assert.rejects(source.find!({}));
          await assert.rejects(sharedDb.one("SELECT 1"));
          await assert.rejects(result.update({}));
          await assert.rejects(source.find!({}));
        }
        for (const [tableName, id] of [
          ["audit_test_partitioned", 91],
          ["audit_test_partition", 92],
        ] as const) {
          await result.update({ audit: { ...audit, tables: { [tableName]: 1 } } });
          const count = (await history()).length;
          await result.sql(`INSERT INTO ${tableName} VALUES (${id})`);
          const rows = await history();
          assert.equal(rows.length, count + 1);
          assert.equal(rows.at(-1).operation, "INSERT");
          assert.deepEqual(rows.at(-1).new_id, { id });
        }
        prgl.opts.audit = audit;
        await result.restart();
        // Removing a target removes only managed triggers and preserves existing history.
        const countBefore = (await history()).length;
        await result.update({
          audit: { ...audit, tables: { audit_test_source: 1 } },
        });
        await result.sql("INSERT INTO audit_test_existing VALUES (2, 'excluded')");
        assert.equal((await history()).length, countBefore);
        await result.update({ audit: undefined });
        assert.equal(prgl.resolvedAuditConfig, undefined);
        await source.insert!({ a: 8, b: "disabled" });
        assert.equal((await history()).length, countBefore);
        await result.sql(`UPDATE "audit_events" SET actor = NULL WHERE false;
          DELETE FROM "audit_events" WHERE false`);
        prgl.opts.sqlFilePath = undefined;
        await result.sql(`CREATE TABLE audit_test.selected (id int PRIMARY KEY);
        CREATE TABLE audit_test.ignored (value text);
        CREATE VIEW audit_test.selected_view AS SELECT * FROM audit_test.selected;`);
        await result.update({
          tableConfig: undefined,
          schemaFilter: { audit_test_main: 1, audit_test: 1 },
        });
        const excludedTables = Object.fromEntries(
          prgl.dboBuilder.tables
            .filter(
              (t) =>
                t.qualifiedNameParts.schema !== "audit_test" ||
                t.qualifiedNameParts.name === "ignored",
            )
            .map((t) => [t.name, 0 as const]),
        );
        await result.update({ audit: { ...audit, tables: excludedTables } });
        await result.sql(
          "INSERT INTO audit_test.selected VALUES (1); INSERT INTO audit_test.ignored VALUES ('not audited')",
        );
        assert.equal((await history()).length, countBefore + 1);
        await result.sql("DROP TABLE audit_test.ignored");
        // Default inclusion must reject the remaining unkeyed source table.
        await assert.rejects(result.update({ audit: { tableName: audit.tableName } }));
        await result.update({
          audit: {
            ...audit,
            tables: Object.fromEntries(
              Object.entries(excludedTables).filter(([name]) => !name.includes("ignored")),
            ),
          },
        });
        await result.sql("INSERT INTO audit_test.selected VALUES (2)");
        assert.equal((await history()).length, countBefore + 2);
        await result.update({
          audit: {
            tableName: "audit_next_events",
            tables: Object.fromEntries(
              Object.entries(excludedTables).filter(([name]) => !name.includes("ignored")),
            ),
          },
        });
        await result.sql("INSERT INTO audit_test.selected VALUES (3)");
        assert.equal(
          (await db.one(`SELECT count(*)::int AS count FROM "audit_next_events"`)).count,
          1,
        );
        assert.equal((await history()).length, countBefore + 2);
        await result.sql(`UPDATE "audit_events" SET actor = NULL WHERE false;
          DELETE FROM "audit_events" WHERE false`);
        await assert.rejects(result.sql(`TRUNCATE "audit_next_events"`), {
          message: /Audit protection/,
        });
      } finally {
        releaseSchema?.();
        if (result) await result.destroy();
        else {
          await prgl.db?.$pool.end();
          await prgl.adminClient?.end();
        }
        await db.none(
          `DROP TABLE IF EXISTS audit_test_source, audit_test_existing, audit_test_child, audit_test_nopk, audit_test_partitioned, ${maskedTable} CASCADE; DROP TABLE IF EXISTS "audit_events", "audit_next_events" CASCADE; DROP SCHEMA IF EXISTS audit_test CASCADE;`,
        );
        await parentDb.none("DROP SCHEMA audit_test_main CASCADE");
        await db.$pool.end();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}
