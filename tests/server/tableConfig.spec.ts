import { strict as assert } from "node:assert";
import { test } from "node:test";
import pgPromise from "pg-promise";
import { asName } from "prostgles-types";
import { Prostgles, type DB } from "prostgles-server/dist/Prostgles";
import { getConnectionDetails } from "prostgles-server/dist/DboBuilder/runSql/getAdminClient";
import type { ProstglesInitOptions, TableCheck, TableConfig } from "prostgles-server";
import { checkGeneratedTypes } from "./checkGeneratedTypes";
import { getPubSubManagerInitQuery } from "prostgles-server/dist/PubSubManager/init/getPubSubManagerInitQuery";
import {
  getTableCheckBranches,
  getTableCheckConstraint,
} from "prostgles-server/dist/TableConfig/getTableCheck";
import { getTableConfigSchemaQueries } from "prostgles-server/dist/TableConfig/getTableConfigSchemaQueries";
import { getSchemaDiffQueries } from "prostgles-server/dist/TableConfig/getSchemaDiffQueries";
import type { SchemaInfo } from "prostgles-server/dist/TableConfig/getSchemaForTableConfig";
import { testTableConfigMigrations } from "./tableConfigMigrations.spec";

export const testTableConfigValidation = async (parentDb: DB) => {
  await test("startup closes both pools when the first database query fails", async () => {
    let db: DB | undefined;
    let adminClient: Prostgles["adminClient"];
    const server = new Prostgles({
      dbConnection: parentDb.$cn,
      onReady: () => {},
      onQuery: (error) => {
        if (!error) {
          db = server.db;
          adminClient = server.adminClient;
          throw new Error("Initial query failed");
        }
      },
    });
    await assert.rejects(initTestInstance(server), /Initial query failed/);
    assert.equal(db?.$pool.ended, true);
    assert.equal(adminClient?.ended, true);
  });

  await test("tableConfig waits for pending PubSubManager initialization on shutdown", async () => {
    const server = new Prostgles({ dbConnection: parentDb.$cn, onReady: () => {} });
    const instance = await initTestInstance(server);
    const [manager] = await Promise.all([server.dboBuilder.getPubSubManager(), instance.destroy()]);
    assert.equal(manager.destroyed, true);
    assert.equal(manager.postgresNotifListenManager?.destroyed, true);
    await parentDb.none("SELECT 1 FROM prostgles.apps WHERE id = $1", [server.appId]);
  });

  await test("tableConfig releases subscriptions once on failed startup and restart", async () => {
    let failContext = true;
    let unmounts = 0;
    const options = {
      dbConnection: parentDb.$cn,
      tableConfig: {
        items: {
          onMount: async ({ dbo }) => {
            const subscription = await dbo.items!.subscribe({}, { skipFirst: true }, () => {});
            return {
              onUnmount: async () => {
                await subscription.unsubscribe();
                unmounts++;
              },
            };
          },
        },
      },
      createContext: () => {
        if (failContext) {
          throw new Error("Context setup failed");
        }
        return undefined;
      },
      onReady: () => {},
    } satisfies ProstglesInitOptions;
    let adminClient: Prostgles["adminClient"];
    const failed = new Prostgles({
      ...options,
      onLog: (event) => {
        if (event.type === "syncOrSub" && event.command === "postgresNotifListenManager.destroy") {
          adminClient = failed.adminClient;
          throw new Error("Cleanup logging failed");
        }
      },
    });
    await assert.rejects(failed.init(options.onReady, { type: "init" }), /Context setup failed/);
    assert.equal(unmounts, 1);
    const manager = await failed.dboBuilder.getPubSubManager();
    assert.equal(manager.destroyed, true);
    assert.equal(manager.deletingOrphanedTriggers, undefined);
    assert.equal(manager.db.$pool.ended, true);
    assert.equal(adminClient?.ended, true);
    await parentDb.none("SELECT 1 FROM prostgles.app_triggers WHERE app_id = $1", [failed.appId]);
    await parentDb.none("SELECT 1 FROM prostgles.apps WHERE id = $1", [failed.appId]);

    failContext = false;
    const server = new Prostgles(options);
    const instance = await server.init(options.onReady, { type: "init" });
    try {
      failContext = true;
      await assert.rejects(instance.restart(), /Context setup failed/);
      assert.equal(unmounts, 3);
      failContext = false;
      await instance.restart();
      assert.equal((await server.dboBuilder.getPubSubManager()).subs.length, 1);

      /* The older update fails after a newer one has already mounted and created its context. */
      const latestContext = {};
      await assert.rejects(
        instance.update({
          createContext: async () => {
            await instance.update({ createContext: () => latestContext });
            throw new Error("Older update failed");
          },
        }),
        /Older update failed/,
      );
      assert.equal(instance.context, latestContext);
      assert.equal((await server.dboBuilder.getPubSubManager()).subs.length, 1);
    } finally {
      await instance.destroy();
    }
    assert.equal(unmounts, 6);
  });
  await testTableConfigMigrations(parentDb);
  await test("tableConfig schema diffs accept unchanged quoted table names", async () => {
    const tableNames = ["schema_diff_plain", "SchemaDiffMixedCase", 'schema_diff"quoted'];
    const { tableQueries, tableDefs } = await getTableConfigSchemaQueries(
      {
        tableConfig: Object.fromEntries(tableNames.map((name) => [name, { columns: {} }])),
        tableConfigMigrations: undefined,
        fileTable: undefined,
        sqlFilePath: undefined,
        onLog: undefined,
      },
      { db: parentDb, asName },
    );
    await parentDb.tx(async (transaction) => {
      await transaction.none("CREATE SCHEMA table_config_schema_diff");
      await transaction.none("SET LOCAL search_path = table_config_schema_diff");
      await transaction.none(tableQueries.join("\n"));
      const schema = await transaction.any<SchemaInfo[number]>(`
        SELECT table_name, table_schema,
          format('%I.%I', table_schema, table_name) AS table_ident,
          NULL AS columns, NULL AS triggers, NULL AS constraints, NULL AS indexes
        FROM information_schema.tables
        WHERE table_schema = current_schema()
        ORDER BY table_name
      `);
      assert.deepEqual(schema.map((table) => table.table_name).sort(), tableNames.slice().sort());
      assert.deepEqual(
        getSchemaDiffQueries({
          oldSchema: schema,
          newSchema: schema,
          newSchemaTableDefinitions: tableDefs,
        }),
        [],
      );
      await transaction.none("DROP SCHEMA table_config_schema_diff CASCADE");
    });
  });
  await test("tableConfig checks enforce and infer row variants", async () => {
    const database = `table_check_${process.pid}_${Date.now()}`;
    await parentDb.none(`CREATE DATABASE ${asName(database)}`);
    const pgp = pgPromise();
    const dbConnection = {
      ...getConnectionDetails(parentDb),
      database,
      options: "-c lock_timeout=3000",
    };
    const db = pgp(dbConnection as unknown as Parameters<typeof pgp>[0]);
    const columns = {
      id: "BIGSERIAL PRIMARY KEY",
      state: "TEXT",
      size: "INT4",
      error: "TEXT",
      finished_at: "TIMESTAMPTZ",
      group_id: "INT REFERENCES backup_groups(id)",
      metadata: "TEXT",
    };
    const check: TableCheck = {
      $or: [
        { state: "loading", metadata: {} },
        {
          state: "finished",
          size: { $ne: null },
          error: { enum: [null] },
          finished_at: { $ne: null },
        },
        { state: "error", error: { $ne: null }, finished_at: { $ne: null } },
      ],
    };
    const metadataIndex = {
      columns: "lower(metadata) DESC",
      where: "metadata IS NOT NULL",
      concurrently: false,
    };
    const tableConfig: TableConfig = {
      backup_sources: {
        columns: { id: "INT PRIMARY KEY", group_id: "INT" },
        constraints: { source_group: "FOREIGN KEY (group_id) REFERENCES backup_groups(id)" },
      },
      synced_variants: {
        columns: { id: "SERIAL PRIMARY KEY", state: "TEXT", synced: "BIGINT NOT NULL" },
        syncConfig: { id_fields: ["id"], synced_field: "synced" },
        check: { $or: [{ state: "ready", synced: { $ne: null } }] },
      },
      backup_groups: { columns: { id: "INT PRIMARY KEY" } },
      backup_jobs: {
        columns: {
          id: "INT PRIMARY KEY",
          group_id: "INT REFERENCES backup_groups(id)",
          state: "TEXT",
        },
        check: { $or: [{ state: "queued", group_id: { $ne: null } }] },
      },
      backups: {
        columns,
        check,
        indexes: { backups_metadata_idx: metadataIndex },
      },
    };
    let instance: Awaited<ReturnType<Prostgles["init"]>> | undefined;
    const start = async () => {
      const prgl = new Prostgles({
        dbConnection: dbConnection as ProstglesInitOptions["dbConnection"],
        tableConfig,
        publish: [{ name: "BackupClientSchema", userTypes: ["user"], publish: "*" }],
        onReady: () => {},
      });
      instance = await initTestInstance(prgl);
      return prgl;
    };
    try {
      // tableConfig retains existing columns that are absent from its column definitions.
      await db.none("CREATE TABLE backups (unmanaged TEXT)");
      const prgl = await start();
      await db.none("INSERT INTO backup_groups VALUES (1)");
      /* Foreign keys to later table definitions are installed and enforced. */
      await db.none("INSERT INTO backup_sources VALUES (1, 1)");
      await assert.rejects(db.none("INSERT INTO backup_sources VALUES (2, 2)"), {
        code: "23503",
      });
      await db.none("INSERT INTO backup_jobs VALUES (1, 1, 'queued')");
      await assert.rejects(db.none("INSERT INTO backup_jobs VALUES (2, 2, 'queued')"), {
        code: "23503",
      });
      await assert.rejects(db.none("INSERT INTO backup_jobs VALUES (2, 1, 'invalid')"), {
        code: "23514",
      });
      const backups = prgl.dbo!.backups!;
      const checkColumns = backups.columns.map((c) => ({
        name: c.name,
        nullable: c.is_nullable,
        udt_name: c.udt_name,
      }));
      assert.deepEqual(
        getTableCheckConstraint("backups", getTableCheckBranches(check, checkColumns)),
        getTableCheckConstraint(
          "backups",
          getTableCheckBranches(check, checkColumns.slice().reverse()),
        ),
      );
      for (const invalid of [
        { $or: [] },
        { $or: [{ missing: "value" }] },
        { $or: [{ state: { enum: [] } }] },
        { $or: [{ state: { $ne: "loading" } }] },
        { $or: [{ $or: [{ state: "loading" }] }] },
        { $or: [{ state: { enum: ["loading"], $ne: null } }] },
        { $or: [{ state: 42 }] },
      ]) {
        assert.throws(() => getTableCheckBranches(invalid as unknown as TableCheck, checkColumns));
      }
      const loading = await backups.insert(
        { state: "loading", unmanaged: "kept", metadata: "upload" },
        { returning: "*" },
      );
      assert.equal(loading.size, null);
      assert.equal(loading.unmanaged, "kept");
      assert.equal(loading.metadata, "upload");
      await backups.insert({ state: "loading", metadata: null });
      assert.equal(typeof loading.id, "string");
      await backups.insert({ state: "finished", size: 42, finished_at: "2026-01-01" });
      await backups.insert({ state: "error", error: "failed", finished_at: "2026-01-01" });
      for (const row of [
        { state: null },
        { state: "unknown" },
        { state: "loading", size: 1 },
        { state: "loading", error: "failed" },
        { state: "loading", finished_at: "2026-01-01" },
        { state: "finished", finished_at: "2026-01-01" },
        { state: "finished", size: 1 },
        { state: "finished", size: 1, finished_at: "2026-01-01", error: "failed" },
        { state: "error", finished_at: "2026-01-01" },
        { state: "finished", size: 1, finished_at: "2026-01-01", metadata: "upload" },
      ]) {
        await assert.rejects(db.none(pgp.helpers.insert(row, undefined, "backups")), {
          code: "23514",
        });
      }
      await assert.rejects(
        db.none("UPDATE backups SET state = 'finished' WHERE state = 'loading'"),
        { code: "23514" },
      );
      const { tsSchema } = await backups.dboBuilder.getTsDefinitions();
      const syncedRow = await prgl.dbo!.synced_variants!.insert(
        { state: "ready" },
        { returning: "*" },
      );
      assert(Number(syncedRow.synced) > 0);
      checkGeneratedTypes(
        tsSchema,
        `
        import type { TableHandler } from "prostgles-types";
        declare const db: TableHandler<DBGeneratedSchema, "backups">;
        declare const client: TableHandler<BackupClientSchema, "backups">;
        declare const row: DBSchema["backups"];
        const syncedInput: DBSchemaForInsert["synced_variants"] = { state: "ready" };
        declare const syncedTable: TableHandler<DBGeneratedSchema, "synced_variants">;
        const checkSynced = async () => {
          const row = await syncedTable.insert(syncedInput, { returning: "*" });
          row.synced satisfies string;
          await syncedTable.insert({ state: "ready", synced: 123 });
          // @ts-expect-error Required check fields remain required.
          await syncedTable.insert({});
        };
        if (row.state === "loading") {
          row.size satisfies null;
          row.error satisfies null;
          row.finished_at satisfies null;
          row.id satisfies string;
          row.unmanaged satisfies string | null;
          row.metadata satisfies string | null;
          // @ts-expect-error explicitly unconstrained metadata is not forced to null
          row.metadata satisfies null;
          // @ts-expect-error unmanaged nullable columns are not forced to null
          row.unmanaged satisfies null;
        }
        const queries = async () => {
          const rows = [
            (await db.find())[0]!, (await db.findOne())!,
            (await db.find({}, { select: ["state", "size", "error", "finished_at"] }))[0]!,
            (await db.find({}, { select: { state: 1, size: 1, error: 1, finished_at: 1 } }))[0]!,
            (await db.find({}, { select: { id: 0 } }))[0]!,
            (await db.insert({ state: "loading" }, { returning: { state: 1, size: 1, error: 1, finished_at: 1 } }))!,
            (await db.update({}, { state: "loading" }, { multi: false, returning: { id: 0 } }))!,
            (await client.find())[0]!,
          ];
          for (const result of rows) {
            if (result.state === "finished") {
              result.size satisfies number;
              result.error satisfies null;
              result.finished_at satisfies string;
              // @ts-expect-error int4 is numeric
              result.size satisfies string;
            } else if (result.state === "error") {
              result.size satisfies null;
              result.error satisfies string;
            }
          }
          const explicit = await db.find({}, { select: { related: { $leftJoin: "backups", select: { state: 1, size: 1 } } } });
          const shorthand = await db.find({}, { select: { backups: { state: 1, size: 1 } } });
          const excluded = await db.find({}, { select: { backups: { id: 0 } } });
          for (const joined of [explicit[0]!.related[0]!, shorthand[0]!.backups[0]!, excluded[0]!.backups[0]!]) {
            if (joined.state === "finished") joined.size satisfies number;
          }
          // @ts-expect-error finished rows need size and finished_at
          await db.insert({ state: "finished" });
          // @ts-expect-error loading rows cannot have a size
          await client.insert({ state: "loading", size: 1 });
        };
        declare const finished: Extract<DBSchema["backups"], { state: "finished" }>;
        finished.metadata satisfies null;
      `,
      );
      const getCheck = () =>
        db.one(
          "SELECT oid FROM pg_constraint WHERE conrelid = 'backups'::regclass AND conname = 'prostgles_row_check'",
        );
      const originalCheck = await getCheck();
      const originalIndex = await db.one("SELECT 'backups_metadata_idx'::regclass::oid AS oid");
      await db.none("COMMENT ON INDEX backups_metadata_idx IS NULL");
      metadataIndex.concurrently = true;
      await instance!.destroy();
      instance = undefined;
      const restartedPrgl = await db.tx(async (reader) => {
        // Inspect an uncommented index while its live table is being read and written.
        await reader.any(
          "SELECT * FROM backups LEFT JOIN backup_groups ON group_id = backup_groups.id",
        );
        await reader.none("UPDATE backups SET metadata = metadata");
        return start();
      });
      assert.equal((await restartedPrgl.dboBuilder.getTsDefinitions()).tsSchema, tsSchema);
      assert.deepEqual(await getCheck(), originalCheck);
      assert.deepEqual(
        await db.one("SELECT 'backups_metadata_idx'::regclass::oid AS oid"),
        originalIndex,
      );
      assert.equal(
        await db.oneOrNone("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'prostgles_inspect_%'"),
        null,
      );
      const subscription = await instance!.db.backups!.subscribe!({}, {}, () => {});
      await subscription.unsubscribe();
      assert.deepEqual(await getCheck(), originalCheck);
      await instance!.destroy();
      instance = undefined;
      const unchangedPrgl = await start();
      assert.equal(unchangedPrgl.tableConfigurator!.prevInitQueryHistory, undefined);
      assert.equal((await unchangedPrgl.dboBuilder.getTsDefinitions()).tsSchema, tsSchema);
      await instance!.destroy();
      instance = undefined;
      tableConfig.backups = {
        columns,
        check: {
          $or: [
            ...check.$or,
            { state: { enum: ["queued", "err'or"] } },
            { state: "number", size: { enum: [0, 1] } },
          ],
        },
      };
      await start();
      await db.none("INSERT INTO backups(state) VALUES ('queued'), ($1)", ["err'or"]);
      await db.none("INSERT INTO backups(state, size) VALUES ('number', 0), ('number', 1)");
      await assert.rejects(db.none("INSERT INTO backups(state, size) VALUES ('number', 2)"), {
        code: "23514",
      });
      await assert.rejects(db.none("INSERT INTO backups(state) VALUES (NULL)"), { code: "23514" });
      await instance!.destroy();
      instance = undefined;
      tableConfig.backups = { columns };
      await start();
      await db.none("INSERT INTO backups(state, size) VALUES ('anything', 1)");
      assert.equal(
        await db.oneOrNone(
          "SELECT 1 FROM pg_constraint WHERE conrelid = 'backups'::regclass AND conname = 'prostgles_row_check'",
        ),
        null,
      );
    } finally {
      await instance?.destroy();
      await db.$pool.end();
      await parentDb.none(`DROP DATABASE ${asName(database)}`);
    }
  });

  await test("tableConfig applies defaults and NOT NULL after column renames", async () => {
    const database = `table_config_defaults_${process.pid}_${Date.now()}`;
    await parentDb.none(`CREATE DATABASE ${asName(database)}`);
    const pgp = pgPromise();
    const dbConnection = { ...getConnectionDetails(parentDb), database };
    const db = pgp(dbConnection as unknown as Parameters<typeof pgp>[0]);
    const columns = {
      id: "INTEGER PRIMARY KEY",
      filter: { jsonbSchema: { type: "unknown[]" as const }, defaultValue: [] },
      existing_default: "INTEGER NOT NULL DEFAULT 0",
      changed_default: "INTEGER NOT NULL DEFAULT 0",
      enabled: "BOOLEAN NOT NULL DEFAULT FALSE",
      label: "TEXT NOT NULL DEFAULT ''",
      converted: "INTEGER NOT NULL DEFAULT (1 + 1)",
      optional_filter: "JSONB DEFAULT '[]'::jsonb",
      no_default: "TEXT",
    };
    let instance: Awaited<ReturnType<Prostgles["init"]>> | undefined;
    try {
      await db.none(`
        CREATE TABLE windows (
          id INTEGER PRIMARY KEY, filter_old JSONB, existing_default INTEGER DEFAULT 0,
          changed_default INTEGER DEFAULT 1, enabled BOOLEAN, label TEXT, converted TEXT,
          optional_filter JSONB, no_default TEXT
        );
        INSERT INTO windows VALUES (1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
        INSERT INTO windows VALUES (2, '[1]', 3, 4, TRUE, 'kept', '5', NULL, NULL);
        CREATE TABLE schema_version (id NUMERIC PRIMARY KEY, table_config JSONB NOT NULL);
        INSERT INTO schema_version VALUES (1, '{}'::jsonb);
      `);
      const defaultRow = {
        id: 1,
        filter: [],
        existing_default: 0,
        changed_default: 0,
        enabled: false,
        label: "",
        converted: 2,
        optional_filter: null,
        no_default: null,
      };
      for (const restart of [false, true]) {
        const prgl = new Prostgles({
          dbConnection: dbConnection as ProstglesInitOptions["dbConnection"],
          tableConfig: { windows: { columns } },
          tableConfigMigrations: {
            version: 2,
            onMigrate: async ({ db }) => {
              await db.none("ALTER TABLE windows RENAME COLUMN filter_old TO filter");
            },
          },
          onReady: () => {},
        });
        instance = await initTestInstance(prgl);
        assert.deepEqual(await db.one("SELECT * FROM windows WHERE id = 1"), defaultRow);
        assert.deepEqual(await db.one("SELECT * FROM windows WHERE id = 2"), {
          id: 2,
          filter: [1],
          existing_default: 3,
          changed_default: 4,
          enabled: true,
          label: "kept",
          converted: 5,
          optional_filter: null,
          no_default: null,
        });
        if (restart) {
          assert.equal(prgl.tableConfigurator!.prevInitQueryHistory, undefined);
          assert.deepEqual(await db.one("INSERT INTO windows (id) VALUES (3) RETURNING *"), {
            ...defaultRow,
            id: 3,
            optional_filter: [],
          });
          await assert.rejects(db.none("INSERT INTO windows (id, filter) VALUES (4, NULL)"), {
            code: "23502",
          });
          columns.no_default = "TEXT NOT NULL";
          await assert.rejects(prgl.tableConfigurator!.init(), {
            code: "23502",
          });
          assert.equal(
            (await db.one("SELECT no_default FROM windows WHERE id = 1")).no_default,
            null,
          );
        }
        await instance.destroy();
        instance = undefined;
      }
    } finally {
      await instance?.destroy();
      await db.$pool.end();
      await parentDb.none(`DROP DATABASE ${asName(database)}`);
    }
  });

  await test("tableConfig JSONB checks survive PubSub initialization and upgrades", async () => {
    const database = `table_config_validation_${process.pid}_${Date.now()}`;
    await parentDb.none(`CREATE DATABASE ${asName(database)}`);
    const pgp = pgPromise();
    const dbConnection = { ...getConnectionDetails(parentDb), database, max: 1 };
    const db = pgp(dbConnection as unknown as Parameters<typeof pgp>[0]);
    let instance: Awaited<ReturnType<Prostgles["init"]>> | undefined;
    try {
      for (const scenario of [
        "missing versions",
        "older package version",
        "outdated version",
        "legacy versions",
      ]) {
        if (scenario === "older package version") {
          await db.none("UPDATE prostgles.versions SET version = '0.0.0'");
          /* Restore a legacy column that needs both nullability and its default updated. */
          await db.none(`ALTER TABLE jsonb_defaults
            ALTER COLUMN empty_array DROP NOT NULL,
            ALTER COLUMN empty_array DROP DEFAULT`);
        } else if (scenario === "outdated version") {
          await db.none("UPDATE prostgles.versions SET version = '0.0.0', schema_md5 = 'outdated'");
          await db.none(
            `UPDATE evolving_categories SET "display name" = 'Edited' WHERE id = 'existing'`,
          );
        } else if (scenario === "legacy versions") {
          await db.none("ALTER TABLE prostgles.versions DROP COLUMN schema_md5");
        }
        const prgl = new Prostgles({
          dbConnection: dbConnection as ProstglesInitOptions["dbConnection"],
          tableConfigMigrations: {
            version: 1,
            onMigrate: () => assert.fail("Fresh or unchanged versions must skip migrations"),
          },
          tableConfig: {
            validated: {
              columns: {
                id: "INTEGER PRIMARY KEY",
                value: { jsonbSchemaType: { enabled: { type: "boolean" } } },
              },
            },
            default_categories: {
              isLookupTable: { values: { "": {}, default: {} } },
            },
            evolving_categories: {
              isLookupTable: {
                values:
                  scenario === "missing versions" ?
                    { existing: {} }
                  : {
                      existing: { "display name": "Existing", description: "Existing category" },
                      added: { "display name": "Added", description: "Added category" },
                    },
              },
            },
            jsonb_defaults: {
              columns: {
                id: "SERIAL PRIMARY KEY",
                empty_array: { jsonbSchema: { type: "unknown[]" }, defaultValue: [] },
                serialized_array: { jsonbSchema: { type: "unknown[]" }, defaultValue: "[]" },
                items: {
                  jsonbSchema: { arrayOfType: { label: "string" } },
                  defaultValue: [{ label: "It's a default" }],
                },
                enabled: { jsonbSchema: { type: "boolean" }, defaultValue: false },
                count: { jsonbSchema: { type: "number" }, defaultValue: 0 },
                label: { jsonbSchema: { type: "string" }, defaultValue: '""' },
                empty_category: {
                  references: { tableName: "default_categories" },
                  defaultValue: "",
                },
                category: {
                  references: { tableName: "default_categories" },
                  defaultValue: "default",
                },
                evolving_category: {
                  references: { tableName: "evolving_categories" },
                  defaultValue: "existing",
                },
              },
            },
          },
          onReady: () => {},
        });
        instance = await initTestInstance(prgl);
        /* Lookup enrichment backfills existing rows and preserves references and later edits. */
        if (scenario !== "missing versions") {
          assert.deepEqual(await db.any("SELECT * FROM evolving_categories ORDER BY id"), [
            { id: "added", "display name": "Added", description: "Added category" },
            {
              id: "existing",
              "display name": scenario === "older package version" ? "Existing" : "Edited",
              description: "Existing category",
            },
          ]);
          const referencedCategory = await db.one(
            "SELECT evolving_category FROM jsonb_defaults LIMIT 1",
          );
          assert.equal(referencedCategory.evolving_category, "existing");
        }
        /* JSONB and reference defaults retain their values on fresh schemas and upgrades. */
        assert.deepEqual(
          await db.one(
            "INSERT INTO jsonb_defaults DEFAULT VALUES RETURNING empty_array, serialized_array, items, enabled, count, label, empty_category, category",
          ),
          {
            empty_array: [],
            serialized_array: [],
            items: [{ label: "It's a default" }],
            enabled: false,
            count: 0,
            label: "",
            empty_category: "",
            category: "default",
          },
          scenario,
        );
        const getChecks = () =>
          db.any(
            "SELECT oid, conname FROM pg_constraint WHERE conrelid = 'validated'::regclass AND contype = 'c'",
          );
        const checks = await getChecks();
        assert.equal(checks.length, 1, scenario);
        const invalidInsert = () =>
          db.none(`INSERT INTO validated VALUES (2, '{"enabled":"invalid"}')`);
        await assert.rejects(invalidInsert, { code: "P0001" });

        // A first subscription initializes PubSub after tableConfig has installed its CHECK.
        const subscription = await instance.db.validated!.subscribe!({}, {}, () => {});
        await subscription.unsubscribe();
        assert.equal(await getPubSubManagerInitQuery.call(prgl.dboBuilder), undefined, scenario);
        assert.deepEqual(await getChecks(), checks, scenario);
        await db.none("DELETE FROM validated");
        await db.none(`INSERT INTO validated VALUES (1, '{"enabled":true}')`);
        await assert.rejects(invalidInsert, { code: "P0001" });
        await assert.rejects(
          db.none(`UPDATE validated SET value = '{"enabled":"invalid"}' WHERE id = 1`),
          { code: "P0001" },
        );

        // LISTEN holds one connection; reuse the other after registration fails.
        const connection = await instance._db.one("SELECT pg_backend_pid() AS pid");
        await db.none(`ALTER TABLE prostgles.app_triggers ADD CONSTRAINT reject_subscription
          CHECK (condition <> '"id" = 2') NOT VALID`);
        try {
          await assert.rejects(() => instance!.db.validated!.subscribe!({ id: 2 }, {}, () => {}), {
            code: "23514",
            constraint: "reject_subscription",
          });
          assert.equal((await prgl.dboBuilder.getPubSubManager()).subs.length, 0);
          assert.deepEqual(await instance._db.one("SELECT pg_backend_pid() AS pid"), connection);
          assert.equal((await instance.db.validated!.findOne!({ id: 1 }))?.id, 1);
        } finally {
          await instance._db.none("ROLLBACK");
          await db.none("ALTER TABLE prostgles.app_triggers DROP CONSTRAINT reject_subscription");
        }
        await instance.destroy();
        instance = undefined;
      }
    } finally {
      await instance?.destroy();
      await db.$pool.end();
      await parentDb.none(`DROP DATABASE ${asName(database)}`);
    }
  });
};

const initTestInstance = (prgl: Prostgles) => prgl.init(() => {}, { type: "init" });
