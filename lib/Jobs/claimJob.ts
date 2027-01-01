import { randomUUID } from "node:crypto";
import type { Prostgles } from "../Prostgles";
import type { JobRecord } from "./JobTypes";
import { hasUnsettledDescendantsSQL } from "./advanceJobTrees";
import { getJobDefinition } from "./getJobDefinition";
import { getJobTableHandler } from "./getJobTableHandler";
import { jobTableConfig, retryableStatusesSQL } from "./jobTableConfig";

export type ClaimedJob = NonNullable<Awaited<ReturnType<typeof claimJob>>>;
export const jobLeaseDurationSQL = "interval '30 seconds'";

export const claimJob = async (prostgles: Prostgles, name: string) => {
  const tableSQL = prostgles.jobs.tableSQL;
  return prostgles.dboBuilder.getTX(async (dbx, t) => {
    const jobs = getJobTableHandler(prostgles, { dbx, t });
    await t.one("SELECT pg_advisory_xact_lock(hashtextextended(${advisoryLockKey}, 0))", {
      advisoryLockKey: JSON.stringify([tableSQL, name]),
    });
    const stalledJobs = await t.any<Pick<JobRecord, "status" | "error">>(
      `UPDATE ${tableSQL} j
      SET
        status = CASE
          WHEN cancel_requested THEN 'cancelled'
          WHEN stalled_count >= max_stalled_count THEN 'failed'
          ELSE 'pending'
        END,
        stalled_count = stalled_count + 1,
        error = jsonb_build_object('code', 'WORKER_INTERRUPTED', 'message', 'Worker interrupted'),
        lease_token = NULL,
        locked_until = NULL,
        started_at = CASE
          WHEN cancel_requested OR stalled_count >= max_stalled_count THEN started_at
        END,
        run_at = CASE
          WHEN cancel_requested OR stalled_count >= max_stalled_count THEN run_at
          ELSE clock_timestamp() + LEAST(2147483647, delay_ms::numeric *
            CASE WHEN backoff = 'exponential' THEN power(2::numeric, LEAST(stalled_count, 1024)) ELSE 1 END
          ) * interval '1 millisecond'
        END,
        finished_at = CASE
          WHEN cancel_requested OR stalled_count >= max_stalled_count THEN clock_timestamp()
        END
      WHERE j.job_name = \${jobName} AND ${expiredLeaseSQL}
      RETURNING status, error`,
      { jobName: name },
    );
    for (const job of stalledJobs) {
      if (job.status === "failed") {
        prostgles.dboBuilder.registerOnCommitCallback(t, () => {
          /* The next job's lease is already running. Let its heartbeat start immediately. */
          void prostgles.logExecutionError("job", name, job.error);
        });
      }
    }
    const count = await jobs.count({ job_name: name, status: "running" });
    const definition = getJobDefinition(prostgles.opts.jobs, name);
    const concurrency = definition.concurrency ?? 1;
    if (+count >= concurrency) return;
    const { runAs } = definition;
    const earlierRun = "(parent.created_at, parent.id) < (j.created_at, j.id)";
    /* Explicit statuses let PostgreSQL use the partial indexes for retries and reruns. */
    const treeConflict =
      prostgles.jobs.isTreeRoot(name) ?
        `OR (((parent.status = 'pending' AND parent.id = j.id)
               OR (parent.status IN (${retryableStatusesSQL}) AND ${earlierRun}))
             AND ${hasUnsettledDescendantsSQL(tableSQL)})`
      : "";
    const claimed = await t.oneOrNone<Extract<JobRecord, { status: "running" }>>(
      `
      WITH next_job AS (
        SELECT j.id FROM ${tableSQL} j
        WHERE j.job_name = \${jobName} AND ${readyJobSQL}
          AND NOT EXISTS (
            SELECT 1 FROM ${tableSQL} parent
            WHERE parent.job_name = j.job_name
              AND parent.target_table IS NOT DISTINCT FROM j.target_table
              AND parent.target_row_pkey = j.target_row_pkey
              AND (
                parent.status = 'running' OR parent.after_tree_jobs IS NOT NULL
                OR (parent.status = 'pending' AND ${earlierRun})
                ${treeConflict}
              )
          )
        ORDER BY j.created_at, j.id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE ${tableSQL} j SET status = 'running', attempts = attempts + 1,
        started_at = clock_timestamp(), warnings = NULL,
        run_as = CASE WHEN \${runAsCaller} THEN j.user_id ELSE \${fixedUserId} END,
        lease_token = \${leaseToken}, locked_until = clock_timestamp() + ${jobLeaseDurationSQL}
      FROM next_job WHERE j.id = next_job.id RETURNING j.*
    `,
      {
        jobName: name,
        leaseToken: randomUUID(),
        runAsCaller: runAs === "user",
        fixedUserId: typeof runAs === "object" ? runAs.userId : null,
      },
    );
    if (!claimed) {
      return;
    }
    return { ...claimed, definition };
  });
};

/* Check all definitions in one read. Claims recheck eligibility under the per-job lock. */
export const getJobNamesToClaim = async (prostgles: Prostgles, jobNames: string[]) => {
  if (!prostgles.db) {
    throw new Error("Database is not initialized");
  }
  /* Separate lookups let PostgreSQL use each status's partial index. */
  const hasJob = (condition: string) => `EXISTS (
    SELECT 1 FROM ${prostgles.jobs.tableSQL} j
    WHERE j.job_name = configured.job_name AND ${condition}
  )`;
  const candidates = await prostgles.db.any<Pick<JobRecord, "job_name">>(
    `SELECT job_name FROM unnest(\${jobNames}::text[]) AS configured(job_name)
     WHERE ${hasJob(readyJobSQL)} OR ${hasJob(expiredLeaseSQL)}`,
    { jobNames },
  );
  return new Set(candidates.map(({ job_name }) => job_name));
};

const readyJobSQL = `${jobTableConfig.indexes.pending.where} AND run_at <= statement_timestamp()`;
const expiredLeaseSQL = `${jobTableConfig.indexes.running.where} AND locked_until < statement_timestamp()`;
