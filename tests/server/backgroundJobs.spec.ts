import type { EventTypes } from "prostgles-server/dist/Logging";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { checkGeneratedTypes } from "./checkGeneratedTypes";
import { test, type TestContext } from "node:test";
import pgPromise from "pg-promise";
import {
  fromEntries,
  getJobControls,
  isObject,
  isFunctionInputUnion,
  jobsTableIdColumn,
  ROW_ACTIONS_COLUMN,
  type JobValue,
  type JSONB,
  type JSONBObjectTypeIfDefined,
} from "prostgles-types";
import prostgles, {
  AUDIT_JOB_JOIN_NAME,
  AUDIT_ROW_JOIN_NAME,
  createJobDefiner,
  createJobControlFunctionDefiner,
  defineFunction,
  getJobTableActions,
  type AuditTableRow,
  type InvocationAuditRow,
  type DBOFullyTyped,
  type ExecutionContext,
  type InitResult,
  type JobDefinition,
  type JobRecord,
  type Jobs,
  type JobsConfig,
  type JobsOptions,
  type JobControlOperation,
  type ParamsSchema,
  type ProstglesInitOptions,
  type RowTrigger,
  type ServerFunctionDefinition,
} from "prostgles-server";
import { Prostgles, type DB } from "prostgles-server/dist/Prostgles";
import { createExecutionContext } from "prostgles-server/dist/ExecutionContext";
import type { JobInsertRecord } from "prostgles-server/dist/Jobs/JobTypes";
import type {
  DBHandlerServer,
  PublishFullyTyped,
} from "prostgles-server/dist/DBSchemaBuilder/DBSchemaBuilder";
import { getConnectionDetails } from "prostgles-server/dist/DboBuilder/runSql/getAdminClient";
import { parseCronSchedule } from "prostgles-server/dist/Jobs/cronSchedule";
import { claimJob } from "prostgles-server/dist/Jobs/claimJob";
import {
  maxJobLogEntries,
  maxJobLogMessageLength,
  runJob,
} from "prostgles-server/dist/Jobs/runJob";
import {
  pendingChildBatchSize,
  startPendingJobs,
} from "prostgles-server/dist/Jobs/startPendingJobs";
import type { TableHandler } from "prostgles-server/dist/DboBuilder/TableHandler/TableHandler";
import { createServerSideRequest } from "prostgles-server/dist/Auth/utils/serverSideRequest";
import type { AuthClientRequest } from "prostgles-server/dist/Auth/AuthTypes";
import { runClientRequest } from "prostgles-server/dist/runClientRequest";

export const testBackgroundJobs = async (parentDb: DB) => {
  await test("configured jobs", { timeout: 90_000 }, async (t) => {
    const database = `jobs_${randomUUID().replaceAll("-", "")}`;
    await parentDb.none(`CREATE DATABASE ${database}`);
    const pgp = pgPromise();
    const db = pgp({ ...getConnectionDetails(parentDb), database } as unknown as Parameters<
      typeof pgp
    >[0]);
    const aliceId = randomUUID();
    const bobId = randomUUID();
    const adminId = randomUUID();
    const table = "records";
    const queueName = `queue_${randomUUID().slice(0, 8)}` as const;
    const restrictedLookup: JSONB.RowLookup = {
      type: "RowLookup",
      table: queueName,
      filter: { cancel_requested: false },
    };
    const queue = `"${queueName}"`;
    let instance: InitResult<JobTestSchema> | undefined;
    let other: InitResult<JobTestSchema> | undefined;
    let rejectHook = false;
    let rejectSchedule = false;
    let jobFailure: unknown;
    let jobOutput: unknown;
    let rowSelectCount = 0;
    let rowMutationCount = 0;
    const controlCallbacks: ExecutionContext[] = [];
    const controlHooks: ExecutionContext[] = [];
    let preparationJobs: Jobs | undefined;
    const getExecution = () => {
      const execution = [instance, other]
        .map((worker) => {
          const handler = worker?.db[table] as unknown as TableHandler | undefined;
          return handler?.dboBuilder.prostgles.getExecution();
        })
        .find((execution) => execution);
      assert(execution);
      return execution;
    };
    const seen: {
      id: string;
      revision: number;
      attempt: number;
      reason: string;
      user?: string;
      params: unknown;
      execution: ExecutionContext;
    }[] = [];
    const blocked = new Set<string>();
    const released = new Set<string>();
    const enqueued = new Set<string>();
    const defineJob = createJobDefiner<JobTestSchema>();
    const controlDefinitions = {
      process: defineJob({
        type: "row",
        table,
        on: { insert: true, update: ["revision"] },
        jobIdColumn: "job_id",
        when: { enabled: true },
        params: { size: { jsonbSchema: { type: "number" }, default: 10 } },
        retry: { maxAttempts: 3, delayMs: 10, backoff: "exponential" },
        concurrency: 2,
        run: async ({
          row,
          run,
          checkpoint,
          progress,
          progressMessage,
          progressWithMessage,
          log,
          logProgress,
          warn,
          fail,
          params,
          user,
          signal,
        }) => {
          seen.push({
            id: run.id,
            revision: row.revision,
            attempt: run.attempt,
            reason: run.reason,
            user: user?.id,
            params,
            execution: getExecution(),
          });
          if (row.mode === "block") {
            blocked.add(run.id);
            while (!released.has(run.id)) {
              signal.throwIfAborted();
              await delay(10);
            }
          }
          if (row.mode === "permanent") fail("Permanent failure");
          if (row.mode === "error") throw jobFailure;
          if (row.mode === "retry-output" && run.attempt > 1) return { attempt: run.attempt };
          if (["output", "retry-output", "cancel-output"].includes(row.mode ?? "")) {
            if (row.mode === "cancel-output") await instance!.jobs.cancel(run.id);
            return jobOutput as JobValue | undefined;
          }
          if (row.mode === "retry") {
            await log("Starting");
            if (run.attempt === 1) {
              await warn("First attempt only");
              await checkpoint.set({ done: 1 });
              throw new Error("Transient failure");
            }
            assert.deepEqual(await checkpoint.get(), { done: 1 });
          }
          await checkpoint.set(null);
          assert.equal(await checkpoint.get(), null);
          if (row.mode === "logs") {
            await log(Array.from({ length: maxJobLogEntries + 1 }, (_, index) => String(index)));
            const running = await instance!.jobs.get(run.id);
            assert.equal(running?.logs?.length, maxJobLogEntries);
            assert.equal(withoutTimestamp(running.logs[0]), "1");
            await logProgress("Next\u0000step", { done: 1, total: 2 });
            await log("x".repeat(maxJobLogMessageLength + 1));
            await log([]);
            fail("After logging");
          }
          if (row.mode === "progress") {
            for (const [done, total] of [
              [-1, 1],
              [1, -1],
              [2, 1],
              [NaN, 1],
              [1, Infinity],
            ] as const) {
              await assert.rejects(progress(done, total), /Invalid job progress/);
            }
            await progressMessage("Preparing");
            await warn("Missing\u0000link");
            const initialProgress = (await instance!.jobs.get(run.id))!;
            assert.deepEqual(initialProgress.warnings, ["Missing\uFFFDlink"]);
            assert.equal(initialProgress.progress_message, "Preparing");
            assert.equal(initialProgress.progress_numeric, null);
            await progress(1, 2);
            assert.equal((await instance!.jobs.get(run.id))!.progress_message, "Preparing");
            await progressMessage(null);
            const numericProgress = (await instance!.jobs.get(run.id))!;
            assert.deepEqual(numericProgress.progress_numeric, { done: 1, total: 2 });
            assert.equal(numericProgress.progress_message, null);
            await warn("Unsupported format");
            await progressWithMessage(2, 2, "Complete");
            return;
          }
          await progress(0, 0);
          await progress(1, 1);
          if (row.mode === "retry") return { attempt: run.attempt, size: params.size };
        },
      }),
    };
    const definitions: JobsConfig<JobTestSchema> = controlDefinitions;
    const defineJobControl = createJobControlFunctionDefiner<JobTestSchema>()(controlDefinitions);
    const users = {
      isLookupTable: {
        values: {
          [aliceId]: { type: "member" },
          [bobId]: { type: "member" },
          [adminId]: { type: "admin" },
        },
      },
    };
    const auth = {
      getUser: () => undefined,
      findUser: (filter, dbo) => dbo.users!.findOne!(filter, { select: { id: 1, type: 1 } }),
    } satisfies NonNullable<ProstglesInitOptions["auth"]>;
    const executionErrors: EventTypes.ExecutionError[] = [];
    let pendingExecutionLog: Promise<void> | undefined;
    const options: ProstglesInitOptions<JobTestSchema> = {
      onLog: (event) => {
        if (event.type === "function" || event.type === "job") {
          executionErrors.push(event);
          return pendingExecutionLog;
        }
      },
      dbConnection: getConnectionDetails(db) as unknown as ProstglesInitOptions["dbConnection"],
      transactions: true,
      onReady: () => {},
      onQuery: (_error, { query }) => {
        if (query.trimStart().startsWith("SELECT") && query.includes('"records"')) rowSelectCount++;
      },
      jobs: { tableName: queueName, definitions },
      tableConfig: {
        users,
        [queueName]: { columns: { child_name: "TEXT", output: "JSONB" } },
        [table]: {
          columns: {
            id: "SERIAL PRIMARY KEY",
            revision: "INTEGER NOT NULL DEFAULT 1",
            enabled: "BOOLEAN NOT NULL DEFAULT TRUE",
            owner: `UUID NOT NULL DEFAULT '${aliceId}'`,
            mode: "TEXT",
            note: "TEXT",
            updated: "TIMESTAMPTZ DEFAULT now()",
            job_id: `UUID REFERENCES ${queue}(id) CHECK (note IS DISTINCT FROM 'reject job link' OR job_id IS NULL)`,
          },
        },
      },
      joins: [{ tables: [queueName, table], on: [{ user_id: "owner" }] }],
      auth,
      functions: {
        members: {
          userFilter: { id: aliceId },
          functions: {
            controlRecord: defineJobControl({
              jobName: "process",
              operation: ["startOrRetry", "rerun", "cancel"],
              run: async ({ operation, row, user, dbx, jobs }) => {
                preparationJobs = jobs;
                controlCallbacks.push(getExecution());
                if (row.owner !== user.id || !row.enabled || row.note === "deny control")
                  throw new Error("Control denied");
                if (operation !== "startOrRetry") return;
                await dbx.records.update({ id: row.id }, { revision: row.revision + 1 });
                if (row.note === "reject preparation") throw new Error("Preparation rejected");
              },
            }),
            controlWithParams: defineJobControl({
              jobName: "process",
              operation: ["startOrRetry", "rerun", "cancel"],
              allowParamOverrides: true,
              run: ({ params }) => assert.equal(params.size, 42),
            }),
            rerunRecord: defineJobControl({
              jobName: "process",
              operation: "rerun",
            }),
            cancelRecord: defineJobControl({
              jobName: "process",
              operation: "cancel",
            }),
            retryRecord: defineJobControl({
              jobName: "process",
              operation: ["startOrRetry"],
            }),
            rerunJob: defineFunction({
              inputSchema: {
                id: {
                  type: "ValueLookup",
                  table: queueName,
                  column: "id",
                  filter: {
                    $and: [
                      { status: "succeeded" },
                      {
                        $existsJoined: {
                          path: [{ table, on: [{ user_id: "owner" }] }],
                          filter: {
                            enabled: true,
                            owner: {
                              $prostglesContext: { objectName: "user", objectPropertyName: "id" },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
                size: { type: "number", optional: true },
              },
              run: ({ id, size }, { jobs, withClientDbTx }) =>
                withClientDbTx((dbx) =>
                  jobs.withTransaction(dbx).rerun(String(id), size === undefined ? {} : { size }),
                ),
            }),
            restrictedJob: defineFunction({
              inputSchema: {
                row: restrictedLookup,
                other: { type: "RowLookup", table: queueName },
              },
              run: () => undefined,
            }),
            lookupByJobName: defineFunction({
              inputSchema: {
                name: { type: "ValueLookup", table: queueName, column: "job_name" },
                row: { type: "RowLookup", table: queueName },
              },
              run: () => undefined,
            }),
            cancelJob: defineFunction({
              // Exercise the jobs API in unrestricted contexts as well as rerunJob's restricted context.
              unrestrictedDbAccess: true,
              inputSchema: {
                row: { type: "RowLookup", table: queueName, filter: { status: "running" } },
                optionalRow: { ...restrictedLookup, optional: true },
              },
              run: ({ row }, { jobs }) => jobs.cancel(String(row.id)),
            }),
          },
        },
      },
      publish: ({ user }) => {
        const rules: PublishFullyTyped<JobTestSchema> = {};
        rules[queueName] = {
          select: {
            fields: ["id", "job_name", "status"],
            filterFields: { cancel_requested: 0, output: 0, child_name: 0, job_name: 0 },
            forcedFilter:
              user?.type === "admin" ?
                {}
              : {
                  $or:
                    user?.id === aliceId ?
                      [{ job_name: "process" }, { job_name: "manual", user_id: aliceId }]
                    : [{ job_name: "forbidden" }],
                },
          },
        };
        rules[table] = {
          select: { fields: "*", forcedFilter: { owner: user?.id } },
          insert: { fields: "*", forcedData: { owner: user?.id } },
          update: { fields: ["revision", "note"], forcedFilter: { owner: user?.id } },
        };
        return rules;
      },
      tableHooks: {
        [table]: {
          afterEach: [
            {
              commands: { insert: 1, update: 1 },
              validate: async ({ row, dbx }) => {
                rowMutationCount++;
                const execution = getExecution();
                if (execution.invocations.some(({ type }) => type === "jobControl"))
                  controlHooks.push(execution);
                if (rejectHook) throw new Error("Reject row");
                const stored = (await dbx[table].findOne({ id: row.id }))!;
                assert.equal(row.job_id, stored.job_id);
                assert.equal(row.note, stored.note);
              },
            },
          ],
        },
      },
    };
    options.tableHooks![queueName] = {
      afterEach: [
        {
          commands: { insert: 1 },
          validate: ({ row }) => {
            if (rejectSchedule && row.job_name === "brokenSchedule")
              throw new Error("Schedule enqueue rejected");
            enqueued.add(row.id);
          },
        },
      ],
    };
    const records = async (filter = "TRUE", values: Record<string, unknown> = {}) =>
      db.any<JobRecord>(`SELECT * FROM ${queue} WHERE ${filter} ORDER BY created_at, id`, values);
    /* Step the real worker through the gap between success and child delivery. */
    const pauseJobWorker = async () => {
      const worker = (instance!.db[table] as unknown as TableHandler).dboBuilder.prostgles;
      await worker.jobs.stop();
      const runNext = async (name: string) => {
        const claimed = await claimJob(worker, name);
        assert(claimed, name);
        await runJob(worker, claimed, new AbortController(), () => false);
        return claimed;
      };
      const deliver = () => startPendingJobs(worker, 0, () => false);
      return { worker, runNext, deliver };
    };
    const setupJobTree = async (t: TestContext, extraJobs: JobsConfig<JobTestSchema>) => {
      t.after(async () => {
        await instance!.update({ jobs: options.jobs }, true);
      });
      const jobs = { tableName: queueName, definitions: { ...definitions, ...extraJobs } };
      await instance!.update({ jobs }, true);
      return pauseJobWorker();
    };
    const status = async (id: string, expected: string) => {
      await eventually(async () => (await instance!.jobs.get(id))?.status === expected);
      return (await instance!.jobs.get(id))!;
    };
    const insert = async (data: Partial<JobTestRow> = {}) => {
      const row = await instance!.db[table].insert({ ...data }, { returning: "*" });
      const job = (
        await records("target_row_pkey = ${targetRowPkey:json}", { targetRowPkey: { id: row.id } })
      )[0];
      assert.equal(row.job_id, job?.id ?? null);
      assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, job?.id ?? null);
      return { row, job: job! };
    };
    try {
      await t.test("validates jobs after onMount and again on refresh", async (t) => {
        const validationDatabase = `${database}_validation`;
        const invocationsTableName = "function_invocations";
        const documents = "job_validation_documents";
        await parentDb.none(`CREATE DATABASE ${validationDatabase}`);
        let contextsCreated = 0;
        const delegatedRuns = new Map<
          string,
          { runId: string; signal: AbortSignal; delegatedJobId: string }
        >();
        const validationJobs = {
          readDocument: createJobDefiner()({
            type: "row",
            table: documents,
            run: ({ row }) => Promise.resolve(row),
          }),
          retry: createJobDefiner()({
            type: "manual",
            retention: "forever",
            runAs: "user",
            retry: { maxAttempts: 2, delayMs: 0 },
            run: ({ run }) => {
              if (run.reason !== "retry") {
                throw new Error("First attempt failed");
              }
              return Promise.resolve();
            },
          }),
          delegate: createJobDefiner()({
            type: "manual",
            retention: "forever",
            runAs: { userId: bobId },
            run: async ({ run, signal, user, dbo }) => {
              const execution = prgl.getExecution();
              assert(execution);
              assert.equal(user?.id, bobId);
              assert.equal(execution.user?.id, user.id);
              assert(dbo.job_validation_setup!.insert);
              const { jobId: delegatedJobId } = await prgl.jobs.api.start("retry");
              delegatedRuns.set(run.id, { runId: execution.runId, signal, delegatedJobId });
              await eventually(() => released.has(run.id));
            },
          }),
          process: createJobDefiner()({
            type: "row",
            table: "job_validation_target",
            on: { insert: true, update: { "*": 1 } },
            jobIdColumn: "job_id",
            when: { id: { $gt: 0 } },
            retry: { maxAttempts: 2, delayMs: 0 },
            run: async ({ dbo, run }) => {
              await dbo.job_validation_setup!.insert!({ job_id: run.id });
              return run.id;
            },
          }),
        };
        const prgl: Prostgles = new Prostgles({
          dbConnection: {
            ...getConnectionDetails(db),
            database: validationDatabase,
          } as unknown as ProstglesInitOptions["dbConnection"],
          onReady: () => {},
          audit: {
            tableName: "job_validation_audit",
            invocationsTableName,
            tables: { job_validation_setup: 1, job_validation_queue: 1 },
          },
          auth,
          publish: ({ user }) => {
            const execution = prgl.getExecution();
            if (execution?.job?.name === "delegate") {
              assert.equal(execution.user?.id, user?.id);
            }
            return {
              [invocationsTableName]: {
                select: user && { fields: "*", forcedFilter: { initiated_by: user.id } },
              },
              job_validation_target: { select: "*", insert: "*" },
              job_validation_setup: { select: "*", insert: user?.id === bobId && "*" },
              job_validation_queue: {
                select: { fields: "*", forcedFilter: { user_id: user?.id } },
              },
            };
          },
          tableConfig: {
            users,
            [documents]: { columns: { id: "JSONB PRIMARY KEY" } },
            job_validation_setup: {
              columns: { id: "serial PRIMARY KEY", job_id: "UUID" },
              constraints: {
                setup_job: "FOREIGN KEY (job_id) REFERENCES job_validation_queue(id)",
              },
              onMount: async ({ _db }) => {
                await _db.none(
                  `CREATE TABLE job_validation_target (
                    id serial PRIMARY KEY,
                    job_id UUID REFERENCES job_validation_queue(id),
                    other_job_id UUID REFERENCES job_validation_queue(id)
                  )`,
                );
              },
            },
          },
          jobs: {
            tableName: "job_validation_queue",
            definitions: validationJobs,
          },
          functions: {
            workers: {
              userFilter: { id: bobId },
              functions: {
                failBeforeWrite: defineFunction({
                  run: () => {
                    throw new Error("Failed before writing");
                  },
                }),
              },
            },
            members: {
              userFilter: { id: aliceId },
              functions: {
                control: createJobControlFunctionDefiner()(validationJobs)({
                  jobName: "process",
                  operation: "startOrRetry",
                  run: async ({ dbx }) => {
                    await dbx.job_validation_setup!.insert!({});
                  },
                }),
              },
            },
          },
          createContext: ({ dbo }) => {
            assert(dbo.job_validation_target);
            contextsCreated++;
          },
        });
        let result: Awaited<ReturnType<typeof prgl.init>> | undefined;
        try {
          result = await prgl.init(() => {}, { type: "init" });
          assert.equal(contextsCreated, 1);
          const initialized = result;
          await t.test("row jobs preserve JSONB key types from start to execution", async () => {
            await initialized.sql(`INSERT INTO ${documents} VALUES ('"123"'), ('123'), ('null')`);
            for (const id of ["123", null]) {
              const row = { id };
              const { jobId } = await initialized.jobs.start("readDocument", {}, { row });
              await eventually(async () => !!(await initialized.jobs.get(jobId))?.finished_at);
              const job = await initialized.jobs.get(jobId);
              assert.equal(job?.status, "succeeded");
              assert.deepEqual(job.target_row_pkey, row);
              assert.deepEqual(job.output, row);
            }
          });
          const invocations = initialized.db[invocationsTableName]!;
          /* Rejected updates must leave the published control usable by the next client. */
          const liveFunctions = prgl.opts.functions!;
          const members = liveFunctions.members!;
          const publishedControl = members.functions.control!;
          const updateControl = (control: ServerFunctionDefinition) =>
            initialized.update({
              functions: { members: { ...members, functions: { control } } },
            });
          await assert.rejects(
            updateControl({
              ...publishedControl,
              jobControl: { ...publishedControl.jobControl!, operation: ["startOrRetry"] },
            }),
            /Job control input must match/,
          );
          const { inputSchema } = publishedControl;
          assert(inputSchema && !isFunctionInputUnion(inputSchema));
          const jobIdLookup = {
            type: "ValueLookup",
            table: "job_validation_queue",
            column: jobsTableIdColumn,
          } satisfies JSONB.ValueLookup;
          await assert.rejects(
            updateControl({
              ...publishedControl,
              inputSchema: { ...inputSchema, jobId: jobIdLookup },
            }),
            /exactly one of row or jobId/,
          );
          await assert.rejects(
            updateControl({
              ...publishedControl,
              inputSchema: [
                inputSchema,
                { jobId: jobIdLookup },
                { jobId: { ...jobIdLookup, filter: { status: "failed" } } },
              ],
            }),
            /Conflicting job control lookups for jobId/,
          );
          const manual = createJobControlFunctionDefiner()(validationJobs)({
            jobName: "retry",
            operation: "cancel",
          });
          await assert.rejects(
            updateControl({
              ...manual,
              inputSchema: { jobId: { ...jobIdLookup, table: "job_validation_target" } },
            }),
            /Job control lookup must reference job_validation_queue.id/,
          );
          await assert.rejects(initialized.update({ jobs: undefined }), /Unknown job: process/);
          assert.equal(prgl.opts.functions, liveFunctions);
          await t.test(
            "audit links job executions in both directions and applies job visibility",
            async () => {
              const alice = await initialized.getClientDBHandlers({ userId: aliceId }, undefined);
              const { job_id: jobId } = await alice.clientDb.job_validation_target!.insert!(
                { id: 1 },
                { returning: "*" },
              );
              assert(typeof jobId === "string");
              await eventually(
                async () => (await initialized.jobs.get(jobId))?.status === "succeeded",
              );
              const audit = prgl.resolvedAuditConfig;
              assert(audit);
              const jobSelect = {
                job: {
                  $leftJoin: [{ table: prgl.jobs.tableName, on: AUDIT_JOB_JOIN_NAME }],
                  select: { id: 1 as const },
                },
              };
              const bob = await initialized.getClientDBHandlers({ userId: bobId }, undefined);
              assert.equal(await invocations.count!(), 0);
              const sourceFilter = { table_name: "job_validation_setup" };
              const aliceHistory = alice.clientDb[audit.tableName]!;
              assert.deepEqual(await aliceHistory.find!(sourceFilter, { select: jobSelect }), [
                { job: [{ id: jobId }] },
              ]);
              assert.deepEqual(
                await bob.clientDb[audit.tableName]!.find!(sourceFilter, { select: jobSelect }),
                [{ job: [] }],
              );
              const reverseJoin = (on: string) => ({
                $leftJoin: [{ table: audit.tableName, on }],
                select: { table_name: 1 as const },
                limit: 1,
              });
              const joined = await alice.clientDb.job_validation_queue!.findOne!(
                { id: jobId },
                {
                  select: {
                    execution: reverseJoin(AUDIT_JOB_JOIN_NAME),
                    changes: reverseJoin(AUDIT_ROW_JOIN_NAME),
                  },
                },
              );
              assert.deepEqual(joined, {
                execution: [sourceFilter],
                changes: [{ table_name: prgl.jobs.tableName }],
              });
              /* Only explicit job IDs identify workers; invocation IDs are not job references. */
              for (const { id, contextJobId, invocationId, expectedJobs } of [
                { id: -1, contextJobId: undefined, invocationId: jobId, expectedJobs: [] },
                { id: -2, contextJobId: "invalid-id", invocationId: jobId, expectedJobs: [] },
                {
                  id: -3,
                  contextJobId: jobId.replaceAll("-", ""),
                  invocationId: randomUUID(),
                  expectedJobs: [{ id: jobId }],
                },
              ]) {
                await prgl.runWithExecution(
                  {
                    runId: randomUUID(),
                    initiatedBy: null,
                    job: contextJobId ? { id: contextJobId, name: "process" } : undefined,
                    user: undefined,
                    clientReq: undefined,
                    invocations: [
                      {
                        type: "function",
                        id: invocationId,
                        functionName: "process",
                        runAs: null,
                        relatedRecords: [],
                      },
                    ],
                  },
                  () => initialized.db.job_validation_setup!.insert!({ id }),
                );
                assert.deepEqual(
                  await aliceHistory.findOne!(
                    { ...sourceFilter, new_id: { id } },
                    { select: jobSelect },
                  ),
                  { job: expectedJobs },
                );
              }
              /* Preparation and worker writes both link to the job returned by the control. */
              await initialized.sql("INSERT INTO job_validation_target (id) VALUES (2)");
              const controlledId = (await alice.clientMethods.control!.run({ row: { id: 2 } })) as {
                jobId: string;
              };
              const controlled = { id: controlledId.jobId, name: "process" };
              await eventually(
                async () => (await initialized.jobs.get(controlled.id))?.status === "succeeded",
              );
              const controlledWrites = await aliceHistory.find!(
                { ...sourceFilter, "execution_context->job": controlled },
                { select: jobSelect },
              );
              assert.deepEqual(controlledWrites, [
                { job: [{ id: controlled.id }] },
                { job: [{ id: controlled.id }] },
              ]);
              assert.equal(await bob.clientDb[invocationsTableName]!.count!(), 0);
              assert.equal(
                await alice.clientDb[invocationsTableName]!.count!({ name: "control" }),
                2,
              );
            },
          );
          await t.test("job control succeeds when logging its outcome fails", async (t) => {
            const alice = await initialized.getClientDBHandlers({ userId: aliceId }, undefined);
            await initialized.sql("INSERT INTO job_validation_target (id) VALUES (3)");
            await initialized.sql(
              `ALTER TABLE ${invocationsTableName} ADD CONSTRAINT reject_success CHECK (event <> 'succeeded') NOT VALID`,
            );
            try {
              const errors = t.mock.method(console, "error");
              const result = await alice.clientMethods.control!.run({ row: { id: 3 } });
              assert(isObject(result) && typeof result.jobId === "string");
              const { jobId } = result;
              await eventually(async () => !!(await initialized.jobs.get(jobId))?.finished_at);
              const job = await initialized.jobs.get(jobId);
              assert.equal(job?.status, "succeeded");
              assert.equal(job.attempts, 1);
              assert.equal(job.output, jobId);
              assert.equal(await invocations.count!({ job_id: jobId }), 0);
              assert.equal(errors.mock.callCount(), 1);
            } finally {
              await initialized.sql(
                `ALTER TABLE ${invocationsTableName} DROP CONSTRAINT reject_success`,
              );
            }
          });
          await t.test("an explicit job user preserves a system initiator", async () => {
            const { jobId } = await prgl.runWithExecution(createExecutionContext(undefined), () =>
              initialized.jobs.start("retry", {}, { userId: bobId }),
            );
            const job = await initialized.jobs.get(jobId);
            assert.equal(job?.user_id, bobId);
            assert.equal(job.initiated_by, null);
          });
          await t.test("runAs isolates permissions and preserves the initiator", async () => {
            for (const userId of [aliceId, undefined]) {
              const { jobId } = await initialized.jobs.start("delegate", {}, { userId });
              await eventually(() => delegatedRuns.has(jobId));
              const { runId, signal, delegatedJobId } = delegatedRuns.get(jobId)!;
              const request = { userId: bobId, runId };
              const expectedStatus = userId ? "succeeded" : "cancelled";
              try {
                const { clientDb, clientMethods } = await initialized.getClientDBHandlers(
                  request,
                  undefined,
                );
                await assert.rejects(
                  initialized.getClientDBHandlers({ userId: aliceId, runId }, undefined),
                  /not available to this user/,
                );
                await assert.rejects(clientMethods.failBeforeWrite!.run(), /Failed before writing/);
                await clientDb.job_validation_setup!.insert!({ job_id: jobId });
                const history = await initialized._db.one<AuditTableRow>(
                  `SELECT * FROM job_validation_audit
                   WHERE table_name = 'job_validation_setup' AND new_row->>'job_id' = $1`,
                  [jobId],
                );
                assert.equal(history.actor?.id, bobId);
                assert.deepEqual(history.execution_context, {
                  runId,
                  initiatedBy: userId ?? null,
                  job: { id: jobId, name: "delegate" },
                  invocations: [
                    { type: "function", id: jobId, functionName: "delegate", runAs: bobId },
                  ],
                });
                if (userId) {
                  released.add(jobId);
                  await eventually(
                    async () => (await initialized.jobs.get(jobId))?.status === "succeeded",
                  );
                } else {
                  await initialized.jobs.cancel(jobId);
                  await eventually(() => signal.aborted);
                }
                await assert.rejects(clientDb.job_validation_setup!.find!(), /is not running/);
                await assert.rejects(
                  initialized.getClientDBHandlers(request, undefined),
                  /is not running/,
                );
              } finally {
                released.add(jobId);
              }
              await eventually(
                async () => (await initialized.jobs.get(jobId))?.status === expectedStatus,
              );
              assert.equal((await initialized.jobs.get(jobId))?.user_id, userId ?? null);
              await eventually(
                async () => (await initialized.jobs.get(delegatedJobId))?.status === "succeeded",
              );
              const child = await initialized.jobs.get(delegatedJobId);
              assert.equal(child?.user_id, bobId);
              assert.equal(child.parent_job_id, jobId);
              assert.equal(child.run_as, bobId);
              assert.equal(child.initiated_by, userId ?? null);
              assert.equal(child.attempts, 2);
              assert.equal(await invocations.count!({ job_id: delegatedJobId }), 0);

              /* Only the published function inside the job appears in invocation history. */
              const calls = await initialized._db.any<InvocationAuditRow>(
                "SELECT * FROM $1:name WHERE job_id = $2 ORDER BY id",
                [invocationsTableName, jobId],
              );
              assert.deepEqual(
                calls.map(({ event }) => event),
                ["started", "failed"],
              );
              for (const call of calls) {
                assert.equal(call.name, "failBeforeWrite");
                assert.equal(call.run_id, runId);
                assert.equal(call.parent_invocation_id, null);
                assert.equal(call.initiated_by, userId ?? null);
                assert.equal(call.run_as, bobId);
              }
            }
          });
          const rerunControl = createJobControlFunctionDefiner()(validationJobs)({
            jobName: "process",
            operation: "rerun",
          });
          rerunControl.jobControl.operation satisfies "rerun";
          const filteredRerun = {
            ...rerunControl,
            inputSchema: {
              row: { ...rerunControl.inputSchema.row, filter: { other_job_id: null } },
            },
          } satisfies ServerFunctionDefinition;
          const customControl = defineFunction({
            ...filteredRerun,
            run: ({ row }) => Number(row.id),
          });
          const actions = getJobTableActions({
            jobs: prgl.opts.jobs,
            functions: {
              members: { ...members, functions: { rerun: filteredRerun, customControl } },
            },
          });
          await assert.rejects(
            initialized.update({ functions: actions }),
            /Joining job_validation_queue to job_validation_target is disallowed or missing/,
          );
          prgl.opts.joins = "inferred";
          await prgl.refreshDBO();
          assert.equal(contextsCreated, 2);
          await t.test(
            "row job actions use the current link without enabling transactions",
            async () => {
              await initialized.update({ functions: actions });
              try {
                await assert.rejects(
                  initialized.update({
                    jobs: {
                      ...prgl.opts.jobs,
                      definitions: {
                        ...validationJobs,
                        process: { ...validationJobs.process, jobIdColumn: "other_job_id" },
                      },
                    },
                  }),
                  /lookup must match job_validation_target.other_job_id/,
                );
                const alice = await initialized.getClientDBHandlers({ userId: aliceId }, undefined);
                const { job_id: jobId } = await alice.clientDb.job_validation_target!.insert!(
                  { id: 4 },
                  { returning: "*" },
                );
                assert(typeof jobId === "string");
                await eventually(
                  async () => (await initialized.jobs.get(jobId))?.status === "succeeded",
                );
                const getActions = () =>
                  alice.clientDb.job_validation_queue!.findOne!(
                    { id: jobId },
                    { select: { [ROW_ACTIONS_COLUMN]: 1 } },
                  );
                assert.deepEqual(await getActions(), { [ROW_ACTIONS_COLUMN]: ["rerun"] });
                /* A replacement handler accepting only a row must not advertise a jobId input. */
                const custom = alice.clientMethods.customControl!;
                assert.deepEqual(custom.inputSchema, filteredRerun.inputSchema);
                assert.equal(await custom.run({ row: { id: 4 } }), 4);
                const rerun = alice.clientMethods.rerun!;
                const next = await rerun.run({ jobId });
                assert(isObject(next) && typeof next.jobId === "string");
                assert.notEqual(next.jobId, jobId);
                const nextJobId = next.jobId;
                await eventually(
                  async () => (await initialized.jobs.get(nextJobId))?.status === "succeeded",
                );
                const getTarget = () => alice.clientDb.job_validation_target!.findOne!({ id: 4 });
                assert.equal((await getTarget())?.job_id, nextJobId);
                assert.deepEqual(await getActions(), { [ROW_ACTIONS_COLUMN]: [] });
                await assert.rejects(rerun.run({ jobId }), /does not reference an existing row/);
                /* A link can also change between input validation and the row lock. */
                const rerunAs = (userId: string) =>
                  prgl.runWithExecution(
                    createExecutionContext(undefined, { id: userId, type: "member" }),
                    () =>
                      initialized.jobs.control("process", { rowJobId: jobId, operation: "rerun" }),
                  );
                await assert.rejects(rerunAs(aliceId), /Job row changed/);
                await assert.rejects(rerunAs(bobId), /Job is unavailable or not readable/);

                /* A second row matching the lookup cannot make the actual target eligible. */
                await initialized._db.none(
                  `UPDATE job_validation_target SET other_job_id = $1 WHERE id = 4;
                   INSERT INTO job_validation_target (id, job_id) VALUES (5, $2)`,
                  [jobId, nextJobId],
                );
                await assert.rejects(
                  rerun.run({ jobId: nextJobId }),
                  /Job row is no longer readable/,
                );
                await initialized._db.none(
                  `DELETE FROM job_validation_target WHERE id = 5;
                   UPDATE job_validation_target SET other_job_id = NULL WHERE id = 4`,
                );

                /* Revoke access to the run while the control waits for the source row. */
                const { denied } = await initialized._db.tx(async (gate) => {
                  await gate.one("SELECT id FROM job_validation_target WHERE id = 4 FOR UPDATE");
                  const denied = assert.rejects(
                    rerun.run({ jobId: nextJobId }),
                    /Job is unavailable or not readable/,
                  );
                  await waitForControlClaims(gate, 1, "job_validation_target");
                  await gate.none("UPDATE job_validation_queue SET user_id = $1 WHERE id = $2", [
                    bobId,
                    nextJobId,
                  ]);
                  return { denied };
                });
                await denied;
                assert.equal((await getTarget())?.job_id, nextJobId);
              } finally {
                await initialized.update({ functions: liveFunctions });
              }
            },
          );
          const definition = prgl.opts.jobs!.definitions.process!;
          assert(definition.type === "row" && definition.on);
          definition.on.update = { missing: 0 };
          await assert.rejects(prgl.refreshDBO(), /Invalid on\.update for process.*missing/s);
          delete definition.on.update;
          const configuredJobs = prgl.opts.jobs!.definitions;
          configuredJobs.otherTable = {
            type: "row",
            table: "job_validation_setup",
            run: () => Promise.resolve(),
          };
          configuredJobs.manual = {
            type: "manual",
            retention: "forever",
            run: () => Promise.resolve(),
          };
          for (const parentName of ["missing", "otherTable", "manual"]) {
            definition.on.after = { [parentName]: "success" };
            await assert.rejects(prgl.refreshDBO(), /on\.after/);
          }
          definition.on.after = { process: "success" };
          await assert.rejects(prgl.refreshDBO(), /cycle/);
          configuredJobs.followUp = {
            type: "row",
            table: definition.table,
            on: { after: { process: "success" } },
            run: async () => {},
          };
          definition.on.after = { followUp: "treeSettled" };
          await assert.rejects(prgl.refreshDBO(), /cycle/);
          delete definition.on.after;
          delete configuredJobs.followUp;
          delete configuredJobs.otherTable;
          delete configuredJobs.manual;
          for (const maxStalledCount of [-1, 1.5, NaN, Infinity, 2_147_483_648]) {
            definition.retry = { maxAttempts: 1, maxStalledCount };
            await assert.rejects(prgl.refreshDBO(), /Invalid job definition: process/);
          }
          delete definition.retry;
          assert.equal(contextsCreated, 2);
          const control = publishedControl.jobControl!;
          control.jobName = "missing";
          await assert.rejects(prgl.refreshDBO(), /Unknown job: missing/);
          control.jobName = "process";
          /* @ts-expect-error Untyped configurations must also reject empty input unions. */
          publishedControl.inputSchema = [];
          await assert.rejects(prgl.refreshDBO(), /control.*at least one input variant/);
          publishedControl.inputSchema = inputSchema;
          inputSchema.operation = { enum: ["startOrRetry"] };
          await assert.rejects(prgl.refreshDBO(), /Job control input must match/);
          delete inputSchema.operation;
          inputSchema.row = { type: "RowLookup", table: "missing" };
          await assert.rejects(
            prgl.refreshDBO(),
            /Job control lookup must reference job_validation_target/,
          );
          inputSchema.row = { type: "RowLookup", table: "job_validation_target" };
          assert.equal(contextsCreated, 2);
          await result.sql(
            "ALTER TABLE job_validation_target DROP CONSTRAINT job_validation_target_job_id_fkey",
          );
          await assert.rejects(prgl.refreshDBO(), /foreign key to job_validation_queue.id/);
          await result.sql("ALTER TABLE job_validation_target DROP COLUMN job_id");
          await assert.rejects(prgl.refreshDBO(), /Invalid jobIdColumn for process/);
          assert.equal(contextsCreated, 2);
          await result.sql("DROP TABLE job_validation_target");
          await assert.rejects(prgl.refreshDBO(), /Invalid row trigger for process/);
          assert(!prgl.dboBuilder.dboMap.has("job_validation_target"));
          assert.equal(contextsCreated, 2);
        } finally {
          await result?.destroy();
          await parentDb.none(`DROP DATABASE ${validationDatabase} WITH (FORCE)`);
        }
      });
      instance = await prostgles<JobTestSchema>(options);
      assert.equal(instance.getSchema().find(({ name }) => name === queueName)?.schema, "public");
      assert((await instance.getTSSchema()).tsSchema.includes(queueName));
      await t.test("types enforce params, rows and standalone job context", () => {
        type JobSchema = {
          records: {
            columns: { id: number; revision: number; job_id: string | null };
          };
          other: { columns: { name: string } };
        };
        const checkActions = async (dbo: DBOFullyTyped<JobSchema>) => {
          const rows = await dbo.records.find({}, { select: { id: 1, [ROW_ACTIONS_COLUMN]: 1 } });
          rows[0]![ROW_ACTIONS_COLUMN] satisfies string[];
          // @ts-expect-error the projection excludes revision
          rows[0]!.revision;
          const projected = await dbo.records.find({}, { select: [ROW_ACTIONS_COLUMN] });
          projected[0]![ROW_ACTIONS_COLUMN] satisfies string[];
        };
        const checkProgress = (job: JobRecord) => {
          job.progress_message satisfies string | null;
          job.logs satisfies (string | null)[] | null;
          job.warnings satisfies (string | null)[] | null;
          job.progress_numeric satisfies { done: number; total: number } | null;
          job.output satisfies JobValue;
          if (job.status !== "succeeded") job.output satisfies null;
          // @ts-expect-error numeric progress requires a total
          const missingTotal: NonNullable<JobRecord["progress_numeric"]> = { done: 1 };
          // @ts-expect-error progress values must be numbers
          const textDone: NonNullable<JobRecord["progress_numeric"]> = { done: "1", total: 1 };
          void [missingTotal, textDone];
        };
        const defineJob = createJobDefiner<JobSchema>();
        const invalidTrigger: RowTrigger<JobSchema, "records"> = {
          type: "row",
          table: "records",
          /* @ts-expect-error update filters only accept columns of the trigger table */
          on: { update: { name: 0 } },
          // @ts-expect-error unknown job ID column
          jobIdColumn: "missing",
        };
        const definitions = {
          process: defineJob({
            type: "row",
            table: "records",
            on: { insert: true, update: ["revision"] },
            jobIdColumn: "job_id",
            params: {
              limit: { jsonbSchema: { type: "number" }, default: 10 },
              note: { jsonbSchema: { type: "string" }, optional: true },
            },
            run: async ({ row, params, dbo }) => {
              row.revision satisfies number;
              params.limit satisfies number;
              params.note satisfies string | undefined;
              await dbo.other.find();
              // @ts-expect-error unknown row column
              void row.name;
              // @ts-expect-error unknown parameter
              void params.typo;
              return { revision: row.revision };
            },
          }),
          scheduled: defineJob({
            type: "schedule",
            cron: "0 * * * *",
            retention: { succeeded: "forever" },
            run: ({ row }) => {
              row satisfies undefined;
              return Promise.resolve();
            },
          }),
          manual: defineJob({
            type: "manual",
            retention: "forever",
            params: { size: { jsonbSchema: { type: "number" }, default: 10 } },
            run: ({ row, params }) => {
              row satisfies undefined;
              params.size satisfies number;
              /* @ts-expect-error Manual jobs have no source row. */
              void row.id;
              /* @ts-expect-error Unknown manual job parameter. */
              void params.missing;
              return Promise.resolve();
            },
          }),
        };
        definitions.scheduled.cron satisfies string;
        const defineControl = createJobControlFunctionDefiner<JobSchema>()(definitions);
        const manualControl = defineControl({
          jobName: "manual",
          operation: "startOrRetry",
          run: ({ row, params, job, dbx }) => {
            row satisfies undefined;
            params.size satisfies number;
            job satisfies JobRecord | undefined;
            dbx.records satisfies DBHandlerServer<JobSchema>["records"];
            /* @ts-expect-error Unknown manual control parameter. */
            void params.missing;
          },
        });
        manualControl.jobControl.operation satisfies "startOrRetry";
        const manualInput: JSONBObjectTypeIfDefined<typeof manualControl.inputSchema> = {};
        const providedParams: JSONBObjectTypeIfDefined<typeof manualControl.inputSchema> = {
          params: { size: 2 },
        };
        const invalidParams: JSONBObjectTypeIfDefined<typeof manualControl.inputSchema> = {
          /* @ts-expect-error Manual controls preserve parameter input types. */
          params: { size: "bad" },
        };
        const rerunControl = defineControl({ jobName: "manual", operation: "rerun" });
        /* @ts-expect-error Rerunning a manual job requires its ID. */
        const missingJobId: JSONBObjectTypeIfDefined<typeof rerunControl.inputSchema> = {};
        const combinedControl = defineControl({
          jobName: "process",
          operation: ["startOrRetry", "cancel"],
          allowParamOverrides: true,
          run: ({ operation, row, dbx, params }) => {
            operation satisfies "startOrRetry" | "cancel";
            params.limit satisfies number;
            params.note satisfies string | undefined;
            row.revision satisfies number;
            dbx.records satisfies DBHandlerServer<JobSchema>["records"];
          },
        });
        combinedControl.jobControl.operation satisfies readonly ["startOrRetry", "cancel"];
        type RowControlInput = JSONBObjectTypeIfDefined<typeof combinedControl.inputSchema>;
        const combinedInput: RowControlInput = {
          operation: "cancel",
          row: { id: 1 },
        };
        const rowStart: RowControlInput = {
          operation: "startOrRetry",
          row: { id: 1 },
          params: { limit: 5 },
        };
        /* @ts-expect-error Only starts and reruns accept parameter overrides. */
        const invalidRowCancel: RowControlInput = { ...combinedInput, params: { limit: 2 } };
        const invalidOperation: RowControlInput = {
          /* @ts-expect-error Only the declared operations can be requested. */
          operation: "rerun",
          row: { id: 1 },
        };
        const combinedManual = defineControl({
          jobName: "manual",
          operation: ["startOrRetry", "rerun", "cancel"],
          run: ({ operation, params }) => {
            operation satisfies JobControlOperation;
            params.size satisfies number;
          },
        });
        const manualStart: JSONBObjectTypeIfDefined<typeof combinedManual.inputSchema> = {
          operation: "startOrRetry",
          params: { size: 2 },
        };
        /* @ts-expect-error The combined control still requires a job ID for reruns. */
        const manualRerun: JSONBObjectTypeIfDefined<typeof combinedManual.inputSchema> = {
          operation: "rerun",
        };
        /* @ts-expect-error The combined control still requires a job ID for cancellation. */
        const manualCancel: JSONBObjectTypeIfDefined<typeof combinedManual.inputSchema> = {
          operation: "cancel",
        };
        /* @ts-expect-error Cancellation has no parameter overrides. */
        const invalidCancelParams: JSONBObjectTypeIfDefined<typeof combinedManual.inputSchema> = {
          operation: "cancel",
          jobId: "id",
          params: { size: 2 },
        };
        void [
          combinedInput,
          rowStart,
          invalidRowCancel,
          invalidOperation,
          manualStart,
          manualRerun,
          manualCancel,
          invalidCancelParams,
        ];
        const checkManualControl = (jobs: Jobs) =>
          jobs.control<JobSchema>("manual", {
            operation: "startOrRetry",
            run: ({ job, dbx }) => {
              job satisfies JobRecord | undefined;
              dbx.records satisfies DBOFullyTyped<JobSchema>["records"];
            },
          });
        void [manualInput, providedParams, invalidParams, missingJobId, checkManualControl];
        const invalidControl = () =>
          defineControl({
            /* @ts-expect-error Scheduled jobs cannot use the control definer. */
            jobName: "scheduled",
            operation: "startOrRetry",
          });
        void invalidControl;
        const manual = {
          type: "manual",
          retention: "forever",
          run: async () => {},
        } satisfies JobDefinition;
        /* @ts-expect-error Only row jobs can reject conflicts, even with the default table type. */
        ({ ...manual, onConflict: "reject" }) satisfies JobDefinition;
        const { retention: _manualRetention, ...manualWithoutRetention } = definitions.manual;
        /* @ts-expect-error Manual jobs require explicit retention. */
        defineJob(manualWithoutRetention);
        const { retention: _retention, ...scheduleWithoutRetention } = definitions.scheduled;
        /* @ts-expect-error Scheduled jobs require explicit retention. */
        defineJob(scheduleWithoutRetention);
        /* @ts-expect-error Inline scheduled definitions also require retention. */
        const missingRetention: JobsConfig<JobSchema> = { scheduled: scheduleWithoutRetention };
        const { cron: _cron, ...scheduleWithoutCron } = definitions.scheduled;
        /* @ts-expect-error Scheduled jobs require a cron expression in JobsConfig. */
        ({ scheduled: scheduleWithoutCron }) satisfies JobsConfig<JobSchema>;
        const options: JobsOptions<JobSchema> = { definitions };
        const invalid: ParamsSchema = {
          // @ts-expect-error required parameters need a default
          required: { jsonbSchema: { type: "string" } },
        };
        void [checkActions, checkProgress, options, invalid, invalidTrigger, missingRetention];
      });
      await t.test("row and job commit together; rollback and hooks remove the job", async () => {
        const before = (await records()).length;
        await assert.rejects(
          instance!.db.tx(async (tx) => {
            const row = await tx[table].insert({}, { returning: "*" });
            const linked = (await tx[table].findOne({ id: row.id }))!;
            assert(linked.job_id);
            assert.equal(row.job_id, linked.job_id);
            assert(await tx[queueName]!.findOne({ id: linked.job_id }));
            const rerun = await instance!.jobs.withTransaction(tx).rerun(linked.job_id);
            assert.equal((await tx[table].findOne({ id: row.id }))!.job_id, rerun.jobId);
            assert(await tx[queueName]!.findOne({ id: rerun.jobId }));
            assert.equal((await records()).length, before);
            await delay(350);
            assert.equal(seen.length, 0);
            throw new Error("Rollback");
          }),
        );
        rejectHook = true;
        await assert.rejects(insert());
        rejectHook = false;
        await assert.rejects(insert({ note: "reject job link" }));
        assert.equal(await instance!.db[table].count({ note: "reject job link" }), 0);
        assert.equal((await records()).length, before);
        assert(instance!.db[queueName]);
        await instance!.db.tx(async (tx) => assert.equal(await tx[queueName]!.count(), before));
      });
      await t.test("plain returning selections add no reads for linked jobs", async () => {
        await assert.rejects(
          instance!.db.tx(async (tx) => {
            const rows = [{ note: "linked" }, { note: "ignored", enabled: false }];
            const before = rowSelectCount;
            await tx[table].insertMany(rows);
            const readsWithoutReturning = rowSelectCount - before;
            const beforeReturning = rowSelectCount;
            const returned = await tx[table].insertMany(rows, { returning: "*" });
            assert.equal(rowSelectCount - beforeReturning, readsWithoutReturning);
            assert(returned[0]!.job_id);
            assert.equal(returned[1]!.job_id, null);
            const beforeProjection = rowSelectCount;
            const projected = await tx[table].insertMany(rows, {
              returning: { job_id: 1, note: 1 },
            });
            assert.equal(rowSelectCount - beforeProjection, readsWithoutReturning);
            assert(projected[0]!.job_id);
            assert.deepEqual(projected, [
              { job_id: projected[0]!.job_id, note: "linked" },
              { job_id: null, note: "ignored" },
            ]);
            throw new Error("Rollback returning test");
          }),
          { message: "Rollback returning test" },
        );
      });
      await t.test(
        "filters and real value changes, including bulk updates and changed primary keys",
        async () => {
          const ignored = await insert({ enabled: false });
          assert.equal(ignored.job, undefined);
          const { row, job } = await insert();
          await status(job.id, "succeeded");
          await instance!.db[table].update({ id: row.id }, { revision: 1, note: "metadata" });
          assert.equal((await records()).length, 1);
          /* Keep the changed primary key outside the serial sequence used by later inserts. */
          const changedKey = { id: -row.id };
          const returned = await instance!.db[table].update(
            { id: row.id },
            { ...changedKey, revision: 2 },
            { returning: { job_id: 1, linkedJob: { $upper: ["job_id"] } }, multi: false },
          );
          const updated = (await records())[1]!;
          assert.deepEqual(returned, { job_id: updated.id, linkedJob: updated.id.toUpperCase() });
          assert.deepEqual(updated.target_row_pkey, changedKey);
          assert.equal((await instance!.db[table].findOne(changedKey))!.job_id, updated.id);
          await status(updated.id, "succeeded");
          await instance!.db[table].updateBatch([[changedKey, { revision: 3 }]]);
          assert.equal((await records()).length, 3);
          await status((await records())[2]!.id, "succeeded");
        },
      );
      await t.test("heartbeats and repeated cancellation avoid redundant writes", async (t) => {
        const { job } = await insert({ mode: "block" });
        await eventually(() => blocked.has(job.id));
        const readLease = async () => (await instance!.jobs.get(job.id))?.locked_until;
        const initialLease = await readLease();
        assert(initialLease);
        await delay(500);
        assert.deepEqual(await readLease(), initialLease);

        /* A second pool checkout can leave the renewal queued until after expiry. */
        const heartbeatTasks: (pgPromise.ITaskContext | undefined)[] = [];
        const trackHeartbeat = ({ values, ctx }: pgPromise.IEventContext) => {
          if (isObject(values) && values.jobId === job.id && values.leaseToken) {
            heartbeatTasks.push(ctx);
          }
        };
        t.mock.method(instance!._db.$config.options, "query", trackHeartbeat, {});

        /* Bring renewal forward without waiting for a third of the lease. */
        await db.none(
          `UPDATE ${queue} SET locked_until = clock_timestamp() + interval '15 seconds' WHERE id = \${id}`,
          { id: job.id },
        );
        await eventually(async () => {
          const renewed = await readLease();
          return !!renewed && new Date(renewed) > new Date(initialLease);
        });
        assert(
          heartbeatTasks.some((task, index) => task && task === heartbeatTasks[index + 1]),
          "The lease check and renewal must share one pool checkout",
        );

        await instance!.db.tx(async (dbx, tx) => {
          const jobs = instance!.jobs.withTransaction(dbx);
          const rowVersion = () =>
            tx.one<{ ctid: string }>(`SELECT ctid FROM ${queue} WHERE id = \${id}`, { id: job.id });
          await jobs.cancel(job.id);
          const cancelled = await rowVersion();
          await jobs.cancel(job.id);
          assert.deepEqual(await rowVersion(), cancelled);
        });
        await status(job.id, "cancelled");
      });
      await t.test("on.update distinguishes every update from changed fields", async (t) => {
        const watch = (on: RowTrigger<JobTestSchema, typeof table>["on"]) =>
          defineJob({ type: "row", table, on, run: async () => {} });
        const watchers = {
          always: watch({ update: true }),
          changed: watch({ update: "*" }),
          exceptNote: watch({ update: { note: 0 } }),
          noteOnly: watch({ update: { note: 1 } }),
        };
        const { runNext } = await setupJobTree(t, watchers);
        const check = async (changes: Partial<JobTestRow>, expected: (keyof typeof watchers)[]) => {
          const { row } = await insert({ enabled: false });
          await instance!.db.records.update({ id: row.id }, changes);
          const jobs = await records("target_row_pkey = ${target:json}", {
            target: { id: row.id },
          });
          assert.deepEqual(jobs.map((job) => job.job_name).sort(), expected);
          for (const name of expected) {
            await runNext(name);
          }
        };
        await check({ revision: 1 }, ["always"]);
        await check({ note: "edited" }, ["always", "changed", "noteOnly"]);
        await check({ revision: 2 }, ["always", "changed", "exceptNote"]);
      });
      await t.test(
        "conflict updates and upsert respect row job commands and changed columns",
        async () => {
          const processJob = controlDefinitions.process;
          const originalOn = processJob.on;
          assert(originalOn);
          try {
            for (const command of ["insert", "update"] as const) {
              processJob.on =
                command === "insert" ? { insert: true } : { update: originalOn.update };
              await instance!.update(
                {
                  jobs: { tableName: queueName, definitions },
                  tableHooks: { ...options.tableHooks, [table]: {} },
                },
                true,
              );
              const note = randomUUID();
              await instance!.db[table].upsert({ note }, { revision: 1 });
              const row = (await instance!.db[table].findOne({ note }))!;
              const rowJobs = () =>
                records("target_row_pkey = ${targetRowPkey:json}", {
                  targetRowPkey: { id: row.id },
                });
              const initialJobs = command === "insert" ? 1 : 0;
              let expectedJobs = initialJobs;
              let revision = 1;
              assert.equal((await rowJobs()).length, initialJobs);
              for (const job of await rowJobs()) await status(job.id, "succeeded");
              for (const onConflict of [
                "DoUpdate" as const,
                { action: "DoUpdate" as const, conflictColumns: ["id"] },
              ]) {
                await instance!.db[table].insert(
                  { id: row.id, revision: ++revision },
                  { onConflict },
                );
                expectedJobs += command === "update" ? 1 : 0;
                assert.equal((await rowJobs()).length, expectedJobs);
                for (const job of await rowJobs()) await status(job.id, "succeeded");
                await instance!.db[table].insert(
                  { id: row.id, revision, note: "metadata only" },
                  { onConflict },
                );
                assert.equal((await rowJobs()).length, expectedJobs);
              }
              assert.equal((await instance!.db[table].findOne({ id: row.id }))!.revision, revision);
              await instance!.db[table].insert(
                { id: row.id, revision: revision + 1 },
                { onConflict: "DoNothing" },
              );
              assert.equal((await rowJobs()).length, expectedJobs);
              await instance!.db[table].upsert({ id: row.id }, { revision: ++revision });
              expectedJobs += command === "update" ? 1 : 0;
              assert.equal((await rowJobs()).length, expectedJobs);
              for (const job of await rowJobs()) await status(job.id, "succeeded");
              await instance!.db[table].upsert({ id: row.id }, { revision, note: "metadata only" });
              assert.equal((await rowJobs()).length, expectedJobs);

              const newId = row.id + 100_000;
              await instance!.db[table].insertMany(
                [
                  { id: row.id, revision: ++revision },
                  { id: newId, revision: 1 },
                ],
                { onConflict: "DoUpdate" },
              );
              expectedJobs += command === "update" ? 1 : 0;
              assert.equal((await rowJobs()).length, expectedJobs);
              const insertedJobs = await records("target_row_pkey = ${targetRowPkey:json}", {
                targetRowPkey: { id: newId },
              });
              assert.equal(insertedJobs.length, command === "insert" ? 1 : 0);
              for (const job of [...(await rowJobs()), ...insertedJobs])
                await status(job.id, "succeeded");

              const jobsBeforeRollback = (await records()).length;
              await assert.rejects(
                instance!.db.tx(async (tx) => {
                  await tx[table].insertMany(
                    [
                      { id: row.id, revision: revision + 1 },
                      { id: newId + 1, revision: 1 },
                    ],
                    { onConflict: "DoUpdate" },
                  );
                  throw new Error("Rollback conflict batch");
                }),
                { message: "Rollback conflict batch" },
              );
              assert.equal((await records()).length, jobsBeforeRollback);
              assert.equal((await instance!.db[table].findOne({ id: row.id }))!.revision, revision);
              assert.equal(await instance!.db[table].findOne({ id: newId + 1 }), undefined);
            }
          } finally {
            processJob.on = originalOn;
            await instance!.update(
              {
                jobs: { tableName: queueName, definitions },
                tableHooks: options.tableHooks,
              },
              true,
            );
          }
        },
      );
      await t.test(
        "retries preserve checkpoints; fail prevents retries; reruns apply defaults and overrides",
        async () => {
          const { row, job } = await insert({ mode: "retry" });
          const completed = await status(job.id, "succeeded");
          assert.equal(completed.attempts, 2);
          assert.equal(completed.warnings, null);
          assert.deepEqual(completed.logs?.map(withoutTimestamp), [
            "Starting",
            "[attempt 2] Starting",
          ]);
          assert.equal(completed.error, null);
          assert.deepEqual(completed.output, { attempt: 2, size: 10 });
          assert.deepEqual(completed.progress_numeric, { done: 1, total: 1 });
          controlHooks.length = 0;
          const rerun = await instance!.jobs.rerun(job.id, { size: 20 });
          assert.equal(controlHooks.length, 1);
          assert.deepEqual(
            controlHooks[0]!.invocations.map(({ type }) => type),
            ["jobControl", "trigger"],
          );
          const invocation = controlHooks[0]!.invocations[0]!;
          assert(invocation.type === "jobControl");
          assert.equal(invocation.jobName, "process");
          assert.equal(invocation.operation, "rerun");
          assert.deepEqual(invocation.rowParts, [{ id: row.id }]);
          assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, rerun.jobId);
          assert.deepEqual((await status(rerun.jobId, "succeeded")).output, {
            attempt: 2,
            size: 20,
          });
          assert.deepEqual((await instance!.jobs.get(job.id))!.output, completed.output);
          const run = seen.find((entry) => entry.id === rerun.jobId)!;
          assert.equal(run.reason, "rerun");
          assert.deepEqual(run.params, { size: 20 });
          const attempts = seen.filter(({ id }) => id === job.id || id === rerun.jobId);
          assert.equal(attempts.length, 4);
          for (const { id, execution } of attempts) {
            assert.deepEqual(execution.invocations, [
              {
                type: "function",
                id,
                functionName: "process",
                runAs: null,
                relatedRecords: [{ argName: "row", tableName: table, rowPart: { id: row.id } }],
              },
            ]);
            assert.deepEqual(execution.job, { id, name: "process" });
          }
          await assert.rejects(instance!.jobs.rerun(job.id, { size: "wrong" }));
          await assert.rejects(instance!.jobs.rerun(job.id, { unknown: 1 }));
          const permanent = await insert({ mode: "permanent" });
          const failed = await status(permanent.job.id, "failed");
          assert.equal(failed.attempts, 1);
          assert.deepEqual(failed.error, { name: Error.name, message: "Permanent failure" });
          assert.equal(failed.output, null);
        },
      );
      await t.test(
        "job output preserves JSON values and rejects invalid or cancelled results",
        async () => {
          for (const output of [
            { processing_time: 0.1, timings: {}, literal: { $to_timestamp: [123] } },
            ["done", { count: 2 }],
            "done",
            "",
            0,
            false,
            null,
            undefined,
          ]) {
            jobOutput = output;
            const { job } = await insert({ mode: "output" });
            assert.deepEqual((await status(job.id, "succeeded")).output, output ?? null);
          }
          const circular: Record<string, unknown> = {};
          circular.self = circular;
          for (const output of [Infinity, 1n, new Date(), { missing: undefined }, circular]) {
            jobOutput = output;
            const { job } = await insert({ mode: "output" });
            const failed = await status(job.id, "failed");
            assert.equal(failed.output, null);
            assert.deepEqual(failed.error, {
              name: Error.name,
              message: "Job data and checkpoints must be finite JSON values",
            });
          }
          jobOutput = { cancelled: true };
          const { job } = await insert({ mode: "cancel-output" });
          assert.equal((await status(job.id, "cancelled")).output, null);
        },
      );
      await t.test("output storage failures retry and preserve database errors", async () => {
        jobOutput = { text: "\u0000" };
        const { job } = await insert({ mode: "output" });
        const failed = await status(job.id, "failed");
        assert.equal(failed.attempts, 3);
        assert.equal(failed.output, null);
        assert(isObject(failed.error) && "code" in failed.error && "message" in failed.error);
        assert.equal(failed.error.code, "22P05");
        assert.equal(failed.error.message, "unsupported Unicode escape sequence");

        const { job: retryJob } = await insert({ mode: "retry-output" });
        const completed = await status(retryJob.id, "succeeded");
        assert.equal(completed.attempts, 2);
        assert.equal(completed.error, null);
        assert.deepEqual(completed.output, { attempt: 2 });
      });
      await t.test("job logs retain bounded ordered batches after failure", async () => {
        const { job } = await insert({ mode: "logs" });
        const { logs, progress_message, progress_numeric } = await status(job.id, "failed");
        assert.equal(progress_message, "Next\uFFFDstep");
        assert.deepEqual(progress_numeric, { done: 1, total: 2 });
        assert.equal(logs?.length, maxJobLogEntries);
        assert.equal(withoutTimestamp(logs[0]), "3");
        assert.equal(withoutTimestamp(logs.at(-2)), progress_message);
        assert.ok(logs.at(-1)?.endsWith(`${"x".repeat(maxJobLogMessageLength - 1)}…`));
      });
      await t.test("reports progress independently of ordered, live warnings", async () => {
        const { job } = await insert({ mode: "progress" });
        const completed = await status(job.id, "succeeded");
        assert.equal(completed.progress_message, "Complete");
        assert.equal(completed.logs, null);
        assert.deepEqual(completed.warnings, ["Missing\uFFFDlink", "Unsupported format"]);
        assert.equal(completed.output, null);
        assert.deepEqual(completed.progress_numeric, { done: 2, total: 2 });
        for (const progress of [
          { done: 1 },
          { total: 1 },
          { done: "1", total: 1 },
          { done: 1, total: "1" },
          "loading",
        ]) {
          await assert.rejects(
            db.none(
              `UPDATE ${queue} SET progress_numeric = \${progress:json} WHERE id = \${jobId}`,
              { jobId: job.id, progress },
            ),
          );
        }
        await instance!.db[queueName]!.update(
          { id: job.id },
          { progress_numeric: null, progress_message: "" },
        );
        const cleared = (await instance!.jobs.get(job.id))!;
        assert.equal(cleared.progress_numeric, null);
        assert.equal(cleared.progress_message, "");
        const schema = (await instance!.getTSSchema()).tsSchema;
        assert(schema.includes("done: number;"));
        assert(schema.includes("total: number;"));
      });
      await t.test("failures retain structured JSONB errors", async () => {
        const details = { operation: "extract", retryable: false };
        for (const { thrown, stored } of [
          {
            thrown: { message: "Job failure", details },
            stored: { message: "Job failure", details },
          },
          {
            thrown: Object.assign(new Error("Job failure"), { code: "JOB_FAILURE", details }),
            stored: { name: Error.name, message: "Job failure", code: "JOB_FAILURE", details },
          },
          { thrown: ["Job failure", details], stored: ["Job failure", details] },
          { thrown: "Job failure", stored: "Job failure" },
          { thrown: null, stored: "null" },
          { thrown: undefined, stored: "undefined" },
        ]) {
          executionErrors.length = 0;
          jobFailure = thrown;
          const { job } = await insert({ mode: "error" });
          const failed = await status(job.id, "failed");
          assert.equal(failed.attempts, 3);
          assert.deepEqual(failed.error, stored);
          await eventually(() => executionErrors.length > 0);
          assert.deepEqual(executionErrors, [
            { type: "job", operationName: "process", error: thrown },
          ]);
        }
      });
      await t.test(
        "job ID writes do not recursively fire unrestricted update triggers",
        async () => {
          const processJob = controlDefinitions.process;
          const originalOn = processJob.on;
          processJob.on = { ...originalOn, update: true };
          try {
            await instance!.update({ jobs: options.jobs }, true);
            const { row, job } = await insert();
            await status(job.id, "succeeded");
            const rerun = await instance!.jobs.rerun(job.id);
            await status(rerun.jobId, "succeeded");
            assert.equal(
              (
                await records("target_row_pkey = ${targetRowPkey:json}", {
                  targetRowPkey: { id: row.id },
                })
              ).length,
              2,
            );
            assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, rerun.jobId);
          } finally {
            processJob.on = originalOn;
            await instance!.update({ jobs: options.jobs }, true);
          }
        },
      );
      await t.test("queue serializes each row and re-fetches it at run start", async (t) => {
        const userId = aliceId;
        const alice = await instance!.getClientDBHandlers({ userId }, undefined);
        const row = await alice.clientDb[table].insert({ mode: "block" }, { returning: "*" });
        const jobId = row.job_id;
        assert(jobId);
        t.after(() => {
          released.add(jobId);
        });
        await eventually(() => blocked.has(jobId));
        /* Requests outside the job's async context can reuse its running execution. */
        const running = seen.find((entry) => entry.id === jobId);
        assert(running);
        const request = { userId, runId: running.execution.runId };
        const attributed = await instance!.getClientDBHandlers(request, undefined);
        await attributed.clientDb[table].update({ id: row.id }, { note: "workflow write" });
        assert.equal((await instance!.db[table].findOne({ id: row.id }))!.note, "workflow write");
        await instance!.db[table].update({ id: row.id }, { revision: 2 });
        const next = (
          await records("target_row_pkey = ${targetRowPkey:json}", {
            targetRowPkey: { id: row.id },
          })
        )[1]!;
        await delay(350);
        assert.equal((await instance!.jobs.get(next.id))!.attempts, 0);
        await instance!.db[table].update({ id: row.id }, { revision: 3, mode: null });
        released.add(jobId);
        await status(next.id, "succeeded");
        assert.equal(seen.find((entry) => entry.id === next.id)!.revision, 3);
        await assert.rejects(instance!.getClientDBHandlers(request, undefined), /is not running/);
        await assert.rejects(attributed.clientDb[table].findOne({ id: row.id }), /is not running/);
      });
      await t.test("publish controls job reads and functions control job actions", async () => {
        const { job, row: sourceRow } = await insert();
        await status(job.id, "succeeded");
        await instance!.db[queueName]!.update({ id: job.id }, { user_id: aliceId });
        const visibleJob = { id: job.id, job_name: "process", status: "succeeded" };
        assert.deepEqual(await instance!.jobs.get(job.id, { userId: aliceId }), visibleJob);
        assert.equal(await instance!.jobs.get(job.id, { userId: bobId }), undefined);
        const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
        const bob = await instance!.getClientDBHandlers({ userId: bobId }, undefined);
        const admin = await instance!.getClientDBHandlers({ userId: adminId }, undefined);
        assert.deepEqual(
          alice.clientSchema.methods.find((method) => method.name === "rerunJob")?.inputSchema,
          options.functions!.members!.functions.rerunJob!.inputSchema,
        );
        assert.deepEqual(await alice.clientDb[queueName]!.findOne({ id: job.id }), visibleJob);
        assert.deepEqual(await bob.clientDb[queueName]!.find(), []);
        await assert.rejects(alice.clientDb[queueName]!.find({}, { select: { params: 1 } }));
        assert(!("update" in alice.clientDb[queueName]!));
        assert(!bob.clientMethods.rerunJob);
        const select = { [ROW_ACTIONS_COLUMN]: 1 } as const;
        assert.deepEqual(await alice.clientDb[queueName]!.findOne({ id: job.id }, { select }), {
          [ROW_ACTIONS_COLUMN]: ["rerunJob"],
        });
        /* Another matching lookup cannot make a required, inaccessible input usable. */
        const originalFilter = restrictedLookup.filter;
        const getActions = () => alice.clientDb[queueName]!.findOne({ id: job.id }, { select });
        try {
          for (const filter of [
            { "cancel_requested.$eq": false },
            { "output->>status": "ok" },
            { $filter: [{ $column: "cancel_requested" }, "=", false] },
            { $filter: [{ $left: ["child_name", 1] }, "=", "a"] },
            { $term_highlight: [["child_name"], "a", { returnType: "boolean" }] },
          ]) {
            restrictedLookup.filter = filter;
            assert.deepEqual(await getActions(), { [ROW_ACTIONS_COLUMN]: ["rerunJob"] });
          }
          restrictedLookup.filter = {
            $existsJoined: { path: [{ table, on: [{ id: "owner" }] }], filter: {} },
          };
          await assert.rejects(getActions, { message: /Invalid path specified for join/ });
          for (const filter of [
            { missing_column: true },
            { cancel_requested: false, missing_column: true },
            { missing_column: true, cancel_requested: false },
            { $filter: [{ $jsonb_diff: ["output", "missing_column"] }, "=", null] },
          ]) {
            restrictedLookup.filter = filter;
            await assert.rejects(getActions, { message: /missing_column/ });
          }
        } finally {
          restrictedLookup.filter = originalFilter;
        }
        await assert.rejects(
          alice.clientMethods.restrictedJob!.run({ row: { id: job.id }, other: { id: job.id } }),
          { message: /cancel_requested/ },
        );
        /* A selectable job name cannot be used as a lookup when filtering by it is denied. */
        await assert.rejects(
          alice.clientMethods.lookupByJobName!.run({
            name: visibleJob.job_name,
            row: { id: job.id },
          }),
          { message: /job_name/ },
        );
        const queueOnly = await instance!.getClientDBHandlers(
          { userId: aliceId },
          {
            tables: { [queueName]: { select: true } },
            methods: { rerunJob: true, cancelJob: true },
          },
        );
        assert.deepEqual(await queueOnly.clientDb[queueName]!.findOne({ id: job.id }, { select }), {
          [ROW_ACTIONS_COLUMN]: [],
        });
        assert.deepEqual(await admin.clientDb[queueName]!.findOne({ id: job.id }, { select }), {
          [ROW_ACTIONS_COLUMN]: [],
        });
        assert.deepEqual(
          await alice.clientDb[table].findOne(
            { id: sourceRow.id },
            {
              select: {
                runs: {
                  $leftJoin: [{ table: queueName, on: [{ owner: "user_id" }] }],
                  filter: { id: job.id },
                  select,
                },
              },
            },
          ),
          { runs: [{ [ROW_ACTIONS_COLUMN]: ["rerunJob"] }] },
        );
        const columns = await alice.clientDb[queueName]!.getColumns();
        assert(!columns.some((column) => column.name === "actions"));
        const rerun = (await alice.clientMethods.rerunJob!.run({ id: job.id, size: 30 })) as {
          jobId: string;
        };
        assert.equal((await status(rerun.jobId, "succeeded")).user_id, aliceId);
        await assert.rejects(
          async () => await alice.clientMethods.cancelJob!.run({ row: { id: job.id } }),
        );
        await assert.rejects(
          async () => await alice.clientMethods.rerunJob!.run({ id: job.id, size: "wrong" }),
        );
        const handler = instance!.db[queueName] as unknown as TableHandler;
        const prostgles = handler.dboBuilder.prostgles;
        const clientReq = createServerSideRequest(prostgles, aliceId);
        const rules = await prostgles.publishParser!.getValidatedRequestRuleWusr(
          { tableName: queueName, command: "find", clientReq },
          undefined,
        );
        let observedActions: string[] | undefined;
        const subscription = await handler.subscribe(
          { id: job.id },
          { select },
          (rows) => {
            observedActions = rows[0]?.[ROW_ACTIONS_COLUMN];
          },
          rules,
          {
            clientReq,
            isRemoteRequest: { user: { id: aliceId, type: "member" }, clientInfo: undefined },
          },
        );
        assert("unsubscribe" in subscription && typeof subscription.unsubscribe === "function");
        try {
          await eventually(() => !!observedActions?.includes("rerunJob"));
          await instance!.db[table].update({ owner: aliceId }, { enabled: false });
          await eventually(() => observedActions?.length === 0);
          await assert.rejects(async () => await alice.clientMethods.rerunJob!.run({ id: job.id }));
          await instance!.db[table].update({ id: sourceRow.id }, { enabled: true });
          await eventually(() => !!observedActions?.includes("rerunJob"));
        } finally {
          await subscription.unsubscribe();
        }
        const { job: running } = await insert({ mode: "block" });
        await eventually(() => blocked.has(running.id));
        assert.deepEqual(await alice.clientDb[queueName]!.findOne({ id: running.id }, { select }), {
          [ROW_ACTIONS_COLUMN]: ["cancelJob"],
        });
        assert.deepEqual(
          await queueOnly.clientDb[queueName]!.findOne({ id: running.id }, { select }),
          { [ROW_ACTIONS_COLUMN]: ["cancelJob"] },
        );
        await alice.clientMethods.cancelJob!.run({ row: { id: running.id } });
        await status(running.id, "cancelled");
        definitions.process!.runAs = "user";
        await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        await assert.rejects(insert(), { message: /requires a user/ });
        await assert.rejects(
          instance!.db.tx(async (tx) => {
            try {
              await tx[table].insert({});
            } catch {
              /* The transaction must still roll back. */
            }
          }),
          { message: /requires a user/ },
        );
        const client = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
        const row = await client.clientDb[table].insert({}, { returning: "*" });
        const queued = (
          await records("target_row_pkey = ${targetRowPkey:json}", {
            targetRowPkey: { id: row.id },
          })
        )[0]!;
        await status(queued.id, "succeeded");
        assert.equal(seen.find((entry) => entry.id === queued.id)!.user, aliceId);
        /* The worker reads the trigger row with the selected user's current permissions. */
        definitions.process!.runAs = { userId: bobId };
        await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        const denied = await instance!.jobs.rerun(queued.id, {}, { userId: aliceId });
        assert.deepEqual((await status(denied.jobId, "failed")).error, {
          name: "Error",
          message: "Job row is missing or not permitted",
        });
        const allowed = await insert({ owner: bobId });
        await status(allowed.job.id, "succeeded");
        assert.equal(seen.find((entry) => entry.id === allowed.job.id)?.user, bobId);
        delete definitions.process!.runAs;
        await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
      });
      await t.test(
        "job controls validate and prepare in one callback, start, retry, rerun and cancel atomically",
        async () => {
          const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
          for (const [name, operation, allowedStatuses] of [
            ["rerunRecord", "rerun", ["succeeded"]],
            ["cancelRecord", "cancel", ["pending", "running"]],
          ] as const) {
            const method = alice.clientSchema.methods.find((method) => method.name === name)!;
            assert.deepEqual(alice.clientMethods[name]!.jobControl, method.jobControl);
            assert.deepEqual(method.inputSchema, { row: { type: "RowLookup", table } });
            assert.deepEqual(method.jobControl, {
              jobName: "process",
              operations: { [operation]: allowedStatuses },
              jobsTableName: queueName,
              sourceRow: { table, jobIdColumn: "job_id" },
            });
          }
          const retryMethod = alice.clientMethods.retryRecord!;
          assert(retryMethod.inputSchema && !isFunctionInputUnion(retryMethod.inputSchema));
          assert.deepEqual(retryMethod.inputSchema.operation, { enum: ["startOrRetry"] });
          assert.deepEqual(retryMethod.jobControl?.operations, {
            startOrRetry: ["failed", "cancelled"],
          });
          const combinedMethod = alice.clientSchema.methods.find(
            ({ name }) => name === "controlRecord",
          )!;
          assert.deepEqual(combinedMethod.inputSchema, {
            row: { type: "RowLookup", table },
            operation: { enum: ["startOrRetry", "rerun", "cancel"] },
          });
          assert.deepEqual(combinedMethod.jobControl, {
            jobName: "process",
            jobsTableName: queueName,
            sourceRow: { table, jobIdColumn: "job_id" },
            operations: {
              startOrRetry: ["failed", "cancelled"],
              rerun: ["succeeded"],
              cancel: ["pending", "running"],
            },
          });
          assert.deepEqual(
            alice.clientMethods.controlRecord!.jobControl,
            combinedMethod.jobControl,
          );
          const control = (id: number, operation: JobControlOperation = "startOrRetry") =>
            alice.clientMethods.controlRecord!.run({
              row: { id },
              operation,
            }) as Promise<{ jobId: string }>;
          const cancel = (id: number) => control(id, "cancel");
          const prostgles = (instance!.db.records as unknown as TableHandler).dboBuilder.prostgles;
          const asAlice = <T>(run: () => Promise<T>) =>
            prostgles.runWithExecution(
              {
                runId: randomUUID(),
                initiatedBy: aliceId,
                invocations: [],
                user: { id: aliceId, type: "member" },
                clientReq: createServerSideRequest(prostgles, aliceId),
              },
              run,
            );
          const manualRow = async (owner = aliceId, note: string | null = null, enabled = true) =>
            db.one<JobTestRow>(
              `INSERT INTO records (owner, note, enabled, mode) VALUES ($1, $2, $3, 'block') RETURNING *`,
              [owner, note, enabled],
            );
          for (const row of [
            await manualRow(bobId),
            await manualRow(aliceId, null, false),
            await manualRow(aliceId, "deny control"),
          ]) {
            await assert.rejects(control(row.id));
            assert.equal((await instance!.db.records.findOne({ id: row.id }))!.job_id, null);
          }
          const rejected = await manualRow();
          for (const note of ["reject preparation", "reject job link"]) {
            await db.none("UPDATE records SET note = $1 WHERE id = $2", [note, rejected.id]);
            executionErrors.length = 0;
            await assert.rejects(control(rejected.id));
            const [failure] = executionErrors;
            assert.equal(failure?.type, "function");
            assert.equal(failure.operationName, "controlRecord");
            assert.equal((await instance!.db.records.findOne({ id: rejected.id }))!.revision, 1);
            assert.equal(
              (
                await records("target_row_pkey = ${targetRowPkey:json}", {
                  targetRowPkey: { id: rejected.id },
                })
              ).length,
              0,
            );
          }
          await db.none("UPDATE records SET note = NULL WHERE id = $1", [rejected.id]);
          const row = await manualRow(aliceId, "prepared");
          for (const operation of [undefined, "unknown"]) {
            await assert.rejects(
              alice.clientMethods.controlRecord!.run({
                row: { id: row.id },
                operation,
              }),
            );
          }
          await assert.rejects(retryMethod.run({ row: { id: row.id } }));
          await assert.rejects(
            retryMethod.run({
              row: { id: row.id },
              operation: "cancel",
            }),
          );
          await assert.rejects(
            alice.clientMethods.controlRecord!.run({
              row: { id: row.id },
              operation: "startOrRetry",
              note: "extra",
            }),
          );
          await assert.rejects(
            alice.clientMethods.controlRecord!.run({
              row: { note: "prepared" },
              operation: "startOrRetry",
            }),
            /primary key/,
          );
          await assert.rejects(cancel(row.id), /Job has not started/);
          const mutationsBeforeStart = rowMutationCount;
          controlCallbacks.length = 0;
          controlHooks.length = 0;
          const started = await control(row.id);
          assert(preparationJobs);
          await assert.rejects(preparationJobs.get(started.jobId), /active transaction/);
          assert.equal(controlCallbacks.length, 1);
          const execution = controlCallbacks[0]!;
          assert.equal(execution.job?.id, started.jobId);
          assert.deepEqual(
            execution.invocations.map(({ type }) => type),
            ["function", "jobControl"],
          );
          const invocation = execution.invocations[1]!;
          assert(invocation.type === "jobControl");
          assert.equal(invocation.jobName, "process");
          assert.equal(invocation.operation, "startOrRetry");
          assert.equal(invocation.tableName, table);
          assert.deepEqual(invocation.rowParts, [{ id: row.id }]);
          assert.equal(controlHooks.length, 2);
          for (const hookExecution of controlHooks) {
            assert.equal(hookExecution.runId, execution.runId);
            assert.equal(hookExecution.job?.id, started.jobId);
            assert.equal(hookExecution.user?.id, aliceId);
            assert.deepEqual(hookExecution.invocations.slice(0, -1), execution.invocations);
            assert.equal(hookExecution.invocations.at(-1)!.type, "trigger");
          }
          assert.equal(
            (instance!.db[table] as unknown as TableHandler).dboBuilder.prostgles.getExecution(),
            undefined,
          );
          assert.equal(
            rowMutationCount - mutationsBeforeStart,
            2,
            "only preparation and job linking mutate the row",
          );
          const firstRun = await status(started.jobId, "running");
          assert.equal(firstRun.user_id, aliceId);
          assert.equal(firstRun.reason, "trigger");
          assert.deepEqual(firstRun.params, { size: 10 });
          assert.equal((await instance!.db.records.findOne({ id: row.id }))!.revision, 2);
          await assert.rejects(control(row.id), {
            message:
              `Job "process" (${started.jobId}): "startOrRetry" is not allowed while status is "running". ` +
              "Allowed statuses: failed, cancelled.",
          });
          await assert.rejects(
            asAlice(() =>
              instance!.db.tx(async (dbx) => {
                await dbx.records.update({ id: row.id }, { note: "must roll back" });
                try {
                  await instance!.jobs.withTransaction(dbx).control("process", {
                    row: { id: row.id },
                    operation: "startOrRetry",
                  });
                } catch {
                  /* Caught controls still abort their transaction. */
                }
              }),
            ),
            /not allowed/,
          );
          assert.equal((await instance!.db.records.findOne({ id: row.id }))!.note, "prepared");
          await assert.rejects(
            asAlice(() =>
              instance!.db.tx(async (dbx) => {
                await instance!.jobs.withTransaction(dbx).control("process", {
                  row: { id: row.id },
                  operation: "cancel",
                });
                throw new Error("Roll back cancellation");
              }),
            ),
            /Roll back cancellation/,
          );
          assert.equal((await instance!.jobs.get(started.jobId))!.cancel_requested, false);
          const mutationsBeforeCancel = rowMutationCount;
          await cancel(row.id);
          assert.equal(controlCallbacks.at(-1)!.job?.id, started.jobId);
          assert.equal(
            rowMutationCount,
            mutationsBeforeCancel,
            "cancellation does not run row mutation hooks",
          );
          await status(started.jobId, "cancelled");
          const retried = await control(row.id);
          assert.equal(controlCallbacks.at(-1)!.job?.id, retried.jobId);
          assert.notEqual(retried.jobId, started.jobId);
          assert.equal((await status(retried.jobId, "running")).reason, "rerun");
          released.add(retried.jobId);
          await status(retried.jobId, "succeeded");
          await assert.rejects(control(row.id), /not allowed/);
          await assert.rejects(cancel(row.id), /not allowed/);
          const rerun = await control(row.id, "rerun");
          assert.equal(controlCallbacks.at(-1)!.job?.id, rerun.jobId);
          released.add(rerun.jobId);
          await status(rerun.jobId, "succeeded");
          assert.equal(
            (
              await records("target_row_pkey = ${targetRowPkey:json}", {
                targetRowPkey: { id: row.id },
              })
            ).length,
            3,
          );
          assert.equal((await instance!.db.records.findOne({ id: row.id }))!.job_id, rerun.jobId);
          await db.none("UPDATE records SET job_id = $1 WHERE id = $2", [rerun.jobId, rejected.id]);
          await assert.rejects(control(rejected.id), /Linked job does not match/);
          const changedOwner = await manualRow();
          const ownerJob = await control(changedOwner.id);
          await status(ownerJob.jobId, "running");
          let cancellation: Promise<PromiseSettledResult<unknown>[]> | undefined;
          await db.tx(async (gate) => {
            await gate.none("UPDATE records SET owner = $1 WHERE id = $2", [
              bobId,
              changedOwner.id,
            ]);
            cancellation = Promise.allSettled([cancel(changedOwner.id)]);
            await waitForControlClaims(gate, 1);
          });
          assert.equal((await cancellation!)[0]!.status, "rejected");
          assert.equal((await instance!.jobs.get(ownerJob.jobId))!.cancel_requested, false);
          released.add(ownerJob.jobId);
          await status(ownerJob.jobId, "succeeded");
          const concurrent = await manualRow();
          for (let attempt = 1; attempt <= 2; attempt++) {
            let attempts: Promise<PromiseSettledResult<{ jobId: string }>[]> | undefined;
            await db.tx(async (gate) => {
              await gate.one("SELECT id FROM records WHERE id = $1 FOR UPDATE", [concurrent.id]);
              attempts = Promise.allSettled([control(concurrent.id), control(concurrent.id)]);
              await waitForControlClaims(gate, 2);
            });
            const results = await attempts!;
            assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
            assert.equal(results.filter((result) => result.status === "rejected").length, 1);
            const jobs = await records("target_row_pkey = ${targetRowPkey:json}", {
              targetRowPkey: { id: concurrent.id },
            });
            assert.equal(jobs.length, attempt);
            await status(jobs.at(-1)!.id, "running");
            await cancel(concurrent.id);
            await status(jobs.at(-1)!.id, "cancelled");
          }
        },
      );
      await t.test("row controls opt in to overrides and reruns inherit them", async () => {
        const { clientMethods } = await instance!.getClientDBHandlers(
          { userId: aliceId },
          undefined,
        );
        const row = await db.one<Pick<JobTestRow, "id">>(
          "INSERT INTO records DEFAULT VALUES RETURNING id",
        );
        const control = clientMethods.controlWithParams!;
        const start = { row, operation: "startOrRetry", params: { size: 42 } };
        await assert.rejects(clientMethods.controlRecord!.run(start), /extra properties: params/);
        await assert.rejects(control.run({ ...start, params: { size: "bad" } }));
        await assert.rejects(
          control.run({ ...start, operation: "cancel" }),
          /extra properties: params/,
        );
        for (const input of [start, { row, operation: "rerun" }]) {
          const result = await control.run(input);
          assert(isObject(result) && typeof result.jobId === "string");
          assert.deepEqual((await status(result.jobId, "succeeded")).params, start.params);
        }
      });
      await t.test(
        "job control preparation preserves sibling jobs with single-row read limits",
        async () => {
          const [target, sibling] = await db.many<JobTestRow>(
            "INSERT INTO records (note) VALUES ('control target'), ('control sibling') RETURNING *",
          );
          assert(target && sibling);
          try {
            await instance!.update({
              publish: ({ user }) => ({
                records: {
                  select: { fields: "*", forcedFilter: { owner: user?.id }, maxLimit: 1 },
                },
              }),
              functions: {
                members: {
                  userFilter: { id: aliceId },
                  functions: {
                    prepareRecords: defineJobControl({
                      jobName: "process",
                      operation: "startOrRetry",
                      run: async ({ row, dbx }) => {
                        await dbx.records.update(
                          { id: { $in: [row.id, sibling.id] } },
                          { revision: 2 },
                        );
                      },
                    }),
                  },
                },
              },
            });
            const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
            await alice.clientMethods.prepareRecords!.run({ row: { id: target.id } });
            const controlled = await instance!.db.records.findOne({ id: target.id });
            assert(controlled?.job_id);
            for (const originalRow of [target, sibling]) {
              const row = (await instance!.db.records.findOne({ id: originalRow.id }))!;
              assert.equal(row.revision, 2);
              const jobs = await records("target_row_pkey = ${targetRowPkey:json}", {
                targetRowPkey: { id: row.id },
              });
              assert.equal(jobs.length, 1, "each prepared row must enqueue exactly one job");
              assert.equal(jobs[0]?.parent_job_id, row.id === target.id ? null : controlled.job_id);
              assert.equal(row.job_id, jobs[0].id);
              await status(row.job_id, "succeeded");
            }
          } finally {
            await instance!.update({ publish: options.publish, functions: options.functions });
          }
        },
      );
      await t.test(
        "queue publishes wildcards as select-only and rejects explicit write rules",
        async () => {
          const { job } = await insert();
          await status(job.id, "succeeded");
          const handler = instance!.db[queueName] as unknown as TableHandler;
          const prostgles = handler.dboBuilder.prostgles;
          const clientReq = createServerSideRequest(prostgles, aliceId);
          const updateJob = () =>
            runClientRequest.call(
              prostgles,
              {
                tableName: queueName,
                command: "update",
                param1: { id: job.id },
                param2: { params: { size: 999 } },
                param3: undefined,
              },
              clientReq,
              undefined,
            );
          const invalid: NonNullable<ProstglesInitOptions<JobTestSchema>["publish"]>[] = [
            ...["insert", "update", "delete"].map((command) => ({
              [queueName]: { select: "*" as const, [command]: "*" },
            })),
            () => ({ [queueName]: { update: "*" } }),
          ];
          const valid: typeof invalid = [
            "*",
            ["*", { select: true, insert: true, update: true, delete: true }],
            { [queueName]: "*" },
            { [queueName]: true },
            () => ({ [queueName]: "*" }),
            { [queueName]: { select: "*", insert: false, update: false, delete: false } },
          ];
          try {
            await instance!.update({ publish: ["*", { update: true }] });
            const writeOnlyClient = await instance!.getClientDBHandlers(
              { userId: aliceId },
              undefined,
            );
            assert.equal(writeOnlyClient.clientSchema.err, undefined);
            assert.equal(writeOnlyClient.clientDb[queueName], undefined);
            await assert.rejects(updateJob());
            for (const publish of invalid) {
              await instance!.update({ publish });
              const client = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
              assert.match(client.clientSchema.err!, /publish validation failed/);
              assert.equal(client.clientDb[queueName], undefined);
              // A direct request must also reject the rule without relying on the client schema.
              await assert.rejects(updateJob(), /is disabled by tableConfig.*publishRestrictions/);
            }
            for (const publish of valid) {
              await instance!.update({ publish });
              const client = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
              assert.equal(client.clientSchema.err, undefined);
              assert.equal((await client.clientDb[queueName]!.findOne({ id: job.id }))!.id, job.id);
              for (const command of ["insert", "update", "delete"]) {
                assert(!(command in client.clientDb[queueName]!));
              }
              await assert.rejects(updateJob());
            }
            assert.deepEqual((await instance!.jobs.get(job.id))!.params, { size: 10 });
          } finally {
            await instance!.update({ publish: options.publish });
          }
        },
      );
      await t.test(
        "job reads from hooks retain request permissions and server controls retain the user",
        async () => {
          const { row, job } = await insert();
          await status(job.id, "succeeded");
          const before = (await records()).length;
          const clientReq = {
            httpReq: {
              ip: "127.0.0.1",
              connection: { remoteAddress: "127.0.0.1" },
              headers: {
                authorization: `Bearer ${Buffer.from("anonymous-job-test").toString("base64")}`,
              },
            },
            res: {},
          } as AuthClientRequest;
          let action = async (jobs: Jobs) => {
            assert.equal(await jobs.get(job.id), undefined);
          };
          const publish: PublishFullyTyped<JobTestSchema> = {};
          publish[table] = { update: { fields: ["note"], filterFields: ["id"] } };
          publish[queueName] = { select: { fields: ["id"], forcedFilter: { status: "failed" } } };
          try {
            await instance!.update({
              publish,
              tableHooks: {
                ...options.tableHooks,
                [table]: {
                  afterEach: [
                    {
                      commands: { update: 1 },
                      preventRecursion: true,
                      validate: ({ dbx }) => action(instance!.jobs.withTransaction(dbx)),
                    },
                  ],
                },
              },
            });
            const client = await instance!.getClientDBHandlers(clientReq, undefined);
            const update = () =>
              client.clientDb[table].update({ id: row.id }, { note: "job action" });
            await update();
            const visiblePublish = { ...publish };
            visiblePublish[queueName] = { select: { fields: ["id"] } };
            await instance!.update({ publish: visiblePublish });
            action = async (jobs) => {
              assert.deepEqual(await jobs.get(job.id), { id: job.id });
            };
            await update();
            action = (jobs) => jobs.cancel(job.id);
            await update();
            assert.equal((await records()).length, before);
            assert.equal((await instance!.jobs.get(job.id))!.cancel_requested, false);
            await instance!.update({
              auth: {
                ...options.auth!,
                getUser: () => ({
                  user: { id: aliceId, type: "member" },
                  clientUser: { id: aliceId, type: "member" },
                }),
              },
            });
            let rerunId = "";
            action = async (jobs) => {
              await jobs.rerun(job.id);
              throw new Error("Rollback rerun");
            };
            await assert.rejects(update(), { message: "Rollback rerun" });
            assert.equal((await records()).length, before);
            assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, job.id);
            action = async (jobs) => {
              rerunId = (await jobs.rerun(job.id)).jobId;
            };
            await update();
            assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, rerunId);
            assert.equal((await status(rerunId, "succeeded")).user_id, aliceId);
          } finally {
            await instance!.update({
              publish: options.publish,
              tableHooks: options.tableHooks,
              auth: options.auth,
            });
          }
        },
      );
      await t.test(
        "queue uses tableConfig custom columns, table hooks, literal JSON and subscriptions",
        async () => {
          const jobs = instance!.db[queueName]!;
          const id = randomUUID();
          const subscription = await jobs.subscribe({ id }, {}, (rows) => {
            if (rows[0]?.cancel_requested) {
              released.add(id);
            }
          });
          try {
            const row = await jobs.insert(
              {
                id,
                job_name: "manual",
                target_row_pkey: {},
                params: { $to_timestamp: [123] },
                max_attempts: 1,
                delay_ms: 0,
                backoff: "fixed",
                child_name: "Queued manually",
              },
              { returning: "*" },
            );
            assert.deepEqual(row.params, { $to_timestamp: [123] });
            assert.equal(row.child_name, "Queued manually");
            assert(enqueued.has(id), "The queue insert must run normal table hooks");
            const updated = await jobs.update(
              { id },
              { cancel_requested: true, child_name: null },
              { returning: "*", multi: false },
            );
            assert.equal(updated?.child_name, null);
            await eventually(() => released.has(id));
            await assert.rejects(jobs.update({ id }, { status: "running" }));
            await assert.rejects(
              db.none(`UPDATE ${queue} SET output = '{}'::jsonb WHERE id = $1`, [id]),
              { code: "23514" },
            );
            await db.none(`DROP INDEX "${queueName}_pending"`);
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
            assert(
              await db.oneOrNone(
                "SELECT 1 FROM pg_indexes WHERE tablename = ${tableName} AND indexname = ${indexName}",
                { tableName: queueName, indexName: `${queueName}_pending` },
              ),
            );
            assert(await instance!.jobs.get(id));
          } finally {
            await subscription.unsubscribe();
            await jobs.delete({ id });
          }
        },
      );
      await t.test("skip, replace, cancellation and timeouts", async (t) => {
        const originalProcess = definitions.process!;
        t.after(async () => {
          definitions.process = originalProcess;
          await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        });
        definitions.process = { ...originalProcess, onConflict: "skip" };
        await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        const { row, job } = await insert({ mode: "block" });
        await eventually(() => blocked.has(job.id));
        await instance!.db[table].update({ id: row.id }, { revision: 2, job_id: null });
        assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, job.id);
        assert.deepEqual(await instance!.jobs.rerun(job.id), { jobId: job.id });
        assert.equal(
          (
            await records("target_row_pkey = ${targetRowPkey:json}", {
              targetRowPkey: { id: row.id },
            })
          ).length,
          1,
        );
        await instance!.jobs.cancel(job.id);
        await status(job.id, "cancelled");
        definitions.process.onConflict = "replace";
        await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        const replacing = await insert({ mode: "block" });
        await eventually(() => blocked.has(replacing.job.id));
        await instance!.db[table].update({ id: replacing.row.id }, { revision: 2, mode: null });
        await status(replacing.job.id, "cancelled");
        const replacement = (
          await records("target_row_pkey = ${targetRowPkey:json}", {
            targetRowPkey: { id: replacing.row.id },
          })
        )[1]!;
        assert.equal(
          (await instance!.db[table].findOne({ id: replacing.row.id }))!.job_id,
          replacement.id,
        );
        await status(replacement.id, "succeeded");
        definitions.process.timeoutMs = 20;
        definitions.process.retry = { maxAttempts: 1 };
        await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        const timed = await insert({ mode: "block" });
        assert.deepEqual((await status(timed.job.id, "failed")).error, {
          name: Error.name,
          message: "Job timed out",
        });
      });
      await t.test("claims enforce concurrency and record attempt timestamps", async () => {
        other = await prostgles<JobTestSchema>(options);
        const entries = await Promise.all([
          insert({ mode: "block" }),
          insert({ mode: "block" }),
          insert({ mode: "block" }),
        ]);
        await eventually(() => entries.filter(({ job }) => blocked.has(job.id)).length === 2);
        assert.equal((await records("status = 'running'")).length, 2);
        const [queued] = await records("status = 'pending'");
        assert(queued);
        assert.equal(queued.started_at, null);
        await db.none(
          `UPDATE ${queue} SET created_at = clock_timestamp() - interval '48 minutes' WHERE id = \${jobId}`,
          { jobId: queued.id },
        );
        for (const { job } of entries) released.add(job.id);
        for (const { job } of entries) {
          const completed = await status(job.id, "succeeded");
          assert(completed.started_at && completed.finished_at);
          assert(new Date(completed.started_at) <= new Date(completed.finished_at));
          if (job.id === queued.id) {
            assert(completed.created_at);
            assert(
              new Date(completed.started_at).getTime() - new Date(completed.created_at).getTime() >=
                48 * 60_000,
            );
          }
        }
        await other.destroy();
        other = undefined;
      });
      await t.test(
        "stall limits persist per job and slow failure logging does not block successors",
        async () => {
          const previousRetry = definitions.process!.retry;
          let finishLogging!: () => void;
          pendingExecutionLog = new Promise<void>((resolve) => {
            finishLogging = resolve;
          });
          try {
            for (const maxStalledCount of [0, 1, undefined]) {
              executionErrors.length = 0;
              definitions.process!.retry = {
                maxAttempts: 1,
                ...(maxStalledCount === undefined ? {} : { maxStalledCount }),
                delayMs: 1000,
                backoff: "exponential",
              };
              await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
              other = await prostgles<JobTestSchema>(options);
              const { job } = await insert({ mode: "block" });
              const stallLimit = maxStalledCount ?? 3;
              assert.equal(job.max_stalled_count, stallLimit);
              const { jobId: successorId } = await instance!.jobs.rerun(job.id);
              released.add(successorId);
              /* A later definition change must not change the queued job's recovery budget. */
              definitions.process!.retry.maxStalledCount = 0;
              for (let stallCount = 1; stallCount <= stallLimit + 1; stallCount++) {
                await eventually(() =>
                  seen.some(({ id, attempt }) => id === job.id && attempt === stallCount),
                );
                const expiredAt = Date.now();
                await db.none(
                  `UPDATE ${queue} SET locked_until = clock_timestamp() - interval '1 second'
                    WHERE id = \${jobId} AND status = 'running'`,
                  { jobId: job.id },
                );
                const willRecover = stallCount <= stallLimit;
                const recovered = await status(job.id, willRecover ? "pending" : "failed");
                assert.equal(recovered.attempts, stallCount);
                assert.equal(recovered.stalled_count, stallCount);
                assert.deepEqual(recovered.error, {
                  code: "WORKER_INTERRUPTED",
                  message: "Worker interrupted",
                });
                assert.equal(recovered.lease_token, null);
                assert.equal(recovered.locked_until, null);
                if (willRecover) {
                  assert.equal(recovered.started_at, null);
                  assert.equal(recovered.finished_at, null);
                  const recoveryDelay = 1000 * 2 ** (stallCount - 1);
                  assert(new Date(recovered.run_at!).getTime() >= expiredAt + recoveryDelay);
                  assert(new Date(recovered.run_at!).getTime() <= Date.now() + recoveryDelay);
                  assert.equal((await instance!.jobs.get(successorId))!.attempts, 0);
                  await db.none(
                    `UPDATE ${queue} SET run_at = clock_timestamp() WHERE id = \${jobId}`,
                    { jobId: job.id },
                  );
                } else {
                  assert(recovered.finished_at);
                  await status(successorId, "succeeded");
                  assert.deepEqual(executionErrors, [
                    { type: "job", operationName: job.job_name, error: recovered.error },
                  ]);
                }
              }
              assert.equal(seen.filter(({ id }) => id === job.id).length, stallLimit + 1);
              await other.destroy();
              other = undefined;
            }
          } finally {
            finishLogging();
            pendingExecutionLog = undefined;
            definitions.process!.retry = previousRetry;
            await other?.destroy();
            other = undefined;
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
          }
        },
      );
      await t.test(
        "expired leases preserve failure retries, checkpoints and cancellation",
        async () => {
          jobFailure = new Error("Extraction failed after recovery");
          for (const { mode, maxAttempts, cancelRequested } of [
            { mode: "block", maxAttempts: 1, cancelRequested: false },
            { mode: "error", maxAttempts: 1, cancelRequested: false },
            { mode: "error", maxAttempts: 3, cancelRequested: false },
            { mode: "permanent", maxAttempts: 3, cancelRequested: false },
            { mode: "block", maxAttempts: 1, cancelRequested: true },
          ]) {
            const { row } = await insert({ enabled: false, mode });
            const jobId = randomUUID();
            const leaseToken = randomUUID();
            /* Simulate three stalled executions followed by a fourth expired lease. */
            await db.none(
              `INSERT INTO ${queue} (id, job_name, target_table, target_row_pkey, params, status, attempts,
              stalled_count, max_attempts, max_stalled_count, delay_ms, backoff, lease_token, locked_until,
              checkpoint, has_checkpoint, cancel_requested)
            VALUES (\${jobId}, 'process', \${targetTable}, \${targetRowPkey:json}, '{"size":10}', 'running',
              4, 3, \${maxAttempts}, \${maxStalledCount}, 1000, 'exponential', \${leaseToken},
              clock_timestamp() - interval '1 second', '{"done":1}', TRUE, \${cancelRequested})`,
              {
                jobId,
                targetTable: table,
                targetRowPkey: { id: row.id },
                leaseToken,
                maxAttempts,
                maxStalledCount: cancelRequested ? 3 : 4,
                cancelRequested,
              },
            );
            if (!cancelRequested) {
              const recovered = await status(jobId, "pending");
              assert.equal(recovered.stalled_count, 4);
              await db.none(`UPDATE ${queue} SET run_at = clock_timestamp() WHERE id = \${jobId}`, {
                jobId,
              });
            }
            if (mode === "block" && !cancelRequested) {
              await eventually(() => blocked.has(jobId));
              const recovered = (await instance!.jobs.get(jobId))!;
              assert.deepEqual(recovered.error, {
                code: "WORKER_INTERRUPTED",
                message: "Worker interrupted",
              });
              assert.deepEqual(recovered.checkpoint, { done: 1 });
              assert.equal(recovered.has_checkpoint, true);
              assert.equal(recovered.finished_at, null);
              assert.notEqual(recovered.lease_token, leaseToken);
              released.add(jobId);
            }
            if (mode === "error" && maxAttempts > 1) {
              await eventually(async () => {
                const retry = (await instance!.jobs.get(jobId))!;
                return retry.status === "pending" && retry.attempts === 5;
              });
              const retry = await status(jobId, "pending");
              assert.equal(retry.attempts, 5);
              assert.equal(retry.started_at, null);
              assert(new Date(retry.run_at!).getTime() <= Date.now() + 1100);
            }
            const completed = await status(
              jobId,
              cancelRequested ? "cancelled"
              : mode === "block" ? "succeeded"
              : "failed",
            );
            assert.equal(completed.stalled_count, 4);
            assert.equal(
              completed.attempts,
              cancelRequested ? 4 : 4 + (mode === "error" ? maxAttempts : 1),
            );
            assert.equal(completed.lease_token, null);
            assert.equal(completed.locked_until, null);
            if (!cancelRequested) assert(completed.started_at);
            if (mode === "error") {
              assert.deepEqual(completed.error, {
                name: Error.name,
                message: "Extraction failed after recovery",
              });
            } else if (mode === "permanent") {
              assert.deepEqual(completed.error, {
                name: Error.name,
                message: "Permanent failure",
              });
            } else if (cancelRequested) {
              assert.equal(
                seen.some(({ id }) => id === jobId),
                false,
              );
            }
          }
        },
      );
      await t.test(
        "graceful shutdown preserves checkpoints and both budgets across restarts and schema upgrades",
        async () => {
          definitions.process!.retry = { maxAttempts: 1, maxStalledCount: 0 };
          await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
          const { job } = await insert({ mode: "block" });
          await eventually(() => blocked.has(job.id));
          assert.equal((await instance!.jobs.get(job.id))!.max_attempts, 1);
          await db.none(
            `UPDATE ${queue} SET checkpoint = '{"done":1}', has_checkpoint = TRUE
              WHERE id = \${jobId}`,
            { jobId: job.id },
          );
          const { job: cancelledJob } = await insert({ mode: "block" });
          await eventually(() => blocked.has(cancelledJob.id));
          await instance!.jobs.cancel(cancelledJob.id);
          for (const restart of [1, 2]) {
            await instance!.destroy();
            instance = undefined;
            const [stopped] = await records("id = ${jobId}", { jobId: job.id });
            assert.equal(stopped!.status, "pending");
            assert.equal(stopped!.attempts, 0);
            assert.equal(stopped!.stalled_count, 0);
            assert.equal(stopped!.lease_token, null);
            assert.equal(stopped!.locked_until, null);
            assert.equal(stopped!.started_at, null);
            const [cancelled] = await records("id = ${jobId}", { jobId: cancelledJob.id });
            assert.equal(cancelled!.status, "cancelled");
            assert.equal(cancelled!.attempts, 1);
            assert.equal(cancelled!.stalled_count, 0);
            if (restart === 1) {
              /* Upgrade existing queue rows that predate these worker state columns. */
              await db.none(
                `ALTER TABLE ${queue} DROP COLUMN stalled_count, DROP COLUMN max_stalled_count,
                   DROP COLUMN started_at, DROP COLUMN child_jobs,
                   DROP COLUMN parent_job_id, DROP COLUMN after_tree_jobs,
                   DROP COLUMN initiated_by, DROP COLUMN run_as, DROP COLUMN logs,
                   ALTER COLUMN user_id TYPE TEXT`,
              );
            }
            instance = await prostgles<JobTestSchema>(options);
            await eventually(() => seen.filter(({ id }) => id === job.id).length === restart + 1);
            const recovered = (await instance.jobs.get(job.id))!;
            assert.equal(recovered.status, "running");
            assert(recovered.started_at);
            assert.equal(recovered.child_jobs, null);
            assert.equal(recovered.parent_job_id, null);
            assert.equal(recovered.after_tree_jobs, null);
            assert.equal(recovered.logs, null);
            assert.equal(recovered.attempts, 1);
            assert.equal(recovered.stalled_count, 0);
            assert.equal(recovered.max_stalled_count, restart === 1 ? 3 : 0);
            assert.deepEqual(recovered.checkpoint, { done: 1 });
            assert.equal(recovered.has_checkpoint, true);
            await db.none(`UPDATE ${queue} SET max_stalled_count = 0 WHERE id = \${jobId}`, {
              jobId: job.id,
            });
          }
          released.add(job.id);
          assert.equal((await status(job.id, "succeeded")).attempts, 1);
          definitions.process!.retry = { maxAttempts: 1 };
          await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
        },
      );
      await t.test("hooks and returning include database changes from job ID updates", async () => {
        await db.none(`CREATE FUNCTION update_linked_note() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.job_id IS DISTINCT FROM OLD.job_id AND NEW.note = 'skip link' THEN RETURN NULL; END IF;
            IF NEW.job_id IS DISTINCT FROM OLD.job_id THEN NEW.note := 'linked-' || NEW.job_id::text; END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER update_linked_note BEFORE UPDATE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION update_linked_note()`);
        try {
          const { row, job } = await insert();
          assert.equal(row.note, `linked-${job.id}`);
          await status(job.id, "succeeded");
          const unlinkedRow = await instance!.db[table].insert(
            { note: "skip link" },
            { returning: "*" },
          );
          assert.equal(unlinkedRow.job_id, null);
          const [unlinkedJob] = await records("target_row_pkey = ${targetRowPkey:json}", {
            targetRowPkey: { id: unlinkedRow.id },
          });
          await status(unlinkedJob!.id, "succeeded");
        } finally {
          await db.none(
            `DROP TRIGGER update_linked_note ON ${table}; DROP FUNCTION update_linked_note()`,
          );
        }
      });
      await t.test(
        "job links run normal hooks and reruns prevent only their own job recursion",
        async () => {
          const processJob = controlDefinitions.process;
          const originalOn = processJob.on;
          const beforeLinks: string[] = [];
          const afterLinks: string[] = [];
          const afterAllLinks: string[] = [];
          const committedLinks: string[] = [];
          let rejectLink = false;
          processJob.on = { ...originalOn, update: true };
          definitions.observeLink = defineJob({
            type: "row",
            table,
            on: { update: ["job_id"] },
            run: async () => {},
          });
          try {
            await instance!.update(
              {
                jobs: { tableName: queueName, definitions },
                tableHooks: {
                  ...options.tableHooks,
                  [table]: {
                    beforeEach: [
                      {
                        commands: { update: 1 },
                        changedFields: ["job_id"],
                        validate: ({ command, data }) => {
                          if (command !== "update") return;
                          if (rejectLink) throw new Error("Reject job link hook");
                          beforeLinks.push(String(data.job_id));
                          return { row: { ...data, note: "from link hook" } };
                        },
                      },
                    ],
                    afterEach: [
                      ...options.tableHooks![table]!.afterEach!,
                      {
                        commands: { insert: 1 },
                        validate: ({ row }) => {
                          assert(row.job_id);
                        },
                      },
                      {
                        commands: { update: 1 },
                        changedFields: ["job_id"],
                        validate: ({ row }) => {
                          afterLinks.push(row.job_id!);
                        },
                      },
                    ],
                    afterAll: [
                      {
                        commands: { update: 1 },
                        changedFields: ["job_id"],
                        validate: ({ rows }) => {
                          afterAllLinks.push(...rows.map((row) => row.job_id!));
                          return Promise.resolve();
                        },
                      },
                    ],
                    afterCommit: [
                      {
                        commands: { update: 1 },
                        changedFields: ["job_id"],
                        run: ({ rows }) => {
                          committedLinks.push(...rows.map((row) => row.job_id!));
                        },
                      },
                    ],
                  },
                },
              },
              true,
            );
            const { row, job } = await insert();
            assert.equal(row.note, "from link hook");
            await status(job.id, "succeeded");
            const rerun = await instance!.jobs.rerun(job.id, {}, { userId: aliceId });
            await status(rerun.jobId, "succeeded");
            const expectedLinks = [job.id, rerun.jobId];
            assert.deepEqual(beforeLinks, expectedLinks);
            assert.deepEqual(afterLinks, expectedLinks);
            assert.deepEqual(afterAllLinks, expectedLinks);
            assert.deepEqual(committedLinks, expectedLinks);
            const rowJobs = await records("target_row_pkey = ${targetRowPkey:json}", {
              targetRowPkey: { id: row.id },
            });
            assert.deepEqual(
              rowJobs.filter((job) => job.job_name === "process").map((job) => job.id),
              expectedLinks,
            );
            assert.deepEqual(
              rowJobs
                .filter((job) => job.job_name === "observeLink")
                .map((job) => job.initiated_by),
              [null, aliceId],
            );
            for (const rowJob of rowJobs) await status(rowJob.id, "succeeded");
            const beforeRejection = (await records()).length;
            rejectLink = true;
            await assert.rejects(insert({ note: "rejected by link hook" }), {
              message: "Reject job link hook",
            });
            assert.equal(await instance!.db[table].count({ note: "rejected by link hook" }), 0);
            assert.equal((await records()).length, beforeRejection);
          } finally {
            processJob.on = originalOn;
            delete definitions.observeLink;
            await instance!.update(
              {
                jobs: { tableName: queueName, definitions },
                tableHooks: options.tableHooks,
              },
              true,
            );
          }
        },
      );
      await t.test(
        "bound jobs read their transaction, roll back together and reject expired handlers",
        async () => {
          const { row, job } = await insert();
          await status(job.id, "succeeded");
          assert.throws(() => instance!.jobs.withTransaction(instance!.db), /active transaction/);
          const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
          for (const [rollback, useClientHandlers] of [
            [false, false],
            [true, false],
            [false, true],
            [true, true],
          ]) {
            let boundJobs: Jobs | undefined;
            let handlers: object | undefined;
            let rerunId = "";
            const runTransaction = useClientHandlers ? alice.withClientDbTx : instance!.db.tx;
            const transaction = runTransaction(async (dbx: object) => {
              handlers = dbx;
              const jobs = instance!.jobs.withTransaction(dbx);
              boundJobs = jobs;
              assert.throws(() => jobs.withTransaction({ ...dbx }), /active transaction/);
              rerunId = (await jobs.rerun(job.id)).jobId;
              assert.equal((await jobs.get(rerunId))!.status, "pending");
              assert.deepEqual(await jobs.get(rerunId, { userId: aliceId }), {
                id: rerunId,
                job_name: "process",
                status: "pending",
              });
              assert.equal(await instance!.jobs.get(rerunId), undefined);
              await jobs.cancel(rerunId);
              assert.equal((await jobs.get(rerunId))!.status, "cancelled");
              if (rollback) {
                try {
                  await jobs.cancel(randomUUID());
                } catch {
                  /* Caught job errors must still abort the transaction. */
                }
              }
            });
            if (rollback) await assert.rejects(transaction, /Job not found/);
            else await transaction;
            assert.equal(
              (await instance!.jobs.get(rerunId))?.status,
              rollback ? undefined : "cancelled",
            );
            assert(boundJobs && handlers);
            const completedHandlers = handlers;
            assert.throws(
              () => instance!.jobs.withTransaction(completedHandlers),
              /active transaction/,
            );
            await assert.rejects(boundJobs.get(job.id), /active transaction/);
            await assert.rejects(boundJobs.cancel(job.id), /active transaction/);
            await assert.rejects(boundJobs.rerun(job.id), /active transaction/);
            await assert.rejects(
              boundJobs.start("process", {}, { row: { id: row.id } }),
              /active transaction/,
            );
            await assert.rejects(
              boundJobs.control("process", {
                row: { id: row.id },
                operation: "rerun",
              }),
              /active transaction/,
            );
          }
        },
      );
      await t.test(
        "bound jobs keep their explicit transaction inside another transaction",
        async () => {
          const first = await insert();
          const second = await insert();
          await status(first.job.id, "succeeded");
          await status(second.job.id, "succeeded");
          let outerJobId = "";
          let innerJobId = "";
          await instance!.db.tx(async (outerDbx) => {
            const outerJobs = instance!.jobs.withTransaction(outerDbx);
            await assert.rejects(
              instance!.db.tx(async (innerDbx) => {
                const innerJobs = instance!.jobs.withTransaction(innerDbx);
                outerJobId = (await outerJobs.rerun(first.job.id)).jobId;
                innerJobId = (await innerJobs.rerun(second.job.id)).jobId;
                assert.equal(await outerJobs.get(innerJobId), undefined);
                assert.equal(await innerJobs.get(outerJobId), undefined);
                throw new Error("Roll back inner transaction");
              }),
              /Roll back inner transaction/,
            );
            assert.equal((await outerJobs.get(outerJobId))!.status, "pending");
          });
          await status(outerJobId, "succeeded");
          assert.equal(await instance!.jobs.get(innerJobId), undefined);
        },
      );
      await t.test(
        "standalone jobs in inner transaction callbacks survive outer rollback",
        async () => {
          const { job } = await insert();
          await status(job.id, "succeeded");
          const builder = (instance!.db.records as unknown as TableHandler).dboBuilder;
          for (const rollback of [false, true]) {
            let rerunId = "";
            await assert.rejects(
              instance!.db.tx(async () => {
                const inner = instance!.db.tx((_dbx, transaction) => {
                  const register =
                    rollback ?
                      builder.registerOnRollbackCallback
                    : builder.registerOnCommitCallback;
                  register(transaction, async () => {
                    rerunId = (await instance!.jobs.rerun(job.id)).jobId;
                  });
                  if (rollback) throw new Error("Roll back inner transaction");
                });
                if (rollback) await assert.rejects(inner, /Roll back inner transaction/);
                else await inner;
                assert(rerunId);
                throw new Error("Roll back outer transaction");
              }),
              /Roll back outer transaction/,
            );
            await status(rerunId, "succeeded");
          }
        },
      );
      await t.test(
        "detached reruns start a new transaction after their parent finishes",
        async () => {
          const { row, job } = await insert();
          await status(job.id, "succeeded");
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          let detachedRerun!: Promise<{ jobId: string }>;
          await instance!.db.tx(() => {
            detachedRerun = gate.then(() => instance!.jobs.rerun(job.id));
          });
          release();
          const { jobId } = await detachedRerun;
          await status(jobId, "succeeded");
          assert.equal((await instance!.db[table].findOne({ id: row.id }))!.job_id, jobId);
        },
      );
      await t.test(
        "manual jobs validate parameters, retry and inherit the starting user",
        async () => {
          const manual = defineJob({
            type: "manual",
            retention: "forever",
            params: { size: { jsonbSchema: { type: "number" }, default: 10 } },
            retry: { maxAttempts: 2, delayMs: 10 },
            run: async ({ row, params, user, dbo, run, checkpoint, progress, signal }) => {
              assert.equal(row, undefined);
              if (params.size === -2) throw new Error("Manual job failed");
              while (params.size === 99) {
                signal.throwIfAborted();
                await delay(10);
              }
              if (run.attempt === 1) {
                await checkpoint.set(params.size);
                throw new Error("Retry manual job");
              }
              assert.equal(run.reason, "retry");
              assert.equal(await checkpoint.get(), params.size);
              await progress(1, 1);
              return {
                size: params.size,
                userId: user?.id ?? null,
                hasOtherOwners: (await dbo.records.count({ owner: { $ne: aliceId } })) > 0,
              };
            },
          });
          definitions.manual = manual;
          const defineManualControl = createJobControlFunctionDefiner<JobTestSchema>()({ manual });
          const functions = options.functions!.members!.functions;
          let manualControlJobs: Jobs | undefined;
          let manualControlJobId: string | undefined;
          functions.startManualJob = defineManualControl({
            jobName: "manual",
            operation: ["startOrRetry", "rerun", "cancel"],
            run: async ({ operation, row, params, job, dbx, jobs }) => {
              assert.equal(row, undefined);
              assert(["startOrRetry", "rerun", "cancel"].includes(operation));
              assert.equal(job?.job_name ?? "manual", "manual");
              manualControlJobs = jobs;
              manualControlJobId = getExecution().job?.id;
              if (operation === "startOrRetry" && params.size === 98) {
                /* The outer control must reject and roll back a conflicting nested start. */
                assert(manualControlJobId);
                assert.equal(await jobs.get(manualControlJobId), undefined);
                assert.notEqual((await jobs.start("manual", params)).jobId, manualControlJobId);
              }
              if (params.size === -1) {
                await dbx.records.insert({
                  enabled: false,
                  note: "rejected manual control",
                });
                throw new Error("Manual preparation rejected");
              }
            },
          });
          functions.startManualWithoutPreparation = defineManualControl({
            jobName: "manual",
            operation: "startOrRetry",
          });
          functions.rerunManualJob = defineManualControl({
            jobName: "manual",
            operation: "rerun",
          });
          functions.cancelManualJob = defineManualControl({
            jobName: "manual",
            operation: "cancel",
          });
          try {
            await instance!.update(
              {
                jobs: { tableName: queueName, definitions },
                functions: options.functions,
              },
              true,
            );
            /* Wait for a worker tick to prove manual jobs are not enqueued automatically. */
            await delay(500);
            assert.equal((await records("job_name = 'manual'")).length, 0);
            await assert.rejects(instance!.jobs.start("missing"), /Unknown job: missing/);
            await assert.rejects(
              instance!.jobs.start("manual", { unknown: 1 }),
              /Unknown job parameter/,
            );
            await assert.rejects(
              instance!.jobs.start("manual", { size: "bad" }),
              /Invalid job parameter/,
            );
            await assert.rejects(
              instance!.jobs.start("manual", {}, { row: { id: 1 } }),
              /does not accept a row/,
            );
            const { jobId } = await instance!.jobs.start("manual");
            const completed = await status(jobId, "succeeded");
            assert.equal(completed.attempts, 2);
            assert.equal(completed.target_table, null);
            assert.deepEqual(completed.target_row_pkey, {});
            assert.equal(completed.occurrence, null);
            assert.deepEqual(completed.output, {
              size: 10,
              userId: null,
              hasOtherOwners:
                (await instance!.db.records.count({
                  owner: { $ne: aliceId },
                })) > 0,
            });
            const rerun = await instance!.jobs.rerun(jobId, { size: 20 });
            assert.deepEqual((await status(rerun.jobId, "succeeded")).params, {
              size: 20,
            });

            manual.runAs = "user";
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
            await assert.rejects(instance!.jobs.start("manual"), /requires a user/);
            const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
            const bob = await instance!.getClientDBHandlers({ userId: bobId }, undefined);
            assert.equal(bob.clientMethods.startManualJob, undefined);
            const combinedInput = alice.clientMethods.startManualJob!.inputSchema;
            assert(combinedInput && isFunctionInputUnion(combinedInput));
            assert.deepEqual(combinedInput, [
              {
                operation: { enum: ["startOrRetry"] },
                ...alice.clientMethods.startManualWithoutPreparation!.inputSchema,
              },
              {
                operation: { enum: ["rerun"] },
                ...alice.clientMethods.rerunManualJob!.inputSchema,
              },
              {
                operation: { enum: ["cancel"] },
                ...alice.clientMethods.cancelManualJob!.inputSchema,
              },
            ]);
            checkGeneratedTypes(
              (await instance!.getTSSchema()).tsSchema,
              `
              declare const control: GeneratedFunctionSchema["startManualJob"];
              control({ operation: "startOrRetry", params: { size: 2 } });
              control({ operation: "rerun", jobId: "id" });
              control({ operation: "cancel", jobId: "id" });
              /* @ts-expect-error Reruns require an existing job. */
              control({ operation: "rerun" });
              /* @ts-expect-error Cancellations cannot override parameters. */
              control({ operation: "cancel", jobId: "id", params: { size: 2 } });
            `,
            );
            assert.deepEqual(alice.clientMethods.startManualJob!.jobControl, {
              jobName: "manual",
              sourceRow: undefined,
              jobsTableName: queueName,
              operations: {
                startOrRetry: ["failed", "cancelled"],
                rerun: ["succeeded"],
                cancel: ["pending", "running"],
              },
            });
            assert.deepEqual(alice.clientMethods.cancelManualJob!.jobControl, {
              jobName: "manual",
              sourceRow: undefined,
              jobsTableName: queueName,
              operations: { cancel: ["pending", "running"] },
            });
            const startManual = (input: { jobId?: string; params?: { size: number } } = {}) =>
              alice.clientMethods.startManualJob!.run({
                ...input,
                operation: "startOrRetry",
              }) as Promise<{
                jobId: string;
              }>;
            const rerunManual = (input: { jobId: string; params?: { size: number } }) =>
              alice.clientMethods.startManualJob!.run({
                ...input,
                operation: "rerun",
              }) as Promise<{
                jobId: string;
              }>;
            await assert.rejects(
              alice.clientMethods.startManualJob!.run({
                operation: "startOrRetry",
                params: { size: "bad" },
              }),
            );
            await assert.rejects(
              alice.clientMethods.startManualJob!.run({
                operation: "startOrRetry",
                params: { unknown: 1 },
              }),
            );
            await assert.rejects(alice.clientMethods.cancelManualJob!.run({}));
            await assert.rejects(alice.clientMethods.rerunManualJob!.run({}));
            for (const operation of [undefined, "unknown", "cancel", "rerun"]) {
              await assert.rejects(alice.clientMethods.startManualJob!.run({ operation }));
            }
            const countBeforeRejectedControl = (await records()).length;
            await assert.rejects(
              startManual({ params: { size: -1 } }),
              /Manual preparation rejected/,
            );
            assert.equal(
              await instance!.db.records.count({
                note: "rejected manual control",
              }),
              0,
            );
            assert.equal((await records()).length, countBeforeRejectedControl);
            const defaultStart = await startManual();
            assert.equal((await status(defaultStart.jobId, "succeeded")).params!.size, 10);
            assert(manualControlJobs);
            await assert.rejects(manualControlJobs.get(defaultStart.jobId), /active transaction/);
            const explicit = await instance!.jobs.start(
              "manual",
              { size: 30 },
              { userId: aliceId },
            );
            const inherited = await startManual({ params: { size: 40 } });
            for (const [started, size] of [
              [explicit, 30],
              [inherited, 40],
            ] as const) {
              const result = await status(started.jobId, "succeeded");
              assert.equal(result.user_id, aliceId);
              assert.deepEqual(result.output, {
                size,
                userId: aliceId,
                hasOtherOwners: false,
              });
            }
            await assert.rejects(startManual({ jobId: inherited.jobId }), /not allowed/);
            await assert.rejects(
              alice.clientMethods.cancelManualJob!.run({
                jobId: inherited.jobId,
              }),
              /not allowed/,
            );
            await assert.rejects(rerunManual({ jobId }), /not readable/);
            const { job: rowJob } = await insert();
            await status(rowJob.id, "succeeded");
            await assert.rejects(rerunManual({ jobId: rowJob.id }), /does not match/);
            const rerunControl = await rerunManual({
              jobId: inherited.jobId,
              params: { size: 50 },
            });
            assert.equal((await status(rerunControl.jobId, "succeeded")).params!.size, 50);
            const failed = await startManual({ params: { size: -2 } });
            await status(failed.jobId, "failed");
            await assert.rejects(rerunManual({ jobId: failed.jobId }), {
              message:
                `Job "manual" (${failed.jobId}): "rerun" is not allowed while status is "failed". ` +
                "Allowed statuses: succeeded.",
            });
            const retried = await startManual({
              jobId: failed.jobId,
              params: { size: 60 },
            });
            await status(retried.jobId, "succeeded");
            const inheritedParams = await rerunManual({ jobId: retried.jobId });
            assert.equal((await status(inheritedParams.jobId, "succeeded")).params!.size, 60);
            manual.onConflict = "skip";
            const countBeforeNestedStart = (await records()).length;
            await assert.rejects(
              startManual({ params: { size: 98 } }),
              /Cannot skip an active job/,
            );
            assert.equal((await records()).length, countBeforeNestedStart);
            const running = await startManual({ params: { size: 99 } });
            assert.equal(manualControlJobId, running.jobId);
            await status(running.jobId, "running");
            await assert.rejects(startManual(), /Cannot skip an active job/);
            assert.deepEqual(
              await alice.clientMethods.startManualWithoutPreparation!.run({}),
              running,
            );
            assert.deepEqual(
              await instance!.jobs.start("manual", {}, { userId: aliceId }),
              running,
            );
            await assert.rejects(
              alice.clientMethods.startManualJob!.run({
                operation: "cancel",
                jobId: running.jobId,
                params: { size: 1 },
              }),
              /extra properties: params/,
            );
            await alice.clientMethods.startManualJob!.run({
              operation: "cancel",
              jobId: running.jobId,
            });
            await status(running.jobId, "cancelled");
            assert.equal(manualControlJobId, running.jobId);
            delete manual.onConflict;
            const resumed = await startManual({
              jobId: running.jobId,
              params: { size: 70 },
            });
            await status(resumed.jobId, "succeeded");
            delete manual.runAs;
            for (const rollback of [false, true]) {
              let startedId = "";
              const transaction = instance!.db.tx(async (dbx) => {
                const jobs = instance!.jobs.withTransaction(dbx);
                startedId = (await jobs.start("manual")).jobId;
                assert.equal((await jobs.get(startedId))!.status, "pending");
                assert.equal(await instance!.jobs.get(startedId), undefined);
                await jobs.cancel(startedId);
                if (rollback) {
                  await assert.rejects(
                    jobs.start("manual", { size: "bad" }),
                    /Invalid job parameter/,
                  );
                }
              });
              if (rollback) await assert.rejects(transaction, /Invalid job parameter/);
              else await transaction;
              assert.equal(
                (await instance!.jobs.get(startedId))?.status,
                rollback ? undefined : "cancelled",
              );
            }
            /* Rerun stays available without filter access to cancel_requested. */
            await instance!.update({
              publish: { [queueName]: { select: { fields: ["id", "job_name", "status"] } } },
              functions: getJobTableActions({
                jobs: options.jobs,
                functions: {
                  members: {
                    userFilter: { id: aliceId },
                    functions: { control: functions.startManualJob },
                  },
                },
              }),
            });
            const { clientDb, clientMethods } = await instance!.getClientDBHandlers(
              { userId: aliceId },
              undefined,
            );
            const run = await clientDb[queueName]!.findOne(
              { id: resumed.jobId },
              { select: { [ROW_ACTIONS_COLUMN]: 1 } },
            );
            assert.deepEqual(run?.[ROW_ACTIONS_COLUMN], ["control"]);
            const controls = getJobControls({ method: clientMethods.control!, target: "run" });
            const rerunAction = controls.find(({ operation }) => operation === "rerun");
            assert(rerunAction);
            /* Resolving a bound control again must not advertise other operations. */
            assert.deepEqual(
              getJobControls({ method: rerunAction.method, target: "run" }).map(
                ({ operation }) => operation,
              ),
              ["rerun"],
            );
          } finally {
            delete definitions.manual;
            delete functions.startManualJob;
            delete functions.startManualWithoutPreparation;
            delete functions.rerunManualJob;
            delete functions.cancelManualJob;
            await instance!.update(
              {
                jobs: { tableName: queueName, definitions },
                functions: options.functions,
                publish: options.publish,
              },
              true,
            );
          }
        },
      );
      await t.test(
        "on.after starts eligible children on the same row after either parent succeeds",
        async () => {
          const rowTrigger = { type: "row", table } satisfies RowTrigger<
            JobTestSchema,
            typeof table
          >;
          const previousRetry = definitions.process!.retry;
          definitions.process!.retry = { maxAttempts: 2, delayMs: 0 };
          definitions.alternate = defineJob({ ...rowTrigger, run: () => Promise.resolve() });
          definitions.child = defineJob({
            ...rowTrigger,
            on: { after: { process: "success", alternate: "success" } },
            when: { revision: 2 },
            run: ({ row }) => Promise.resolve(row.id),
          });
          const children = () => records("job_name = 'child'");
          try {
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
            const eligible = await insert({ revision: 2, mode: "retry" });
            const excluded = await insert({ revision: 3 });
            const failed = await insert({ revision: 2, mode: "permanent" });
            const cancelled = await insert({ revision: 2, mode: "block" });
            await status(cancelled.job.id, "running");
            await instance!.jobs.cancel(cancelled.job.id);
            await status(cancelled.job.id, "cancelled");
            await status(failed.job.id, "failed");
            await status(excluded.job.id, "succeeded");
            await status(eligible.job.id, "succeeded");
            await eventually(async () => (await children()).length === 1);
            const [firstChild] = await children();
            assert(firstChild);
            assert.deepEqual(firstChild.target_row_pkey, { id: eligible.row.id });
            await status(firstChild.id, "succeeded");
            const row = { id: eligible.row.id };
            const alternate = await instance!.jobs.start("alternate", {}, { row, userId: aliceId });
            await status(alternate.jobId, "succeeded");
            await eventually(async () => (await children()).length === 2);
            const automatic = await children();
            assert.equal(automatic.length, 2);
            assert(automatic.every((child) => child.target_row_pkey.id === row.id));
            assert(automatic.some((child) => child.user_id === aliceId));

            /* Fill a poll batch on one locked row while two workers deliver jobs on another row. */
            const sibling = defineJob({
              ...rowTrigger,
              on: { after: { process: "success" } },
              when: { enabled: false },
              run: async () => {},
            });
            const siblings = Array.from(
              { length: pendingChildBatchSize },
              (_, index) => [`sibling${index}`, sibling] as const,
            );
            const jobs = {
              tableName: queueName,
              definitions: { ...definitions, ...fromEntries(siblings) },
            } satisfies JobsOptions<JobTestSchema>;
            await instance!.update({ jobs }, true);
            other = await prostgles<JobTestSchema>({ ...options, jobs });
            const locked = await insert({ mode: "block", revision: 2 });
            const manualTarget = await insert({ enabled: false, revision: 2 });
            await eventually(() => blocked.has(locked.job.id));
            await db.tx(async (gate) => {
              await gate.one(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [locked.row.id]);
              released.add(locked.job.id);
              await status(locked.job.id, "succeeded");
              const target = { row: { id: manualTarget.row.id } };
              const manual = await instance!.jobs.start("child", {}, target);
              assert.equal((await status(manual.jobId, "succeeded")).output, manualTarget.row.id);
              const laterParent = await instance!.jobs.start("alternate", {}, target);
              await status(laterParent.jobId, "succeeded");
              await eventually(
                async () => (await instance!.jobs.get(laterParent.jobId))?.child_jobs === null,
              );
              const pending = (await instance!.jobs.get(locked.job.id))?.child_jobs;
              assert.equal(pending?.length, siblings.length + 1);
              const manualTargetChildren = (await children()).filter(
                (job) => job.target_row_pkey.id === manualTarget.row.id,
              );
              assert.equal(manualTargetChildren.length, 2);
            });
            await eventually(
              async () => (await instance!.jobs.get(locked.job.id))?.child_jobs === null,
            );
            const [child, ...duplicates] = (await children()).filter(
              (job) => job.target_row_pkey.id === locked.row.id,
            );
            assert(child);
            assert.equal(duplicates.length, 0);
            assert.equal((await status(child.id, "succeeded")).output, locked.row.id);
          } finally {
            await other?.destroy();
            other = undefined;
            definitions.process!.retry = previousRetry;
            delete definitions.child;
            delete definitions.alternate;
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
          }
        },
      );
      await t.test(
        "treeSettled reads completed files and defers the next import through all follow-ups",
        async (t) => {
          const parentTrigger = { type: "row", table: "users" } satisfies RowTrigger<
            JobTestSchema,
            "users"
          >;
          const importRecords = defineJob({
            ...parentTrigger,
            onConflict: "skip",
            run: async ({ dbo, row, run }) => {
              if (run.reason === "rerun") {
                return;
              }
              await dbo.records.insertMany(
                ["extract", "retry-description", "broken", "cancel"].map((mode) => ({
                  enabled: false,
                  owner: row.id,
                  mode,
                })),
              );
            },
          });
          const followUpTrigger = {
            ...parentTrigger,
            on: { after: { importRecords: "treeSettled" } },
          } satisfies RowTrigger<JobTestSchema, "users">;
          const { worker, runNext, deliver } = await setupJobTree(t, {
            importRecords,
            extract: defineJob({
              type: "row",
              table,
              on: { insert: true },
              when: { enabled: false },
              run: ({ row, fail }) => {
                if (row.mode === "broken") {
                  fail("Invalid document");
                }
                return Promise.resolve();
              },
            }),
            describe: defineJob({
              type: "row",
              table,
              on: { after: { extract: "success" } },
              retry: { maxAttempts: 2, delayMs: 0 },
              run: async ({ dbo, row, run }) => {
                if (row.mode === "retry-description" && run.attempt === 1) {
                  throw new Error("Retry description");
                }
                await dbo.records.update({ id: row.id }, { note: "described" });
              },
            }),
            resolve: defineJob({
              ...followUpTrigger,
              run: ({ dbo, row }) =>
                dbo.records.find(
                  { owner: row.id, note: "described" },
                  { select: ["id"], orderBy: { id: 1 } },
                ),
            }),
            report: defineJob({
              ...followUpTrigger,
              run: ({ row }) => Promise.resolve(row.id),
            }),
          });

          const start = () =>
            instance!.jobs.start("importRecords", {}, { row: { id: aliceId }, userId: aliceId });
          const parent = await start();
          await runNext("importRecords");
          const children = await records("parent_job_id = ${parentId}", {
            parentId: parent.jobId,
          });
          assert.equal(children.length, 4);
          assert.deepEqual(await start(), parent);
          importRecords.onConflict = "queue";
          const queued = await start();
          assert.notEqual(queued.jobId, parent.jobId);
          await deliver();
          assert.equal(await claimJob(worker, "importRecords"), undefined);
          const firstExtract = await runNext("extract");
          await deliver();
          assert.equal((await runNext("describe")).parent_job_id, firstExtract.id);
          await deliver();
          const followUpJobs = () => records("job_name IN ('resolve', 'report')");
          assert.equal((await followUpJobs()).length, 0);
          const secondExtract = await runNext("extract");
          const broken = await runNext("extract");
          assert.equal((await instance!.jobs.get(broken.id))?.status, "failed");
          const cancelled = children.at(-1);
          assert(cancelled);
          await instance!.jobs.cancel(cancelled.id);
          await deliver();
          const description = await runNext("describe");
          assert.equal(description.parent_job_id, secondExtract.id);
          await deliver();
          assert.equal((await followUpJobs()).length, 0);
          assert.equal((await runNext("describe")).id, description.id);
          await Promise.all([deliver(), deliver()]);
          const followUps = await followUpJobs();
          assert.deepEqual(followUps.map((job) => job.job_name).sort(), ["report", "resolve"]);
          importRecords.onConflict = "replace";
          const next = await instance!.jobs.rerun(parent.jobId);
          assert.equal((await instance!.jobs.get(queued.jobId))?.status, "cancelled");
          for (const job of followUps) {
            assert.equal(job.parent_job_id, parent.jobId);
            assert.equal(job.initiated_by, aliceId);
            assert.deepEqual(job.target_row_pkey, { id: aliceId });
            const claimed = await claimJob(worker, job.job_name);
            assert(claimed);
            await deliver();
            assert.equal(await claimJob(worker, "importRecords"), undefined);
            await runJob(worker, claimed, new AbortController(), () => false);
            assert.deepEqual(
              (await instance!.jobs.get(job.id))?.output,
              job.job_name === "report" ?
                aliceId
              : [firstExtract.target_row_pkey, secondExtract.target_row_pkey],
            );
            await deliver();
          }
          assert.equal((await runNext("importRecords")).id, next.jobId);
          /* An import with no children releases both follow-ups on the next tick. */
          await deliver();
          for (const name of ["resolve", "report"]) {
            assert.equal((await runNext(name)).parent_job_id, next.jobId);
          }
          await deliver();
          assert.equal((await instance!.jobs.get(next.jobId))?.after_tree_jobs, null);
        },
      );
      await t.test(
        "treeSettled rejects conflicts and prevents a follow-up queuing its own ancestor",
        async (t) => {
          const processJob = { ...controlDefinitions.process };
          processJob.onConflict = "reject";
          const followUp = defineJob({
            type: "row",
            table,
            on: { after: { process: "treeSettled" } },
            run: async ({ dbo, row }) => {
              await dbo.records.update({ id: row.id }, { revision: row.revision + 1 });
            },
          });
          const { worker, runNext, deliver } = await setupJobTree(t, {
            process: processJob,
            followUp,
          });
          const { job, row } = await insert();
          const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
          const rerun = () => alice.clientMethods.rerunRecord!.run({ row: { id: row.id } });
          await assert.rejects(instance!.jobs.rerun(job.id), /still active/);
          await runNext("process");
          await assert.rejects(rerun(), /still active/);
          await deliver();
          await assert.rejects(rerun(), /still active/);
          processJob.onConflict = "skip";
          assert.deepEqual(await rerun(), { jobId: job.id });
          processJob.onConflict = "queue";
          const child = await runNext("followUp");
          const failed = await instance!.jobs.get(child.id);
          assert.equal(failed?.status, "failed");
          assert.match(JSON.stringify(failed.error), /own ancestor/);
          await deliver();
          assert.equal(await claimJob(worker, "process"), undefined);
          processJob.onConflict = "reject";
          const next = await instance!.jobs.rerun(job.id);
          await instance!.jobs.cancel(next.jobId);
        },
      );
      await t.test(
        "treeSettled rejects cycles across rows and through a control being prepared",
        async (t) => {
          const trigger = { type: "row", table: "users" } satisfies RowTrigger<
            JobTestSchema,
            "users"
          >;
          const start = (id: string, jobs = instance!.jobs) =>
            jobs.start("sync", {}, { row: { id }, userId: aliceId });
          const { runNext, deliver } = await setupJobTree(t, {
            sync: defineJob({
              ...trigger,
              run: async ({ row }) => {
                await assert.rejects(start(row.id === aliceId ? bobId : aliceId), /own ancestor/);
              },
            }),
            prepare: defineJob({
              type: "manual",
              retention: "forever",
              run: async () => {},
            }),
            finish: defineJob({
              ...trigger,
              on: { after: { sync: "treeSettled" } },
              run: async ({ row }) => {
                await instance!.jobs.control("prepare", {
                  operation: "startOrRetry",
                  run: async ({ dbx }) => {
                    await start(row.id, instance!.jobs.withTransaction(dbx));
                  },
                });
              },
            }),
          });
          const roots = [await start(aliceId), await start(bobId)];
          for (const { jobId } of roots) {
            assert.equal((await runNext("sync")).id, jobId);
            assert.equal((await instance!.jobs.get(jobId))?.status, "succeeded");
          }
          await deliver();
          for (const { jobId } of roots) {
            const followUp = await runNext("finish");
            assert.equal(followUp.parent_job_id, jobId);
            const failed = await instance!.jobs.get(followUp.id);
            assert.equal(failed?.status, "failed");
            assert.match(JSON.stringify(failed.error), /own ancestor/);
          }
          await deliver();
          for (const { jobId } of roots) {
            assert.equal((await instance!.jobs.get(jobId))?.after_tree_jobs, null);
          }
        },
      );
      await t.test("treeSettled serializes shared follow-up trees", async (t) => {
        const trigger = { type: "row", table } satisfies RowTrigger<JobTestSchema, typeof table>;
        const { row } = await insert({ enabled: false });
        const start = (name: string) => instance!.jobs.start(name, {}, { row: { id: row.id } });
        const root = (otherName: string) =>
          defineJob({
            ...trigger,
            run: () => assert.rejects(start(otherName), /active tree/),
          });
        const { worker, runNext, deliver } = await setupJobTree(t, {
          first: root("second"),
          second: root("first"),
          finish: defineJob({
            ...trigger,
            on: { after: { first: "treeSettled", second: "treeSettled" } },
            run: async () => {},
          }),
          summary: defineJob({
            ...trigger,
            on: { after: { finish: "treeSettled" } },
            run: async () => {},
          }),
        });
        const first = await start("first");
        const second = await start("second");
        await runNext("first");
        assert.deepEqual((await instance!.jobs.get(first.jobId))?.after_tree_jobs, ["finish"]);
        await runNext("second");
        await deliver();
        for (const { jobId } of [first, second]) {
          const finish = await runNext("finish");
          assert.equal(finish.parent_job_id, jobId);
          await deliver();
          assert.equal(await claimJob(worker, "finish"), undefined);
          assert.equal((await runNext("summary")).parent_job_id, finish.id);
          /* Each tick closes one level, first finish and then its parent. */
          await deliver();
          await deliver();
          assert.equal((await instance!.jobs.get(jobId))?.after_tree_jobs, null);
        }
      });
      await t.test(
        "treeSettled waits for files and descriptions before automatic retries and explicit reruns",
        async (t) => {
          const trigger = { type: "row", table } satisfies RowTrigger<JobTestSchema, typeof table>;
          const importFiles = defineJob({
            ...trigger,
            onConflict: "skip",
            retry: { maxAttempts: 2, delayMs: 0 },
            run: async ({ row, run, fail, jobs }) => {
              if (run.reason !== "trigger") {
                return;
              }
              await jobs.start("readFile", {}, { row: { id: row.id } });
              if (row.mode === "pending") {
                throw new Error("Retry import");
              }
              if (row.mode === "cancelled") {
                await jobs.cancel(run.id);
                return;
              }
              fail("Partial import");
            },
          });
          const { worker, runNext, deliver } = await setupJobTree(t, {
            importFiles,
            readFile: defineJob({ ...trigger, run: async () => {} }),
            describeFile: defineJob({
              ...trigger,
              on: { after: { readFile: "success" } },
              run: async () => {},
            }),
            summarize: defineJob({
              ...trigger,
              on: { after: { importFiles: "treeSettled" } },
              run: async () => {},
            }),
          });
          for (const outcome of ["pending", "failed", "cancelled"] as const) {
            const { row } = await insert({ enabled: false, mode: outcome });
            const first = await instance!.jobs.start("importFiles", {}, { row: { id: row.id } });
            await runNext("importFiles");
            assert.equal((await instance!.jobs.get(first.jobId))?.status, outcome);
            const automaticRetry = outcome === "pending";
            const retry = automaticRetry ? first : await instance!.jobs.rerun(first.jobId);
            assert.equal(retry.jobId === first.jobId, automaticRetry);
            assert.equal(await claimJob(worker, "importFiles"), undefined);
            const file = await runNext("readFile");
            assert.equal(file.parent_job_id, first.jobId);
            /* The description keeps the tree open both before and after dispatch. */
            assert.equal(await claimJob(worker, "importFiles"), undefined);
            await deliver();
            assert.equal(await claimJob(worker, "importFiles"), undefined);
            assert.equal((await runNext("describeFile")).parent_job_id, file.id);
            await deliver();
            assert.equal(await claimJob(worker, "summarize"), undefined);
            const retried = await runNext("importFiles");
            assert.equal(retried.id, retry.jobId);
            assert.equal(retried.attempts, automaticRetry ? 2 : 1);
            await deliver();
            assert.equal((await runNext("summarize")).parent_job_id, retry.jobId);
            await deliver();
            assert.equal(await claimJob(worker, "summarize"), undefined);
          }
        },
      );
      await t.test(
        "a worker without the follow-up cannot queue a persisted tree's root",
        async (t) => {
          const { worker, runNext, deliver } = await setupJobTree(t, {
            child: defineJob({
              type: "row",
              table,
              on: { after: { process: "success" } },
              run: async ({ row }) => {
                await instance!.jobs.start("process", {}, { row: { id: row.id } });
              },
            }),
            finish: defineJob({
              type: "row",
              table,
              on: { after: { process: "treeSettled" } },
              run: async () => {},
            }),
          });
          const { job } = await insert();
          await runNext("process");
          const configuredJobs = worker.opts.jobs!.definitions;
          const { finish } = configuredJobs;
          assert(finish);
          delete configuredJobs.finish;
          await worker.jobs.validate();
          await deliver();
          const child = await runNext("child");
          const failed = await instance!.jobs.get(child.id);
          assert.equal(failed?.status, "failed");
          assert.match(JSON.stringify(failed.error), /active tree/);
          configuredJobs.finish = finish;
          await worker.jobs.validate();
          await deliver();
          assert.equal((await runNext("finish")).parent_job_id, job.id);
          await deliver();
          assert.equal((await instance!.jobs.get(job.id))?.after_tree_jobs, null);
        },
      );
      await t.test("treeSettled leaves unknown follow-ups queued", async (t) => {
        const followUp = defineJob({
          type: "row",
          table,
          on: { after: { process: "treeSettled" } },
          run: async () => {},
        });
        const { worker, runNext, deliver } = await setupJobTree(t, {
          newFollowUp: followUp,
          existingFollowUp: followUp,
        });
        const { job } = await insert();
        assert.equal((await runNext("process")).id, job.id);
        const configuredJobs = worker.opts.jobs!.definitions;
        const newFollowUp = configuredJobs.newFollowUp;
        assert(newFollowUp);
        delete configuredJobs.newFollowUp;
        await deliver();
        assert.equal((await runNext("existingFollowUp")).parent_job_id, job.id);
        await deliver();
        assert.deepEqual((await instance!.jobs.get(job.id))?.child_jobs, ["newFollowUp"]);
        assert.equal((await records("job_name = 'newFollowUp'")).length, 0);
        configuredJobs.newFollowUp = newFollowUp;
        await deliver();
        assert.equal((await runNext("newFollowUp")).parent_job_id, job.id);
        await deliver();
        assert.equal((await instance!.jobs.get(job.id))?.after_tree_jobs, null);
      });
      await t.test("skip reuses another parent's job outside a job tree", async (t) => {
        const startChild = (jobs = instance!.jobs) =>
          jobs.start("sharedChild", {}, { row: { id: aliceId } });
        const parent = defineJob({
          type: "manual",
          retention: "forever",
          run: async () => [await startChild(), await startChild()],
        });
        const sharedChild = defineJob({
          type: "row",
          table: "users",
          onConflict: "skip",
          run: async () => {},
        });
        const { runNext, deliver } = await setupJobTree(t, {
          parent,
          sharedChild,
          importFiles: defineJob({
            type: "row",
            table: "users",
            run: async () => {
              await assert.rejects(startChild(), /different parent/i);
              /* A control's preparation runs before its job has a database row. */
              await assert.rejects(
                instance!.jobs.control("parent", {
                  operation: "startOrRetry",
                  run: async ({ dbx }) => {
                    await startChild(instance!.jobs.withTransaction(dbx));
                  },
                }),
                /different parent/i,
              );
              await instance!.jobs.start("parent");
            },
          }),
          summary: defineJob({
            type: "row",
            table: "users",
            on: { after: { importFiles: "treeSettled" } },
            run: async () => {},
          }),
        });
        await instance!.jobs.start("parent");
        const first = await runNext("parent");
        const child = await startChild();
        assert.deepEqual((await instance!.jobs.get(first.id))?.output, [child, child]);
        await instance!.jobs.start("parent");
        const second = await runNext("parent");
        assert.deepEqual((await instance!.jobs.get(second.id))?.output, [child, child]);
        await instance!.jobs.start("importFiles", {}, { row: { id: aliceId }, userId: aliceId });
        const root = await runNext("importFiles");
        assert.equal((await instance!.jobs.get(root.id))?.status, "succeeded");
        const nested = await runNext("parent");
        const rejected = await instance!.jobs.get(nested.id);
        assert.equal(rejected?.status, "failed");
        assert.match(JSON.stringify(rejected.error), /different parent/i);
        assert.equal((await runNext("sharedChild")).parent_job_id, first.id);
        await deliver();
        assert.equal((await runNext("summary")).parent_job_id, root.id);
        await deliver();
      });
      await t.test("on.after and linked writes inherit the user and initiator", async () => {
        const { row: source } = await insert({ enabled: false, owner: bobId });
        const { row: related } = await insert({ enabled: false, owner: bobId });
        const parent = defineJob({
          type: "row",
          table,
          runAs: { userId: bobId },
          run: async () => {},
        });
        const linked = defineJob({
          type: "row",
          table,
          on: { update: ["revision"], after: { parent: "success" } },
          jobIdColumn: "job_id",
          runAs: "user",
          run: ({ row }) => Promise.resolve(row.id),
        });
        try {
          await instance!.update(
            {
              jobs: { tableName: queueName, definitions: { ...definitions, parent, linked } },
              tableHooks: {
                ...options.tableHooks,
                [table]: {
                  afterEach: [
                    {
                      commands: { update: 1 },
                      changedFields: ["job_id"],
                      validate: async ({ row, dbx }) => {
                        if (row.id === source.id) {
                          await dbx.records.update({ id: related.id }, { revision: 2 });
                        }
                      },
                    },
                  ],
                },
              },
            },
            true,
          );
          const { jobId } = await instance!.jobs.start(
            "parent",
            {},
            { row: { id: source.id }, userId: aliceId },
          );
          assert.equal((await status(jobId, "succeeded")).user_id, aliceId);
          await eventually(
            async () => !!(await instance!.db.records.findOne({ id: related.id }))?.job_id,
          );
          for (const { id } of [source, related]) {
            const row = await instance!.db.records.findOne({ id });
            assert(row?.job_id);
            const child = await instance!.jobs.get(row.job_id);
            assert.equal(child?.user_id, bobId);
            assert.equal(child.initiated_by, aliceId);
            assert.equal((await status(row.job_id, "succeeded")).output, id);
          }
        } finally {
          await instance!.update({ jobs: options.jobs, tableHooks: options.tableHooks }, true);
        }
      });
      await t.test(
        "on.after resumes on a replacement worker and a rejected child leaves siblings running",
        async () => {
          const { row } = await insert({ enabled: false });
          let parentRuns = 0;
          let interruptLink: (() => Promise<void>) | undefined;
          const attempts: string[] = [];
          const childTrigger = {
            type: "row",
            table,
            on: { after: { parent: "success" } },
          } satisfies RowTrigger<JobTestSchema, typeof table>;
          const jobs = {
            tableName: queueName,
            definitions: {
              ...definitions,
              parent: defineJob({
                type: "row",
                table,
                on: { update: true },
                retry: { maxAttempts: 2 },
                run: () => {
                  parentRuns++;
                  return Promise.resolve(row.id);
                },
              }),
              linked: defineJob({
                ...childTrigger,
                jobIdColumn: "job_id",
                run: async () => {},
              }),
              rejected: defineJob({ ...childTrigger, run: async () => {} }),
              userOnly: defineJob({ ...childTrigger, runAs: "user", run: async () => {} }),
              eligible: defineJob({
                ...childTrigger,
                when: { revision: 2 },
                run: async () => {},
              }),
              excluded: defineJob({
                ...childTrigger,
                when: { revision: 1 },
                run: async () => {},
              }),
              observer: defineJob({
                type: "row",
                table,
                on: { update: ["job_id"] },
                run: async () => {},
              }),
            },
          };
          const tableHooks = {
            ...options.tableHooks,
            [queueName]: {
              afterEach: [
                {
                  commands: { insert: 1 },
                  validate: async ({ row, tx, onRollback }) => {
                    if (row.job_name === "linked") await interruptLink?.();
                    if (row.job_name !== "rejected") return;
                    attempts.push(row.status);
                    if (row.status === "failed") throw new Error("Reject failure record");
                    onRollback(() => {
                      attempts.push("rollback");
                    });
                    await tx.none("SELECT 1 / 0");
                  },
                },
              ],
            },
          } satisfies NonNullable<typeof options.tableHooks>;
          try {
            await instance!.update({ jobs, tableHooks }, true);
            const { worker, runNext } = await pauseJobWorker();
            const { jobId } = await instance!.jobs.start("parent", {}, { row: { id: row.id } });
            await runNext("parent");
            const parent = await status(jobId, "succeeded");
            assert.equal(parent.output, row.id);
            assert.deepEqual(parent.child_jobs, [
              "linked",
              "rejected",
              "userOnly",
              "eligible",
              "excluded",
            ]);
            const rowJobs = () => records("target_row_pkey = ${row:json}", { row: { id: row.id } });
            assert.equal((await rowJobs()).length, 1);
            const unrelated = await insert({ enabled: false });
            let linking = false;
            interruptLink = async () => {
              linking = true;
              await eventually(() => worker.destroyed);
              worker.checkNotDestroyed();
            };
            await db.tx(async (gate) => {
              await gate.one(`SELECT id FROM ${queue} WHERE id = $1 FOR UPDATE`, [jobId]);
              worker.jobs.start();
              const observer = await instance!.jobs.start(
                "observer",
                {},
                { row: { id: unrelated.row.id } },
              );
              await status(observer.jobId, "succeeded");
              assert.equal(linking, false);
            });
            await eventually(() => linking);
            await instance!.destroy();
            instance = undefined;
            interruptLink = undefined;
            const [interrupted] = await records("id = ${jobId}", { jobId });
            assert.deepEqual(interrupted?.child_jobs, parent.child_jobs);
            await db.none(`UPDATE ${table} SET revision = 2 WHERE id = $1`, [row.id]);
            executionErrors.length = 0;
            instance = await prostgles<JobTestSchema>({ ...options, jobs, tableHooks });
            await eventually(async () => (await instance!.jobs.get(jobId))?.child_jobs === null);
            const runs = await rowJobs();
            assert.deepEqual(runs.map((r) => r.job_name).sort(), [
              "eligible",
              "linked",
              "parent",
              "userOnly",
            ]);
            for (const run of runs) {
              assert.equal(run.parent_job_id, run.id === jobId ? null : jobId);
              if (run.job_name === "userOnly") {
                assert.equal(run.status, "failed");
                assert.equal(run.attempts, 0);
                assert.deepEqual(run.finished_at, run.created_at);
                assert.match(JSON.stringify(run.error), /requires a user/);
                assert.equal(executionErrors.length, 1);
                const [failure] = executionErrors;
                assert.equal(failure?.type, "job");
                assert.equal(failure.operationName, run.job_name);
                assert(failure.error instanceof Error);
                assert.deepEqual(run.error, {
                  name: failure.error.name,
                  message: failure.error.message,
                });
              } else {
                await status(run.id, "succeeded");
              }
              if (run.job_name === "linked") {
                assert.equal((await instance.db.records.findOne({ id: row.id }))?.job_id, run.id);
              }
            }
            assert.deepEqual(attempts, ["pending", "rollback", "failed"]);
            assert.equal(parentRuns, 1);
            assert.equal((await instance.jobs.get(jobId))?.attempts, 1);
          } finally {
            if (instance)
              await instance.update({ jobs: options.jobs, tableHooks: options.tableHooks }, true);
            else instance = await prostgles<JobTestSchema>(options);
          }
        },
      );
      await t.test(
        "manual row starts validate and link rows atomically without automatic triggers",
        async () => {
          const processJob = controlDefinitions.process;
          const originalOn = processJob.on;
          delete processJob.on;
          try {
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
            const { row } = await insert();
            await instance!.db.records.update({ id: row.id }, { revision: 2 });
            assert.equal(
              (
                await records("target_row_pkey = ${row:json}", {
                  row: { id: row.id },
                })
              ).length,
              0,
            );
            await assert.rejects(instance!.jobs.start("process"), /primary key is unavailable/);
            await assert.rejects(
              instance!.jobs.start("process", {}, { row: {} }),
              /primary key is unavailable/,
            );
            await assert.rejects(
              instance!.jobs.start("process", {}, { row: { id: -1 } }),
              /Job row is unavailable/,
            );
            const disabled = await insert({ enabled: false });
            await assert.rejects(
              instance!.jobs.start("process", {}, { row: { id: disabled.row.id } }),
              /does not satisfy its trigger condition/,
            );
            const { jobId } = await instance!.jobs.start(
              "process",
              { size: 25 },
              { row: { id: row.id } },
            );
            assert.equal((await instance!.db.records.findOne({ id: row.id }))!.job_id, jobId);
            assert.deepEqual((await status(jobId, "succeeded")).params, {
              size: 25,
            });
            assert.equal(seen.find(({ id }) => id === jobId)!.revision, 2);
            assert.equal(seen.find(({ id }) => id === jobId)!.reason, "trigger");

            const beforeRollback = (await records()).length;
            await assert.rejects(
              instance!.db.tx(async (dbx) => {
                await instance!.jobs
                  .withTransaction(dbx)
                  .start("process", {}, { row: { id: row.id } });
                throw new Error("Rollback manual start");
              }),
              /Rollback manual start/,
            );
            rejectHook = true;
            await assert.rejects(instance!.jobs.start("process", {}, { row: { id: row.id } }), {
              message: "Reject row",
            });
            rejectHook = false;
            assert.equal((await records()).length, beforeRollback);
            assert.equal((await instance!.db.records.findOne({ id: row.id }))!.job_id, jobId);

            definitions.unlinked = defineJob({
              type: "row",
              table,
              run: ({ row }) => Promise.resolve({ revision: row.revision }),
            });
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
            const unlinked = await instance!.jobs.start("unlinked", {}, { row: { id: row.id } });
            assert.deepEqual((await status(unlinked.jobId, "succeeded")).output, {
              revision: 2,
            });
            assert.equal((await instance!.db.records.findOne({ id: row.id }))!.job_id, jobId);

            /* Published controls also work when all automatic row triggers are disabled. */
            const alice = await instance!.getClientDBHandlers({ userId: aliceId }, undefined);
            const { row: controlledRow } = await insert({
              mode: "block",
              owner: aliceId,
            });
            const controlInput = { row: { id: controlledRow.id } };
            const controlled = (await alice.clientMethods.controlRecord!.run({
              ...controlInput,
              operation: "startOrRetry",
            })) as {
              jobId: string;
            };
            await status(controlled.jobId, "running");
            await alice.clientMethods.cancelRecord!.run(controlInput);
            await status(controlled.jobId, "cancelled");
            const retried = (await alice.clientMethods.controlRecord!.run({
              ...controlInput,
              operation: "startOrRetry",
            })) as {
              jobId: string;
            };
            released.add(retried.jobId);
            await status(retried.jobId, "succeeded");
            const rerunControl = (await alice.clientMethods.rerunRecord!.run(controlInput)) as {
              jobId: string;
            };
            released.add(rerunControl.jobId);
            await status(rerunControl.jobId, "succeeded");
            assert.equal(
              (await instance!.db.records.findOne({ id: controlledRow.id }))!.job_id,
              rerunControl.jobId,
            );
            assert.equal(
              (
                await records("target_row_pkey = ${row:json}", {
                  row: { id: controlledRow.id },
                })
              ).length,
              3,
            );

            processJob.on = { ...originalOn, update: true };
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
            const beforeAutomatic = (await records()).length;
            const started = await instance!.jobs.start("process", {}, { row: { id: row.id } });
            await status(started.jobId, "succeeded");
            assert.equal((await records()).length, beforeAutomatic + 1);
          } finally {
            rejectHook = false;
            delete definitions.unlinked;
            processJob.on = originalOn;
            await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
          }
        },
      );
      await t.test(
        "schedules deduplicate across workers, respect read access and support timezones",
        async () => {
          const scheduled: string[] = [];
          const brokenSchedule = defineJob({
            type: "schedule",
            cron: "* * * * * *",
            retention: { succeeded: "forever" },
            runAs: "user",
            run: async () => {},
          });
          definitions.brokenSchedule = brokenSchedule;
          await assert.rejects(
            instance!.update({ jobs: { tableName: queueName, definitions } }, true),
            /Scheduled job brokenSchedule cannot runAs user/,
          );
          delete brokenSchedule.runAs;
          rejectSchedule = true;
          definitions.schedule = defineJob({
            type: "schedule",
            cron: "* * * * * *",
            retention: { succeeded: "forever" },
            run: async ({ row, run, progress }) => {
              assert.equal(row, undefined);
              assert.deepEqual(getExecution().invocations, [
                {
                  type: "function",
                  id: run.id,
                  functionName: "schedule",
                  runAs: null,
                  relatedRecords: [],
                },
              ]);
              scheduled.push(run.id);
              await progress(1, 1);
            },
          });
          await instance!.update({ jobs: { tableName: queueName, definitions } }, true);
          other = await prostgles<JobTestSchema>(options);
          await eventually(() => scheduled.length >= 2);
          const { job } = await insert();
          await status(job.id, "succeeded");
          assert.equal((await records("job_name = 'brokenSchedule'")).length, 0);
          rejectSchedule = false;
          await eventually(
            async () =>
              (await records("job_name = 'brokenSchedule' AND status = 'succeeded'")).length > 0,
          );
          const occurrences = await records("job_name = 'schedule'");
          assert.equal(
            new Set(occurrences.map((job) => String(job.occurrence))).size,
            occurrences.length,
          );
          assert.equal(
            await instance!.jobs.get(occurrences[0]!.id, { userId: aliceId }),
            undefined,
          );
          assert.equal(
            (await instance!.jobs.get(occurrences[0]!.id, { userId: adminId }))!.id,
            occurrences[0]!.id,
          );
          const schedule = parseCronSchedule({
            type: "schedule",
            cron: "30 9 * * MON-FRI",
            timezone: "Europe/London",
          });
          assert(schedule(new Date("2026-07-06T08:30:00Z")));
          assert.equal(schedule(new Date("2026-07-06T09:30:00Z")), undefined);
          assert(schedule(new Date("2026-12-07T09:30:00Z")));
          assert.throws(() => parseCronSchedule({ type: "schedule", cron: "bad" }));
          assert.throws(() =>
            parseCronSchedule({ type: "schedule", cron: "* * * * *", timezone: "bad" }),
          );
        },
      );
    } finally {
      for (const id of blocked) released.add(id);
      await other?.destroy();
      await instance?.destroy();
      await db.$pool.end();
      await parentDb.none(`DROP DATABASE ${database} WITH (FORCE)`);
    }
  });
};

type JobTestRow = {
  id: number;
  revision: number;
  enabled: boolean;
  owner: string;
  mode: string | null;
  note: string | null;
  job_id: string | null;
  updated: Date | null;
};
type JobTestSchema = {
  users: { columns: { id: string; type: string } };
  records: { columns: JobTestRow; insertColumns: Partial<JobTestRow> };
  [queue: `queue_${string}`]: {
    columns: JobRecord & { child_name: string | null };
    insertColumns: JobInsertRecord & { child_name?: string | null };
  };
};

const withoutTimestamp = (line: string | null | undefined) => line?.slice(line.indexOf(" ") + 1);

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const eventually = async (check: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    assert(Date.now() < deadline, "Timed out waiting for job");
    await delay(20);
  }
};

const waitForControlClaims = (gate: pgPromise.ITask<{}>, count: number, table = "records") =>
  eventually(async () => {
    await gate.one("SELECT pg_stat_clear_snapshot()");
    const waiting = await gate.one<{ count: number }>(
      `SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()
     AND wait_event_type = 'Lock' AND query ILIKE $1`,
      [`%${table}%FOR UPDATE%`],
    );
    return waiting.count >= count;
  });
