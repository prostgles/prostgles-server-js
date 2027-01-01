import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  createJobDefiner,
  type JobRetention,
  type JobStatus,
  type ProstglesInitOptions,
  type ScheduleTrigger,
} from "prostgles-server";
import { Prostgles, type DB } from "prostgles-server/dist/Prostgles";
import { getConnectionDetails } from "prostgles-server/dist/DboBuilder/runSql/getAdminClient";
import * as cronSchedule from "prostgles-server/dist/Jobs/cronSchedule";
import * as jobClaims from "prostgles-server/dist/Jobs/claimJob";
import { enqueueSchedules } from "prostgles-server/dist/Jobs/enqueueSchedules";
import { validateJobDefinitions } from "prostgles-server/dist/Jobs/getJobDefinition";
import * as jobParams from "prostgles-server/dist/Jobs/getJobParams";
import { getJobRetention } from "prostgles-server/dist/Jobs/getJobRetention";
import { pruneJobs } from "prostgles-server/dist/Jobs/pruneJobs";
import * as pendingJobs from "prostgles-server/dist/Jobs/startPendingJobs";

export const testJobRetention = async (parentDb: DB) => {
  await test("scheduled job retention", { timeout: 30_000 }, async (context) => {
    const database = `retention_${randomUUID().replaceAll("-", "")}`;
    await parentDb.none(`CREATE DATABASE ${database}`);
    const defineJob = createJobDefiner<void, unknown>();
    const retained = defineJob({
      type: "schedule",
      cron: "0 0 31 2 *",
      retention: "forever",
      run: async () => {},
    });
    const other = defineJob({
      type: "schedule",
      cron: "0 0 31 2 *",
      retention: {},
      run: async () => {},
    });
    const options = {
      dbConnection: {
        ...getConnectionDetails(parentDb),
        database,
      } as ProstglesInitOptions["dbConnection"],
      onReady: () => {},
      jobs: { tableName: "retention_queue", definitions: { retained, other } },
      tableConfig: {
        records: {
          columns: { id: "SERIAL PRIMARY KEY", job_id: "UUID REFERENCES retention_queue(id)" },
        },
      },
    } satisfies ProstglesInitOptions;
    const prostgles = new Prostgles(options);
    const instances: Awaited<ReturnType<typeof prostgles.init>>[] = [];
    const initWorker = async (worker: Prostgles) => {
      const result = await worker.init(() => {}, { type: "init" });
      instances.push(result);
      return result;
    };
    try {
      const result = await initWorker(prostgles);
      const db = prostgles.db!;
      const enqueueWithFreshSchedules = async () =>
        enqueueSchedules(prostgles, (await validateJobDefinitions(prostgles)).schedules);
      const insertRun = async (
        status: JobStatus,
        age: string,
        jobName = "retained",
        targetTable: string | null = null,
      ) => {
        const id = randomUUID();
        await db.none(
          `INSERT INTO retention_queue (
            id, job_name, target_table, target_row_pkey, params, status, max_attempts, delay_ms,
            backoff, finished_at, error, run_at, lease_token, locked_until
          ) VALUES (
            \${id}, \${jobName}, \${targetTable}, '{}', '{}', \${status}, 3, 1000, 'fixed',
            CASE WHEN \${status} IN ('pending', 'running') THEN NULL
              ELSE clock_timestamp() - \${age}::interval END,
            CASE WHEN \${status} = 'failed' THEN '{"message":"Failed"}'::jsonb END,
            clock_timestamp() + interval '1 day',
            CASE WHEN \${status} = 'running' THEN \${id}::uuid END,
            CASE WHEN \${status} = 'running' THEN clock_timestamp() + interval '1 day' END
          )`,
          { id, jobName, targetTable, status, age },
        );
        return id;
      };
      const remainingIds = async () =>
        (await db.any<{ id: string }>("SELECT id FROM retention_queue WHERE target_table IS NULL"))
          .map(({ id }) => id)
          .sort();
      context.beforeEach(async () => {
        await prostgles.jobs.stop();
        await db.none("DELETE FROM retention_queue WHERE target_table IS NULL");
        retained.retention = {};
        other.retention = {};
        await prostgles.jobs.validate();
      });

      await context.test("rejects custom indexes that would be replaced by job indexes", () => {
        const worker = new Prostgles({
          ...options,
          tableConfig: {
            retention_queue: {
              indexes: { retention_queue_running: { columns: "target_row_pkey", unique: true } },
            },
          },
        });
        assert.throws(() => worker.mergedTableConfig, /Index retention_queue_running is reserved/);
      });

      await context.test("job index conflicts preserve existing unique indexes", async () => {
        const { tableConfigurator } = prostgles;
        assert(tableConfigurator);
        const schemaDb = tableConfigurator.db;
        const checkUniqueIndex = (tableName: string) =>
          schemaDb.one(
            `SELECT 1 FROM pg_index WHERE indexrelid = 'retention_queue_running'::regclass
              AND indrelid = $1::regclass AND indisunique`,
            [tableName],
          );
        await schemaDb.none(`
          DROP INDEX retention_queue_running;
          CREATE UNIQUE INDEX retention_queue_running ON retention_queue (job_name, target_row_pkey)
            WHERE status = 'running'`);
        try {
          await assert.rejects(
            tableConfigurator.init(),
            /Index retention_queue_running is reserved/,
          );
          await checkUniqueIndex("retention_queue");

          await schemaDb.none(`
            DROP INDEX retention_queue_running;
            CREATE UNIQUE INDEX retention_queue_running ON records (job_id)`);
          prostgles.opts.tableConfig = {
            ...options.tableConfig,
            retention_queue: { replaceUniqueIndexes: true },
          };
          await assert.rejects(tableConfigurator.init(), { code: "42P07" });
          await checkUniqueIndex("records");
        } finally {
          prostgles.opts.tableConfig = options.tableConfig;
          await schemaDb.none("DROP INDEX retention_queue_running");
          await tableConfigurator.init();
        }
      });

      await context.test("polling skips future jobs and active leases", async () => {
        const jobNames = Object.keys(options.jobs.definitions);
        const poll = () => jobClaims.getJobNamesToClaim(prostgles, jobNames);
        const delayed = await insertRun("pending", "0 days");
        const running = await insertRun("running", "0 days", "other");
        assert.deepEqual(await poll(), new Set());
        await db.none("UPDATE retention_queue SET run_at = now() WHERE id = ${delayed}", {
          delayed,
        });
        assert.deepEqual(await poll(), new Set(["retained"]));
        await db.none(
          `UPDATE retention_queue SET locked_until = now() - interval '1 second',
             cancel_requested = TRUE WHERE id = \${running}`,
          { running },
        );
        assert.deepEqual(await poll(), new Set(jobNames));
      });

      await context.test("stopping during child dispatch skips polling", async (t) => {
        const poll = t.mock.method(jobClaims, "getJobNamesToClaim");
        await new Promise<void>((resolve) => {
          const stopDuringDispatch: typeof pendingJobs.startPendingJobs = () => {
            resolve(prostgles.jobs.stop());
            return Promise.resolve(0);
          };
          t.mock.method(pendingJobs, "startPendingJobs", stopDuringDispatch);
          prostgles.jobs.start();
        });
        assert.equal(poll.mock.callCount(), 0);
      });

      await context.test("stopping during an empty poll skips retention cleanup", async (t) => {
        retained.retention = { succeeded: { maxCount: 0 } };
        await prostgles.jobs.validate();
        const jobId = await insertRun("succeeded", "1 day");
        const { getJobNamesToClaim } = jobClaims;
        await new Promise<void>((resolve) => {
          const stopDuringPoll: typeof getJobNamesToClaim = (...args) => {
            const candidates = getJobNamesToClaim(...args);
            resolve(prostgles.jobs.stop());
            return candidates;
          };
          t.mock.method(jobClaims, "getJobNamesToClaim", stopDuringPoll);
          prostgles.jobs.start();
        });
        assert.deepEqual(await remainingIds(), [jobId]);
      });

      await context.test("jobs can finish while destroy waits for schema cleanup", async (t) => {
        const { jobId } = await result.jobs.rerun(await insertRun("succeeded", "1 day"));
        const worker = new Prostgles(options);
        const workerResult = await initWorker(worker);
        const { schemaWatch } = worker;
        assert(schemaWatch);
        const { destroy } = schemaWatch;
        const waitForJob: typeof destroy = async () => {
          await eventually(async () => (await result.jobs.get(jobId))?.status !== "running");
          await destroy();
        };
        t.mock.method(schemaWatch, "destroy", waitForJob);
        await new Promise<boolean>((resolve) => {
          const finishDuringShutdown: typeof retained.run = () => {
            resolve(workerResult.destroy());
            return Promise.resolve();
          };
          t.mock.method(retained, "run", finishDuringShutdown);
        });
        const completed = await result.jobs.get(jobId);
        assert.equal(completed?.status, "succeeded");
        assert.equal(completed.attempts, 1);
      });

      await context.test(
        "validates interval strings, numeric ages and counts during configuration",
        async () => {
          const validPolicies: JobRetention[] = [
            "forever",
            ...["1ms", "1s", "90m", "1h", "7d", "1w", "1 hour 30 minutes", "P1DT2H", "forever"].map(
              (succeeded) => ({ succeeded }),
            ),
            { succeeded: { maxAge: 60_000, maxCount: 2 } },
            { succeeded: { maxCount: 0 }, cancelled: "forever" },
            {},
          ];
          for (const policy of validPolicies) {
            retained.retention = policy;
            await prostgles.jobs.validate();
          }
          const invalidPolicies: JobRetention[] = [
            ...[
              "",
              "nonsense",
              "0d",
              "-1h",
              "infinity",
              "999999999999999999999 days",
              "1d'; SELECT 1; --",
            ].map((succeeded) => ({ succeeded })),
            ...[0, -1, Infinity, NaN, "forever"].map((maxAge) => ({
              succeeded: { maxAge },
            })),
            ...[-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].map((maxCount) => ({
              succeeded: { maxCount },
            })),
          ];
          for (const policy of invalidPolicies) {
            retained.retention = policy;
            await assert.rejects(prostgles.jobs.validate(), /Invalid job retention for retained/);
          }
          retained.retention = { succeeded: "invalid interval" };
          await assert.rejects(
            prostgles.refreshDBO(),
            /Invalid job retention for retained.succeeded/,
          );
          retained.retention = { succeeded: "7d" };
          await prostgles.refreshDBO();
          await prostgles.jobs.stop();
        },
      );

      await context.test('"forever" preserves all terminal history', async () => {
        retained.retention = "forever";
        const expected = [
          await insertRun("succeeded", "100 days"),
          await insertRun("failed", "100 days"),
          await insertRun("cancelled", "100 days"),
        ].sort();
        const policies = await getJobRetention(prostgles);
        assert.deepEqual(policies, []);
        await pruneJobs(prostgles, policies);
        assert.deepEqual(await remainingIds(), expected);
      });

      await context.test(
        "worker cleanup applies age or count limits and preserves active, omitted and linked runs",
        async () => {
          retained.retention = {
            succeeded: { maxAge: "7d", maxCount: 2 },
            failed: "30d",
            cancelled: "forever",
          };
          other.retention = { succeeded: { maxCount: 1 } };
          await insertRun("succeeded", "8 days");
          await insertRun("succeeded", "3 hours");
          const successes = [
            await insertRun("succeeded", "2 hours"),
            await insertRun("succeeded", "1 hour"),
          ];
          await insertRun("failed", "31 days");
          const failure = await insertRun("failed", "2 days");
          const cancelled = await insertRun("cancelled", "100 days");
          const pending = await insertRun("pending", "100 days");
          const running = await insertRun("running", "100 days");
          await insertRun("succeeded", "2 days", "other");
          const otherSuccess = await insertRun("succeeded", "1 day", "other");
          const omitted = await insertRun("failed", "100 days", "other");
          const linked = await insertRun("succeeded", "100 days", "retained", "records");
          await db.none("INSERT INTO records (job_id) VALUES (${linked})", { linked });
          await prostgles.jobs.validate();
          prostgles.jobs.start();
          const expected = [
            ...successes,
            failure,
            cancelled,
            pending,
            running,
            otherSuccess,
            omitted,
          ].sort();
          await eventually(
            async () => JSON.stringify(await remainingIds()) === JSON.stringify(expected),
          );
          await prostgles.jobs.stop();
          assert(await result.jobs.get(linked));
        },
      );

      await context.test("numeric age retention also removes completed manual reruns", async () => {
        retained.retention = { succeeded: { maxAge: 1000 } };
        const original = await insertRun("succeeded", "2 days");
        const { jobId } = await result.jobs.rerun(original);
        await prostgles.jobs.validate();
        prostgles.jobs.start();
        await eventually(async () => (await result.jobs.get(jobId))?.status === "succeeded");
        await prostgles.jobs.stop();
        assert.equal(await result.jobs.get(original), undefined);
        assert.equal((await result.jobs.get(jobId))!.occurrence, null);
        await db.none(
          "UPDATE retention_queue SET finished_at = clock_timestamp() - interval '2 seconds' WHERE id = ${jobId}",
          { jobId },
        );
        await pruneJobs(prostgles, await getJobRetention(prostgles));
        assert.equal(await result.jobs.get(jobId), undefined);
      });

      await context.test("manual jobs preserve links to unfinished descendants", async () => {
        const manual = defineJob({
          type: "manual",
          retention: "forever",
          run: async () => {},
        });
        prostgles.opts.jobs!.definitions.manual = manual;
        try {
          await prostgles.jobs.validate();
          const { jobId } = await result.jobs.start("manual");
          prostgles.jobs.start();
          await eventually(async () => (await result.jobs.get(jobId))?.status === "succeeded");
          await prostgles.jobs.stop();
          manual.retention = { succeeded: { maxCount: 0 } };
          const parentId = await insertRun("succeeded", "1 hour", "other", "records");
          const childId = await insertRun("pending", "0 days");
          await db.none(
            `UPDATE retention_queue SET parent_job_id = \${parentId} WHERE id = \${jobId};
             UPDATE retention_queue SET parent_job_id = \${jobId} WHERE id = \${childId}`,
            { parentId, jobId, childId },
          );
          const policies = await getJobRetention(prostgles);
          await pruneJobs(prostgles, policies);
          assert(await result.jobs.get(jobId));
          await result.jobs.cancel(childId);
          await pruneJobs(prostgles, policies);
          assert.equal(await result.jobs.get(jobId), undefined);
        } finally {
          await prostgles.jobs.stop();
          delete prostgles.opts.jobs!.definitions.manual;
        }
      });

      await context.test(
        "cleanup uses bounded batches across workers and skips locked rows",
        async () => {
          retained.retention = { succeeded: { maxCount: 0 }, failed: "1d" };
          const template = await insertRun("succeeded", "2 days");
          await db.none(
            `INSERT INTO retention_queue (id, job_name, target_row_pkey, params, status, max_attempts, delay_ms, backoff, finished_at)
           SELECT gen_random_uuid(), job_name, target_row_pkey, params, status, max_attempts, delay_ms, backoff, finished_at
           FROM retention_queue CROSS JOIN generate_series(1, 1004) WHERE id = \${template}`,
            { template },
          );
          const policies = await getJobRetention(prostgles);
          await pruneJobs(prostgles, policies);
          assert.equal((await remainingIds()).length, 5);
          const lockedId = await insertRun("failed", "2 days");
          const secondWorker = new Prostgles(options);
          const secondResult = await initWorker(secondWorker);
          await secondWorker.jobs.stop();
          await db.tx(async (transaction) => {
            await transaction.one(
              "SELECT id FROM retention_queue WHERE id = ${lockedId} FOR UPDATE",
              { lockedId },
            );
            await Promise.all([pruneJobs(prostgles, policies), pruneJobs(secondWorker, policies)]);
            assert.deepEqual(await remainingIds(), [lockedId]);
          });
          await pruneJobs(prostgles, policies);
          assert.deepEqual(await remainingIds(), []);
          await secondResult.destroy();
        },
      );

      await context.test(
        "pruning preserves current occurrences and fresh schedulers do not replay pruned occurrences",
        async () => {
          retained.cron = "* * * * *";
          retained.retention = { succeeded: { maxCount: 0 } };
          try {
            await enqueueWithFreshSchedules();
            const [jobId] = await remainingIds();
            assert(jobId);
            await db.none(
              "UPDATE retention_queue SET status = 'succeeded', finished_at = clock_timestamp() WHERE id = ${jobId}",
              { jobId },
            );
            await pruneJobs(prostgles, await getJobRetention(prostgles));
            await enqueueWithFreshSchedules();
            assert.deepEqual(await remainingIds(), [jobId]);
            await db.none(
              "UPDATE retention_queue SET occurrence = date_trunc('minute', clock_timestamp()) - interval '2 minutes' WHERE id = ${jobId}",
              { jobId },
            );
            await pruneJobs(prostgles, await getJobRetention(prostgles));
            assert.deepEqual(await remainingIds(), []);
            await enqueueWithFreshSchedules();
            const remainingRun = await db.one<{ id: string; current: boolean }>(
              "SELECT id, occurrence >= date_trunc('minute', clock_timestamp()) AS current FROM retention_queue WHERE target_table IS NULL",
            );
            assert.notEqual(remainingRun.id, jobId);
            assert(remainingRun.current);
          } finally {
            retained.cron = "0 0 31 2 *";
          }
        },
      );

      await context.test(
        "enqueues first occurrences delayed past their minute with finite and forever retention",
        async (testContext) => {
          retained.retention = { succeeded: { maxCount: 0 } };
          other.retention = "forever";
          const { occurrence: occurrenceTimestamp } = await db.one<{
            occurrence: string;
          }>("SELECT date_trunc('minute', clock_timestamp()) - interval '2 minutes' AS occurrence");
          const occurrence = new Date(occurrenceTimestamp);
          /* Simulate the database clock advancing after each occurrence was selected. */
          const parse = testContext.mock.method(
            cronSchedule,
            "parseCronSchedule",
            () => () => occurrence,
          );
          const { schedules } = await validateJobDefinitions(prostgles);
          await enqueueSchedules(prostgles, schedules);
          await enqueueSchedules(prostgles, schedules);
          assert.equal(parse.mock.callCount(), schedules.length);
          assert.equal((await remainingIds()).length, 2);
          assert.deepEqual(
            schedules.map((schedule) => schedule.lastOccurrence),
            [occurrence, occurrence],
          );
          await enqueueWithFreshSchedules();
          assert.equal((await remainingIds()).length, 2);
        },
      );

      await context.test(
        "cleanup preserves an old occurrence while a delayed scheduler is preparing its enqueue",
        async (testContext) => {
          retained.retention = { succeeded: { maxCount: 0 } };
          const jobId = await insertRun("succeeded", "2 days");
          const { occurrence: occurrenceTimestamp } = await db.one<{
            occurrence: string;
          }>(
            "UPDATE retention_queue SET occurrence = date_trunc('minute', clock_timestamp()) - interval '2 minutes' WHERE id = ${jobId} RETURNING occurrence",
            { jobId },
          );
          const occurrence = new Date(occurrenceTimestamp);
          const parseCronSchedule = cronSchedule.parseCronSchedule;
          testContext.mock.method(cronSchedule, "parseCronSchedule", (trigger: ScheduleTrigger) =>
            trigger === retained ? () => occurrence : parseCronSchedule(trigger),
          );
          const { schedules } = await validateJobDefinitions(prostgles);
          const policies = await getJobRetention(prostgles);
          const getJobParams = jobParams.getJobParams;
          testContext.mock.method(
            jobParams,
            "getJobParams",
            async (...parameters: Parameters<typeof getJobParams>) => {
              /* Run cleanup on another connection before enqueueJob acquires its lock. */
              await pruneJobs(prostgles, policies);
              assert.deepEqual(await remainingIds(), [jobId]);
              return getJobParams(...parameters);
            },
          );
          await enqueueSchedules(prostgles, schedules);
          const schedule = schedules.find(({ name }) => name === "retained");
          assert.deepEqual(schedule?.lastOccurrence, occurrence);
          assert.deepEqual(await remainingIds(), [jobId]);
          await pruneJobs(prostgles, policies);
          assert.deepEqual(await remainingIds(), []);
        },
      );
    } finally {
      for (const instance of instances.reverse()) await instance.destroy();
      await parentDb.none(`DROP DATABASE ${database} WITH (FORCE)`);
    }
  });
};

const eventually = async (check: () => Promise<boolean>) => {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    assert(Date.now() < deadline, "Timed out waiting for job retention");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
