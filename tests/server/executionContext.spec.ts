import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { as, ParameterizedQuery, PreparedStatement } from "pg-promise";
import { getRowLookupValue, ROW_ACTIONS_COLUMN } from "prostgles-types";
import {
  AUDIT_INVOCATION_JOIN_NAME,
  createProstgles,
  defineFunction,
  type ExecutionContext,
  type AuditTableRow,
  type InvocationAuditRow,
  type InitResult,
  type ProstglesInitOptions,
} from "prostgles-server";
import type { DB, DBorTx, DBHandlerServerInternal } from "prostgles-server/dist/Prostgles";
import { getConnectionDetails } from "prostgles-server/dist/DboBuilder/runSql/getAdminClient";
import { checkGeneratedTypes } from "./checkGeneratedTypes";

export const testExecutionContext = async (db: DB) => {
  await test("execution context follows functions, hooks and deferred transaction callbacks", async () => {
    const schema = `execution_${randomUUID().replaceAll("-", "")}`;
    const aliceId = randomUUID();
    const bobId = randomUUID();
    const records = "records";
    const documents = "documents";
    const events = "events";
    const noKey = "no_key";
    const auditTable = "execution_history";
    const invocationsTableName = "invocation_history";
    const readInvocations = (runId: string) =>
      db.any<InvocationAuditRow>(
        `SELECT * FROM ${schema}.${invocationsTableName} WHERE run_id = $1 ORDER BY id`,
        [runId],
      );
    const escapedFunctionName = "raw comment: */\r\n雪😀";
    const readHistory = () =>
      db.any<AuditTableRow>(`SELECT * FROM ${schema}.${auditTable} ORDER BY id`);
    const observed: { phase: string; execution: ExecutionContext }[] = [];
    const workflowStarted = createDeferred<ExecutionContext>();
    const finishWorkflow = createDeferred<void>();
    const nonAuditedWorkflowStarted = createDeferred<ExecutionContext>();
    const finishNonAuditedWorkflow = createDeferred<void>();
    let publishRawSQL = true;
    let publishRawSQLCalls = 0;
    let readExecution: () => ExecutionContext | undefined = () => undefined;
    let readOtherExecution: () => ExecutionContext | undefined = () => undefined;
    let transaction: DBHandlerServerInternal | undefined;
    let rawTransaction: DBorTx | undefined;
    let instance: Pick<InitResult, "destroy" | "getClientDBHandlers"> | undefined;
    let other: InitResult | undefined;
    const capture = async (phase: string) => {
      const execution = readExecution();
      assert(execution);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(readExecution(), execution);
      assert.equal(readOtherExecution(), undefined);
      observed.push({ phase, execution });
      return execution;
    };
    try {
      await db.none(`
        CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.${records} (tenant INTEGER, id INTEGER, slug TEXT UNIQUE, PRIMARY KEY (tenant, id));
        INSERT INTO ${schema}.${records} VALUES (1, 2, 'first'), (1, 3, 'second');
        CREATE TABLE ${schema}.${documents} (id JSONB, tags TEXT[], PRIMARY KEY (id, tags));
        INSERT INTO ${schema}.${documents} VALUES
          ('{"$ne":null}', '{}'), ('[1, {"nested":true}]', '{a,b}'),
          ('null', '{}'), ('"null"', '{}'), ('"text"', '{}');
        CREATE TABLE ${schema}.${events} (id SERIAL PRIMARY KEY, value TEXT);
        CREATE TABLE ${schema}.${noKey} (value TEXT);
        INSERT INTO ${schema}.${noKey} VALUES ('keyless'), ('first value'), ('second value');
      `);
      const options = {
        dbConnection: {
          ...getConnectionDetails(db),
          options: `-c search_path=${schema},public`,
        } as unknown as ProstglesInitOptions["dbConnection"],
        schemaFilter: { [schema]: 1 as const },
        transactions: true,
        publish: "*" as const,
        publishRawSQL: ({ user }: { user?: { id: string } }) => {
          publishRawSQLCalls++;
          return Promise.resolve(publishRawSQL && user?.id === aliceId);
        },
        auth: {
          getUser: () => undefined,
          findUser: () => ({ id: aliceId, type: "default" }),
        },
        onReady: () => {},
      };
      const modifiedTables: string[] = [];
      other = await createProstgles()({
        ...options,
        modifyClientSchema: (table) => {
          modifiedTables.push(table.name);
          if (table.name !== records) {
            return table;
          }
          const columns = table.columns
            .filter(({ name }) => name !== "tenant")
            .map((column) => (column.name === "slug" ? { ...column, is_pkey: true } : column));
          return { ...table, columns };
        },
        createContext: ({ getExecution }) => {
          readOtherExecution = getExecution;
          return undefined;
        },
        functions: {
          all: {
            userFilter: {},
            functions: {
              read: { run: () => readOtherExecution() },
              readKeys: defineFunction({
                inputSchema: { rows: { type: "RowLookup[]", table: documents } },
                run: (args) => args,
              }),
              readRecord: defineFunction({
                inputSchema: {
                  row: { type: "RowLookup", table: records },
                  value: { type: "ValueLookup", table: records, column: "id", optional: true },
                },
                run: (args) => args,
              }),
              workflow: {
                run: async () => {
                  const execution = readOtherExecution();
                  assert(execution);
                  nonAuditedWorkflowStarted.resolve(execution);
                  await finishNonAuditedWorkflow.promise;
                },
              },
            },
          },
        },
      });
      const nonAuditedClient = await other.getClientDBHandlers({ userId: aliceId }, undefined);
      assert.deepEqual(
        modifiedTables.sort(),
        [records, documents, events, noKey].sort(),
        "modifyClientSchema must run once per published table",
      );
      /* JSONB and array keys must be matched literally, even when they look like filters. */
      const readKeys = nonAuditedClient.clientMethods.readKeys!;
      const documentTable = nonAuditedClient.clientDb[documents]!;
      const documentColumns = await documentTable.getColumns!();
      const rows = [
        { id: { $ne: null }, tags: [] },
        { id: [1, { nested: true }], tags: ["a", "b"] },
        { id: null, tags: [] },
        { id: "null", tags: [] },
        { id: "text", tags: [] },
      ];
      const keys = rows.map((row) => getRowLookupValue(row, documentColumns));
      const inputRows = keys.map((key) => ({ ...key, extra: "passed through" }));
      assert.deepEqual(await readKeys.run({ rows: inputRows }), { rows: inputRows });
      await assert.rejects(readKeys.run({ rows: [{ id: { $ne: 1 }, tags: [] }] }), /existing row/);
      /* Ordinary equality filters keep accepting serialized JSON. */
      for (const filter of [
        { id: { $eq: "null" } },
        { "id.$eq": "null" },
        { id: { "=": "null" } },
      ]) {
        assert.deepEqual(await documentTable.find!(filter), [{ id: null, tags: [] }]);
      }
      /* A schema hook cannot substitute slug for tenant in the primary key. */
      const selectActions = { [ROW_ACTIONS_COLUMN]: 1 } as const;
      await assert.rejects(
        nonAuditedClient.clientMethods.readRecord!.run({ row: { id: 2, slug: "first" } }),
        /primary key/,
      );
      assert.deepEqual(
        await nonAuditedClient.clientDb[records]!.findOne!({}, { select: selectActions }),
        { [ROW_ACTIONS_COLUMN]: [] },
      );

      /* An optional lookup cannot make up for a masked or unfilterable required key. */
      await other.update({
        modifyClientSchema: undefined,
        publish: {
          [documents]: { select: { fields: "*", filterFields: ["id"] } },
          [records]: {
            select: [{ fields: ["id"] }, { fields: ["tenant"], forcedFilter: { id: 2 } }],
          },
        },
      });
      const restricted = await other.getClientDBHandlers({ userId: aliceId }, undefined);
      await assert.rejects(restricted.clientMethods.readKeys!.run({ rows: keys }), /primary key/);
      assert.deepEqual(
        await restricted.clientDb[records]!.find!(
          {},
          { select: { id: 1, ...selectActions }, orderBy: "id" },
        ),
        [
          { id: 2, [ROW_ACTIONS_COLUMN]: ["readRecord"] },
          { id: 3, [ROW_ACTIONS_COLUMN]: [] },
        ],
      );

      /* A running execution permits raw SQL when audit is disabled, but expires with its root. */
      const nonAuditedWorkflow = nonAuditedClient.clientMethods.workflow!.run();
      const nonAuditedExecution = await nonAuditedWorkflowStarted.promise;
      let nonAuditedProxy: typeof nonAuditedClient;
      try {
        nonAuditedProxy = await other.getClientDBHandlers(
          { userId: aliceId, runId: nonAuditedExecution.runId },
          { allowSql: true },
        );
        assert.equal(nonAuditedProxy.clientSchema.rawSQL, true);
        const callsBeforeQuery = publishRawSQLCalls;
        assert.deepEqual(
          await nonAuditedProxy.clientSql("SELECT 1 AS value", undefined, { returnType: "rows" }),
          [{ value: 1 }],
        );
        assert.equal(publishRawSQLCalls, callsBeforeQuery + 1);
      } finally {
        finishNonAuditedWorkflow.resolve();
        await nonAuditedWorkflow;
      }
      await assert.rejects(nonAuditedProxy.clientSql("SELECT 1"), /is not running/);
      const audit = {
        tableName: auditTable,
        tables: { [events]: 1, [noKey]: { idColumns: ["value"] } },
      } satisfies ProstglesInitOptions["audit"];
      const created = await createProstgles()<{ capture: typeof capture }>({
        ...options,
        audit: { ...audit, invocationsTableName },
        auth: {
          getUser: () => undefined,
          findUser: (filter) => ({
            id: "id" in filter && typeof filter.id === "string" ? filter.id : aliceId,
            type: "default",
          }),
        },
        createContext: ({ getExecution }) => {
          assert.equal(getExecution(), undefined);
          readExecution = getExecution;
          return { capture };
        },
        tableHooks: {
          [events]: {
            beforeEach: [
              {
                commands: { insert: 1, update: 1 },
                validate: async () => {
                  await capture("before");
                },
              },
            ],
            afterEach: [
              {
                commands: { insert: 1, update: 1, delete: 1 },
                validate: async ({ onCommit, onRollback, dbx, tx }) => {
                  await capture("each");
                  await dbx[noKey]!.insert({ value: "downstream" });
                  await tx.none(`INSERT INTO ${noKey} VALUES ('raw downstream')`);
                  onCommit(async ({ db }) => {
                    await capture("commit");
                    await db.none(`INSERT INTO ${noKey} VALUES ('raw onCommit')`);
                  });
                  onRollback(async () => {
                    await capture("rollback");
                  });
                },
              },
            ],
            afterAll: [
              {
                commands: { insert: 1, update: 1, delete: 1 },
                validate: async () => {
                  await capture("all");
                },
              },
            ],
            afterCommit: [
              {
                commands: { insert: 1, update: 1, delete: 1 },
                run: async () => {
                  await capture("afterCommit");
                },
              },
            ],
          },
          [noKey]: {
            afterEach: [
              {
                commands: { insert: 1 },
                validate: async () => {
                  await capture("noKey");
                },
              },
            ],
            onInsteadOfDelete: async ({ tx, filterOpts, returningQuery }) => {
              const execution = await capture("insteadOfDelete");
              assert.deepEqual(getTriggerInvocation(execution.invocations.at(-1)).rowParts, [
                filterOpts.filter,
              ]);
              return tx.any(`DELETE FROM ${noKey} ${filterOpts.where} ${returningQuery}`);
            },
          },
        },
        functions: {
          all: {
            userFilter: {},
            functions: {
              readExecution: defineFunction({ run: () => readExecution() }),
              readLookup: defineFunction({
                inputSchema: [
                  { lookup: { type: "ValueLookup", table: "pg_class", column: "relname" } },
                  { lookup: { type: "ValueLookup", table: records, column: "slug" } },
                  { lookup: { type: "ValueLookup", table: noKey, column: "value" } },
                  { lookup: "string" },
                  { row: { type: "RowLookup", table: records } },
                  { keylessRow: { type: "RowLookup", table: noKey } },
                  {
                    tenantRow: {
                      type: "RowLookup",
                      table: records,
                      filter: {
                        tenant: {
                          $prostglesContext: { objectName: "user", objectPropertyName: "tenant" },
                        },
                      },
                    },
                  },
                  { id: "number" },
                ],
                run: (args) => {
                  /* @ts-expect-error A call must match one complete variant. */
                  const mixed: typeof args = { lookup: "keyless", id: 1 };
                  void mixed;
                  return readExecution();
                },
              }),
              [escapedFunctionName]: defineFunction({
                unrestrictedDbAccess: true,
                run: async (_args, { db }) => {
                  await db.none(
                    `INSERT INTO ${noKey} VALUES ('escaped function name'); -- trailing comment`,
                  );
                  return readExecution();
                },
              }),
              workflow: defineFunction({
                unrestrictedDbAccess: true,
                run: async (_args, { dbo, user }) => {
                  const execution = readExecution();
                  assert(execution && instance);
                  await assert.rejects(
                    instance.getClientDBHandlers(
                      { userId: user.id, runId: execution.runId },
                      undefined,
                    ),
                    /existing execution context/,
                  );
                  return dbo.tx(async (tx) => {
                    await tx[noKey]!.insert!({ value: "parent write" });
                    workflowStarted.resolve(execution);
                    await finishWorkflow.promise;
                    throw new Error("parent transaction rollback");
                  });
                },
              }),
              child: defineFunction({
                unrestrictedDbAccess: true,
                run: async (_args, { dbo, db, sql, user }) => {
                  const execution = await capture("child");
                  if (!transaction) {
                    /* Raw pool queries must fail before bypassing execution attribution. */
                    const rawPool = db.$pool as typeof db.$pool & Pick<Pool, "query">;
                    assert.throws(
                      () => {
                        void rawPool.query("SELECT 1");
                      },
                      { message: "db.$pool.query() is not supported. Use db.query() instead." },
                    );
                    await assertAuditErrorPositions(db);
                    await dbo[noKey]!.insert!({ value: `child:${user.id}` });
                    await sql(`INSERT INTO ${noKey} VALUES ($1)`, [`raw child:${user.id}`]);
                    await db.none(`INSERT INTO ${noKey} VALUES ($1)`, [`raw db child:${user.id}`]);
                    await db.none(
                      new ParameterizedQuery({
                        text: `INSERT INTO ${noKey} VALUES ($1)`,
                        values: [`parameterized child:${user.id}`],
                      }),
                    );
                    const arrayResult = await sql(
                      `INSERT INTO ${noKey} VALUES ($1) RETURNING value`,
                      [`array child:${user.id}`],
                      { returnType: "arrayMode" },
                    );
                    assert.deepEqual(arrayResult.rows, [[`array child:${user.id}`]]);
                    await dbo.tx(async (_dbx, tx) => {
                      await tx.none(`INSERT INTO ${noKey} VALUES ($1)`, [
                        `raw tx child:${user.id}`,
                      ]);
                      await assert.rejects(
                        tx.tx(async (savepoint) => {
                          await savepoint.none(
                            `INSERT INTO ${noKey} VALUES ('rolled back raw child')`,
                          );
                          throw new Error("raw child rollback");
                        }),
                        /raw child rollback/,
                      );
                      await tx.none(`INSERT INTO ${noKey} VALUES ($1)`, [
                        `after savepoint:${user.id}`,
                      ]);
                    });
                    await assert.rejects(
                      db.none(
                        new PreparedStatement({
                          name: "audited-child",
                          text: `INSERT INTO ${noKey} VALUES ('unsupported prepared child')`,
                        }),
                      ),
                      /Named prepared statements/,
                    );
                    await assert.rejects(sql("SELECT 1", undefined, { returnType: "stream" }), {
                      message: /SQL streaming is not supported/,
                    });
                    const connection = await db.connect();
                    try {
                      assert.throws(() => {
                        void connection.client.query({
                          submit: () => assert.fail("Custom query executed"),
                        });
                      }, /custom query objects/);
                    } finally {
                      await connection.done();
                    }
                  }
                  return execution;
                },
              }),
              outer: defineFunction({
                inputSchema: {
                  rows: { type: "RowLookup[]", table: records },
                  slug: { type: "ValueLookup", table: records, column: "slug" },
                  values: { type: "ValueLookup[]", table: noKey, column: "value" },
                  fail: "boolean",
                },
                unrestrictedDbAccess: true,
                run: async (
                  { fail },
                  { dbo, db, user, clientReq, getClientDBHandlers, context },
                ) => {
                  const execution = await context.capture("outer");
                  assert.equal(execution.user, user);
                  assert.equal(execution.clientReq, clientReq);
                  const handlers = await getClientDBHandlers(undefined);
                  const child = (await handlers.clientMethods.child!.run()) as ExecutionContext;
                  assert.equal(child.runId, execution.runId);
                  assert.deepEqual(
                    child.invocations.map(
                      (invocation) => getFunctionInvocation(invocation).functionName,
                    ),
                    ["outer", "child"],
                  );
                  assert.equal(readExecution(), execution);
                  const otherHandlers = await other!.getClientDBHandlers(
                    { userId: aliceId },
                    undefined,
                  );
                  const otherExecution =
                    (await otherHandlers.clientMethods.read!.run()) as ExecutionContext;
                  assert.notEqual(otherExecution.runId, execution.runId);
                  const row = await (transaction ?? dbo)[events]!.insert!(
                    { value: user.id },
                    { returning: "*" },
                  );
                  await (rawTransaction ?? db).none(`INSERT INTO ${noKey} VALUES ($1)`, [
                    `raw after hooks:${user.id}`,
                  ]);
                  if (fail) throw new Error("execution failure");
                  return { execution, row };
                },
              }),
            },
          },
        },
      });
      instance = created;
      /* Queries outside an execution keep their error positions with audit enabled. */
      await assert.rejects(created.sql("SELECT missing_column"), {
        code: "42703",
        position: "8",
      });
      await assert.rejects(created.sql("SELECT 1 +"), { code: "42601", position: "11" });
      const dbo = created.db as unknown as DBHandlerServerInternal;
      const alice = await created.getClientDBHandlers({ userId: aliceId }, undefined);
      const bob = await created.getClientDBHandlers({ userId: bobId }, undefined);
      const wildcardHistory = bob.clientDb[invocationsTableName]!;
      assert.equal(wildcardHistory.insert, undefined);
      assert.equal(wildcardHistory.update, undefined);
      assert.equal(wildcardHistory.delete, undefined);
      /* The no_key lookup matches before the plain string, so the invocation includes its row reference. */
      const lookupExecution = (await alice.clientMethods.readLookup!.run({
        lookup: "keyless",
      })) as ExecutionContext;
      assert.deepEqual(getFunctionInvocation(lookupExecution.invocations[0]).relatedRecords, [
        { argName: "lookup", tableName: noKey, rowPart: { value: "keyless" } },
      ]);
      /* A read-only function leaves two events and no row history or input payload. */
      const lookupEvents = await readInvocations(lookupExecution.runId);
      assert.equal(await wildcardHistory.count!({ run_id: lookupExecution.runId }), 2);
      assert.deepEqual(
        lookupEvents.map(({ event }) => event),
        ["started", "succeeded"],
      );
      for (const { id, created_at, event: _event, ...metadata } of lookupEvents) {
        assert(id && created_at);
        assert.deepEqual(metadata, {
          run_id: lookupExecution.runId,
          invocation_id: lookupExecution.invocations[0]!.id,
          parent_invocation_id: null,
          name: "readLookup",
          initiated_by: aliceId,
          run_as: aliceId,
          job_id: null,
        });
      }
      assert.deepEqual(await readHistory(), []);
      for (const action of ["UPDATE", "DELETE FROM", "TRUNCATE"]) {
        const update = action === "UPDATE" ? " SET name = 'tampered'" : "";
        await assert.rejects(
          db.none(`${action} ${schema}.${invocationsTableName}${update}`),
          /Audit protection/,
        );
      }
      /* A unique column cannot substitute for the full primary key. */
      const recordKey = { tenant: 1, id: 2 };
      const rowExecution = (await alice.clientMethods.readLookup!.run({
        row: recordKey,
      })) as ExecutionContext;
      assert.deepEqual(getFunctionInvocation(rowExecution.invocations[0]).relatedRecords, [
        { argName: "row", tableName: records, rowPart: recordKey },
      ]);
      for (const row of [
        {},
        { id: 2 },
        { slug: "first" },
        { ...recordKey, id: { $ne: null } },
        { tenant: null, id: 2 },
        { tenant: 1, id: 99 },
      ]) {
        await assert.rejects(alice.clientMethods.readLookup!.run({ row }));
      }
      await assert.rejects(
        alice.clientMethods.readLookup!.run({ keylessRow: { value: "keyless" } }),
      );
      await assert.rejects(alice.clientMethods.readLookup!.run({ lookup: "keyless", id: 1 }));
      /* A missing user.tenant only prevents the tenant-scoped variant from matching. */
      await assert.doesNotReject(alice.clientMethods.readLookup!.run({ id: 2 }));
      await assert.rejects(
        alice.clientMethods.readLookup!.run({ tenantRow: recordKey }),
        /Context property "tenant" not found/,
      );
      /* Only the three calls that reached the function body started an invocation. */
      assert.equal(await wildcardHistory.count!({ name: "readLookup", event: "started" }), 3);
      /* The proxy commits its writes independently of the workflow's transaction. */
      const workflow = alice.clientMethods.workflow!.run();
      const parent = await Promise.race([
        workflowStarted.promise,
        workflow.then((): never => {
          throw new Error("Workflow finished before the proxy request");
        }),
      ]);
      const request = { userId: aliceId, runId: parent.runId };
      let proxy: typeof alice;
      try {
        assert.equal(readExecution(), undefined);
        await assert.rejects(created.getClientDBHandlers(request, undefined), /raw SQL/);
        await assert.rejects(created.getClientDBHandlers(request, { allowSql: true }), /raw SQL/);
        await assert.rejects(
          created.getClientDBHandlers({ ...request, userId: bobId }, undefined),
          /not available to this user/,
        );
        await assert.rejects(other.getClientDBHandlers(request, undefined), /is not running/);
        for (const runId of ["", randomUUID()]) {
          await assert.rejects(
            created.getClientDBHandlers({ ...request, runId }, undefined),
            /is not running/,
          );
        }

        proxy = await created.getClientDBHandlers(request, {
          tables: { [noKey]: { insert: true } },
          methods: { readExecution: true },
        });
        assert.equal(proxy.clientSchema.rawSQL, false);
        assert.throws(() => proxy.clientSql("SELECT 1"), /raw SQL/);
        assert.throws(() => proxy.clientMethods.outer!.run(), /PermissionScope/);
        const child = (await proxy.clientMethods.readExecution!.run()) as ExecutionContext;
        assert.equal(child.runId, parent.runId);
        assert.deepEqual(child.invocations.slice(0, -1), parent.invocations);
        assert.equal(getFunctionInvocation(child.invocations.at(-1)).functionName, "readExecution");

        await proxy.clientDb[noKey]!.insert!({ value: "proxy write" });
        await proxy.withClientDbTx((tx) => tx[noKey]!.insert!({ value: "proxy transaction" }));
        await created.db.tx((tx) =>
          proxy.getClientDbForTransaction(tx)[noKey]!.insert!({ value: "bound transaction" }),
        );

        /* A later permission grant cannot enable SQL on an attributed handler. */
        publishRawSQL = false;
        const noSql = await created.getClientDBHandlers(request, undefined);
        publishRawSQL = true;
        assert.throws(() => noSql.clientSql("SELECT 1"), /raw SQL/);
      } finally {
        finishWorkflow.resolve();
        await assert.rejects(workflow, /parent transaction rollback/);
      }

      const proxyHistory = await readHistory();
      assert.deepEqual(
        proxyHistory.map(({ new_row }) => new_row?.value),
        ["proxy write", "proxy transaction", "bound transaction"],
      );
      for (const entry of proxyHistory) {
        assert.deepEqual(entry.execution_context, {
          runId: parent.runId,
          initiatedBy: request.userId,
          invocations: [
            {
              type: "function",
              id: parent.invocations[0]!.id,
              functionName: "workflow",
              runAs: null,
            },
          ],
        });
        assert.equal(entry.actor?.id, request.userId);
      }
      await assert.rejects(created.getClientDBHandlers(request, undefined), /is not running/);
      await assert.rejects(proxy.clientDb[noKey]!.insert!({ value: "expired" }), /is not running/);
      await assert.rejects(proxy.clientMethods.readExecution!.run(), /is not running/);
      await assert.rejects(
        proxy.withClientDbTx(() => undefined),
        /is not running/,
      );
      const input = {
        rows: [recordKey, { tenant: 1, id: 3 }],
        slug: "second",
        values: ["first value", "second value"],
        fail: false,
      };
      await assert.rejects(
        alice.clientMethods.outer!.run({ ...input, rows: [recordKey, { id: 3 }] }),
        /primary key/,
      );
      const results = await Promise.all(
        [alice, bob].map(
          async (handlers) =>
            (await handlers.clientMethods.outer!.run(input)) as {
              execution: ExecutionContext;
              row: { id: number };
            },
        ),
      );
      assert.notEqual(results[0]!.execution.runId, results[1]!.execution.runId);
      assert.deepEqual(
        results.map(({ execution }) => execution.user!.id),
        [aliceId, bobId],
      );
      assert.equal(readExecution(), undefined);
      for (const { execution, row } of results) {
        /* Audit preserves invocation ancestry without request objects or lookup/row payloads. */
        const runHistory = (await readHistory()).filter(
          ({ execution_context }) => execution_context?.runId === execution.runId,
        );
        const outerInvocation = {
          type: "function",
          id: execution.invocations[0]!.id,
          functionName: "outer",
          runAs: null,
        };
        const root = { runId: execution.runId, initiatedBy: execution.user!.id };
        const parentWrite = runHistory.find(({ table_name }) => table_name === events);
        assert(parentWrite);
        assert.deepEqual(parentWrite.execution_context, {
          ...root,
          invocations: [outerInvocation],
        });
        const child = observed.find(
          (item) => item.phase === "child" && item.execution.runId === execution.runId,
        )!.execution;
        const calls = await readInvocations(execution.runId);
        assert.deepEqual(
          calls.map(({ name, event, parent_invocation_id }) => [name, event, parent_invocation_id]),
          [
            ["outer", "started", null],
            ["child", "started", outerInvocation.id],
            ["child", "succeeded", outerInvocation.id],
            ["outer", "succeeded", null],
          ],
        );
        /* A child write links to both calls. A direct parent write only links to the parent. */
        const changes = await created.db[auditTable]!.find!(
          { id: { $in: [runHistory[0]!.id, parentWrite.id] } },
          {
            orderBy: { id: 1 },
            select: {
              calls: {
                $leftJoin: [{ table: invocationsTableName, on: AUDIT_INVOCATION_JOIN_NAME }],
                filter: { event: "started" },
                orderBy: { id: 1 },
                select: { name: 1 },
              },
            },
          },
        );
        assert.deepEqual(changes, [
          { calls: [{ name: "outer" }, { name: "child" }] },
          { calls: [{ name: "outer" }] },
        ]);
        assert.deepEqual(runHistory[0]!.execution_context, {
          ...root,
          invocations: [
            outerInvocation,
            { type: "function", id: child.invocations[1]!.id, functionName: "child", runAs: null },
          ],
        });
        /* Raw writes keep the child ancestry across connections, query modes and savepoints. */
        for (const prefix of [
          "raw child",
          "raw db child",
          "parameterized child",
          "array child",
          "raw tx child",
          "after savepoint",
        ]) {
          assert.deepEqual(
            runHistory.find(({ new_row }) => new_row?.value === `${prefix}:${execution.user?.id}`)
              ?.execution_context,
            runHistory[0]!.execution_context,
          );
        }
        assert.deepEqual(
          runHistory.find(
            ({ new_row }) => new_row?.value === `raw after hooks:${execution.user?.id}`,
          )?.execution_context,
          { ...root, invocations: [outerInvocation] },
        );
        assert.deepEqual(getFunctionInvocation(execution.invocations[0]).relatedRecords, [
          { argName: "rows", tableName: records, rowPart: recordKey },
          { argName: "rows", tableName: records, rowPart: { tenant: 1, id: 3 } },
          { argName: "slug", tableName: records, rowPart: { slug: "second" } },
          { argName: "values", tableName: noKey, rowPart: { value: "first value" } },
          { argName: "values", tableName: noKey, rowPart: { value: "second value" } },
        ]);
        const hooks = observed.filter(
          (item) =>
            item.phase !== "noKey" &&
            item.execution.runId === execution.runId &&
            item.execution.invocations.at(-1)?.type === "trigger",
        );
        assert.deepEqual(
          hooks.map(({ phase }) => phase),
          ["before", "each", "all", "commit", "afterCommit"],
        );
        for (const hook of hooks) {
          assert.deepEqual(hook.execution.invocations.slice(0, -1), execution.invocations);
          assert.deepEqual(
            getTriggerInvocation(hook.execution.invocations.at(-1)).rowParts,
            hook.phase === "before" ?
              [{ value: execution.user!.id }]
            : [{ id: row.id, value: execution.user!.id }],
          );
        }
        assert.equal(hooks[1]!.execution, hooks[3]!.execution);
        for (const value of ["downstream", "raw downstream", "raw onCommit"]) {
          assert.deepEqual(
            runHistory.find(({ new_row }) => new_row?.value === value)?.execution_context,
            {
              ...root,
              invocations: [
                outerInvocation,
                {
                  type: "trigger",
                  id: hooks[1]!.execution.invocations.at(-1)!.id,
                  tableName: events,
                },
              ],
            },
          );
        }
        const nested = observed.find(
          (item) =>
            item.phase === "noKey" &&
            item.execution.invocations[1]?.id === hooks[1]!.execution.invocations[1]!.id,
        )!.execution;
        assert.deepEqual(
          nested.invocations.map(({ type }) => type),
          ["function", "trigger", "trigger"],
        );
        assert.deepEqual(nested.invocations.slice(0, -1), hooks[1]!.execution.invocations);
        assert.equal(getTriggerInvocation(nested.invocations[1]).tableName, events);
        const nestedTrigger = getTriggerInvocation(nested.invocations[2]);
        assert.equal(nestedTrigger.tableName, noKey);
        assert.deepEqual(nestedTrigger.rowParts, [{ value: "downstream" }]);
      }

      observed.length = 0;
      await dbo.tx!(async (tx, rawTx) => {
        transaction = tx;
        rawTransaction = rawTx;
        await rawTx.none(`INSERT INTO ${noKey} VALUES ('raw before invocation in transaction')`);
        await alice.clientMethods.outer!.run(input);
        assert.equal(readExecution(), undefined);
        assert(!observed.some(({ phase }) => phase === "afterCommit"));
        /* Raw SQL must not inherit the completed invocation's audit context. */
        await rawTx.none(`INSERT INTO ${noKey} (value) VALUES ($1)`, [
          "raw outside invocation in transaction",
        ]);
        await tx[noKey]!.insert({ value: "outside invocation in transaction" });
      });
      transaction = undefined;
      rawTransaction = undefined;
      const deferred = observed.find(({ phase }) => phase === "afterCommit")!.execution;
      assert.equal(getFunctionInvocation(deferred.invocations[0]).functionName, "outer");
      assert.equal(deferred.user!.id, aliceId);

      observed.length = 0;
      await assert.rejects(
        dbo.tx!(async (tx, rawTx) => {
          transaction = tx;
          rawTransaction = rawTx;
          await alice.clientMethods.outer!.run({ ...input, fail: true });
        }),
        /execution failure/,
      );
      transaction = undefined;
      rawTransaction = undefined;
      assert(!observed.some(({ phase }) => phase === "afterCommit" || phase === "commit"));
      const rolledBack = observed.find(({ phase }) => phase === "rollback")!.execution;
      assert.deepEqual(
        (await readInvocations(rolledBack.runId)).map(({ name, event }) => [name, event]),
        [
          ["outer", "started"],
          ["child", "started"],
          ["child", "succeeded"],
          ["outer", "failed"],
        ],
      );
      assert(
        !(await readHistory()).some(
          ({ execution_context }) => execution_context?.runId === rolledBack.runId,
        ),
      );
      assert.equal(getFunctionInvocation(rolledBack.invocations[0]).functionName, "outer");
      assert.equal(readExecution(), undefined);

      observed.length = 0;
      await bob.clientDb[events]!.update!({ id: results[0]!.row.id }, { value: "updated" });
      assert(observed.every(({ execution }) => execution.user?.id === bobId));
      assert(
        observed.every(({ execution }) =>
          execution.invocations.every(({ type }) => type === "trigger"),
        ),
      );
      assert.deepEqual(getTriggerInvocation(observed[0]!.execution.invocations[0]).rowParts, [
        { value: "updated" },
      ]);
      await bob.clientDb[events]!.delete!({ id: results[0]!.row.id });
      assert.deepEqual(getTriggerInvocation(observed.at(-1)!.execution.invocations[0]).rowParts, [
        { id: results[0]!.row.id, value: "updated" },
      ]);
      await created.db[noKey]!.insert!({ value: "no key" });
      await dbo.tx!(async (_tx, rawTx) => {
        await rawTx.none(
          new PreparedStatement({
            name: "outside-execution",
            text: `INSERT INTO ${noKey} VALUES ('named outside execution')`,
          }),
        );
      });
      const history = await readHistory();
      assert.equal(history.at(-1)!.execution_context, null);
      assert(!history.some(({ new_row }) => new_row?.value === "rolled back raw child"));
      assert(!history.some(({ new_row }) => new_row?.value === "unsupported prepared child"));
      for (const value of [
        "raw before invocation in transaction",
        "named outside execution",
        "outside invocation in transaction",
        "raw outside invocation in transaction",
      ]) {
        assert.equal(
          history.find(({ new_row }) => new_row?.value === value)?.execution_context,
          null,
        );
      }
      assert.deepEqual(getTriggerInvocation(observed.at(-1)!.execution.invocations[0]).rowParts, [
        { value: "no key" },
      ]);
      const deleteFilter = { value: { $in: ["no key", "downstream"] } };
      await created.db[noKey]!.delete!(deleteFilter);
      assert.equal(observed.at(-1)!.phase, "insteadOfDelete");
      assert.equal(readExecution(), undefined);
      /* Audit metadata must preserve the query prefix used to cancel a blocked query. */
      const tableLocked = createDeferred<void>();
      const releaseTable = db.tx(async (tx) => {
        await tx.none(`LOCK TABLE ${schema}.${noKey} IN ACCESS EXCLUSIVE MODE`);
        tableLocked.resolve();
        await tx.any("SELECT pg_sleep(1)");
      });
      await tableLocked.promise;
      try {
        await assert.rejects(
          created.db[noKey]!.find!({}, { abortSignal: AbortSignal.timeout(100) }),
          { message: /Query cancelled by abortSignal/ },
        );
      } finally {
        await releaseTable;
      }
      /* JSON metadata preserves arbitrary function names and follows trailing SQL comments. */
      const escapedExecution = (await alice.clientMethods[
        escapedFunctionName
      ]!.run()) as ExecutionContext;
      assert.deepEqual((await readHistory()).at(-1)!.execution_context, {
        runId: escapedExecution.runId,
        initiatedBy: aliceId,
        invocations: [
          {
            type: "function",
            id: escapedExecution.invocations[0]!.id,
            functionName: escapedFunctionName,
            runAs: null,
          },
        ],
      });
      const { unattributed } = await db.one<{ unattributed: boolean }>(
        `SELECT execution_context IS NULL AS unattributed FROM ${schema}.${auditTable} WHERE new_row->>'value' = 'named outside execution'`,
      );
      assert.equal(unattributed, true);
      /* Publishing an audited table does not grant access to invocation history. */
      await created.update({
        publish: [
          {
            name: "ReaderSchema",
            userTypes: ["default"],
            publish: { [events]: { select: "*" }, [records]: { select: { fields: ["id"] } } },
          },
          {
            name: "AuditorSchema",
            userTypes: ["admin"],
            publish: { [invocationsTableName]: { select: "*" } },
          },
        ],
      });
      checkGeneratedTypes(
        (await created.getTSSchema()).tsSchema,
        `
        /* @ts-expect-error Readers have no invocation history rule. */
        type HiddenCalls = ReaderSchema["${invocationsTableName}"];
        declare const calls: AuditorSchema["${invocationsTableName}"];
        const readOnly: never = calls.insertColumns;
        declare const read: GeneratedFunctionSchema["readLookup"];
        import type { JSONB } from "prostgles-types";
        type KeyOfTable<T extends string> = JSONB.GetSchemaTypeWithDBSchema<
          { type: "RowLookup"; table: T }, DBGeneratedSchema
        >;
        const key: KeyOfTable<"records"> = { tenant: 1, id: 2, slug: "first" };
        /* @ts-expect-error Generic row lookups also require the complete key. */
        const partial: KeyOfTable<"records"> = { id: 2 };
        /* @ts-expect-error An insert default does not make the key optional. */
        const missingId: KeyOfTable<"events"> = {};
        /* @ts-expect-error Keyless tables have no valid lookup value. */
        const keyless: KeyOfTable<"no_key"> = { value: "keyless" };
        read({ id: 1 });
        read({ lookup: "keyless" });
        read({ row: { tenant: 1, id: 2 } });
        /* @ts-expect-error Both columns of the primary key are required. */
        read({ row: { id: 2 } });
        read({ row: { tenant: 1, id: 2, slug: "first" } });
        /* @ts-expect-error A keyless table cannot be referenced by a row lookup. */
        read({ keylessRow: { value: "keyless" } });
        type LookupRows = Parameters<GeneratedFunctionSchema["outer"]>[0]["rows"];
        /* @ts-expect-error Every element must include the full primary key. */
        const incompleteRows: LookupRows = [{ tenant: 1, id: 2 }, { id: 3 }];
        const mixed = { id: 1, lookup: "keyless" };
        /* @ts-expect-error Mixing keys from different input variants is invalid. */
        read(mixed);
      `,
      );
      const denied = await created.getClientDBHandlers({ userId: aliceId }, undefined);
      assert.equal(denied.clientDb[invocationsTableName], undefined);
      /* Hiding tenant must not turn id into a single-column primary key. */
      const columns = await denied.clientDb[records]!.getColumns!();
      assert.throws(() => getRowLookupValue(recordKey, columns), /primary key/);
      await assert.rejects(denied.clientMethods.readLookup!.run({ row: { id: 2 } }));
      await assert.rejects(wildcardHistory.find!(), {
        message: /disallowed table/,
      });
      /* Switch invocation history at runtime, then disable it while retaining row auditing. */
      const newHistory = "new_history";
      await created.update({ audit: { ...audit, invocationsTableName: newHistory } });
      const updated = await created.getClientDBHandlers({ userId: aliceId }, undefined);
      await updated.clientMethods.readExecution!.run();
      assert.deepEqual(await readInvocations(lookupExecution.runId), lookupEvents);
      await created.update({ audit });
      const rowAuditOnly = await created.getClientDBHandlers({ userId: aliceId }, undefined);
      await rowAuditOnly.clientMethods.readExecution!.run();
      assert.deepEqual(await db.any(`SELECT event FROM ${schema}.${newHistory} ORDER BY id`), [
        { event: "started" },
        { event: "succeeded" },
      ]);
    } finally {
      await instance?.destroy();
      await other?.destroy();
      await db.none(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });
};

/* Audit comments preserve token and end-of-input error positions across query modes. */
const assertAuditErrorPositions = async (db: DB) => {
  for (const { text, position } of [
    { text: "SELECT missing_column, $1::text", position: "8" },
    { text: "SELECT '雪😀', $1::text +", position: undefined },
  ]) {
    const values = ["value"];
    const formattedQuery = as.format(text, values);
    await assert.rejects(db.any(formattedQuery), {
      position: position ?? String([...formattedQuery].length + 1),
    });
    await assert.rejects(db.any(new ParameterizedQuery({ text, values })), {
      position: position ?? String([...text].length + 1),
    });
  }
};

const getFunctionInvocation = (invocation: ExecutionContext["invocations"][number] | undefined) => {
  assert(invocation?.type === "function");
  return invocation;
};

const getTriggerInvocation = (invocation: ExecutionContext["invocations"][number] | undefined) => {
  assert(invocation?.type === "trigger");
  return invocation;
};

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};
