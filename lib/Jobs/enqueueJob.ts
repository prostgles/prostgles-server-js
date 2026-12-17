import { stableStringify } from "prostgles-types";
import { randomUUID } from "node:crypto";
import type { Prostgles } from "../Prostgles";
import { getJobDefinition } from "./getJobDefinition";
import type { JobInsertRecord, JobRecord, JobTransaction, RuntimeJobDefinition } from "./JobTypes";
import { getJobTableHandler } from "./getJobTableHandler";
import { getJobParams } from "./getJobParams";

/** Enqueue configured jobs inside the trigger, start or rerun transaction. */
export const enqueueJob = async (
  prostgles: Prostgles,
  transaction: JobTransaction,
  name: string,
  targetRowPkey: JobRecord["target_row_pkey"],
  options: {
    jobId?: string;
    userId?: string;
    params?: Record<string, unknown>;
    reason?: "trigger" | "rerun";
    isAfterJobsLink?: true;
    /** Cron slot timestamp for deduplication; omitted for row-triggered jobs and manual reruns. */
    occurrence?: Date;
  } = {},
) => {
  const definition = getJobDefinition(prostgles.opts.jobs, name);
  if (definition.runAs === "user" && !options.userId) {
    throw new Error(`User job ${name} requires a user`);
  }
  const params = await getJobParams(prostgles, definition.params, options.params ?? {});
  const jobs = getJobTableHandler(prostgles, transaction);
  const table = definition.trigger.type === "row" ? definition.trigger.table : null;
  const tableSQL = prostgles.jobs.tableSQL;
  const jobIdColumn =
    definition.trigger.type === "row" ? definition.trigger.jobIdColumn : undefined;
  const rowTable = jobIdColumn !== undefined && table !== null ? transaction.dbx[table] : undefined;
  const targetRowFilter =
    table !== null && prostgles.isMedia(table) ?
      { id: targetRowPkey.id }
    : {
        $and: Object.entries(targetRowPkey).map(([column, value]) => ({
          [column]: { $eq: value },
        })),
      };
  if (rowTable && options.reason === "rerun") {
    /* Match row-trigger lock ordering: the target row before the job advisory lock. */
    await rowTable.find(targetRowFilter, { select: "", limit: null, forUpdate: true });
  }
  const setJobId = async (jobId: string) => {
    if (!rowTable || jobIdColumn === undefined) {
      return { jobId, targetRow: undefined };
    }
    const targetRow = await rowTable.update(
      targetRowFilter,
      { [jobIdColumn]: jobId },
      { returning: "*", multi: false },
      undefined,
      options.isAfterJobsLink ? { skipJobTriggers: true } : undefined,
    );
    return { jobId, targetRow: targetRow || undefined };
  };
  /* Serialize conflicts for this row without serializing writes to unrelated rows. */
  await transaction.t.one("SELECT pg_advisory_xact_lock(hashtextextended(${advisoryLockKey}, 0))", {
    advisoryLockKey: stableStringify([tableSQL, name, table, targetRowPkey]),
  });
  if (options.occurrence) {
    const existing = await jobs.findOne(
      { job_name: name, occurrence: options.occurrence.toISOString() },
      { select: { id: 1 } },
    );
    if (existing) {
      return { jobId: existing.id, targetRow: undefined };
    }
  }
  if (definition.onConflict === "skip") {
    const active = await jobs.findOne(
      {
        $and: [
          { job_name: name, target_table: table, target_row_pkey: targetRowPkey },
          { $or: [{ status: "pending" }, { status: "running" }] },
        ],
      },
      { select: { id: 1 }, orderBy: { created_at: 1 } },
    );
    if (active) {
      if (options.jobId && definition.trigger.type !== "manual") {
        throw new Error("Cannot skip an active job when a job ID is supplied");
      }
      return setJobId(active.id);
    }
  } else if (definition.onConflict === "replace") {
    await transaction.t.none(
      `
      UPDATE ${tableSQL} 
      SET 
        cancel_requested = TRUE,
        status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END,
        finished_at = CASE WHEN status = 'pending' THEN clock_timestamp() ELSE finished_at END
      WHERE 
        job_name = \${jobName}
        AND target_table IS NOT DISTINCT FROM \${targetTable}
        AND target_row_pkey = \${targetRowPkey:json}
        AND status IN ('pending', 'running')`,
      { jobName: name, targetTable: table, targetRowPkey },
    );
  }
  const execution = prostgles.getExecution();
  const job = getNewJob({
    name,
    definition,
    targetRowPkey,
    userId: options.userId,
    initiatedBy: execution ? execution.initiatedBy : (options.userId ?? null),
    id: options.jobId,
  });
  await jobs.insert({
    ...job,
    params,
    occurrence: options.occurrence?.toISOString() ?? null,
    reason: options.reason ?? "trigger",
  });
  return setJobId(job.id);
};

export const getNewJob = ({
  name,
  definition: { trigger, retry },
  targetRowPkey,
  userId,
  initiatedBy,
  id = randomUUID(),
}: {
  name: string;
  definition: RuntimeJobDefinition;
  targetRowPkey: JobRecord["target_row_pkey"];
  userId: string | undefined;
  initiatedBy: JobRecord["initiated_by"];
  id?: string;
}) =>
  ({
    id,
    job_name: name,
    target_table: trigger.type === "row" ? trigger.table : null,
    target_row_pkey: targetRowPkey,
    params: {},
    user_id: userId ?? null,
    initiated_by: initiatedBy,
    max_attempts: retry?.maxAttempts ?? 1,
    max_stalled_count: retry?.maxStalledCount ?? 3,
    delay_ms: retry?.delayMs ?? 1000,
    backoff: retry?.backoff ?? "fixed",
  }) satisfies JobInsertRecord;
