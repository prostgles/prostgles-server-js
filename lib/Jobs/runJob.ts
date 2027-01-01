import type { Prostgles } from "../Prostgles";
import { createExecutionContext } from "../ExecutionContext";
import { jobLeaseDurationSQL, type ClaimedJob } from "./claimJob";
import { getJobContext } from "./getJobContext";
import type { JobContext, JobRecord, JobValue, ParamsSchema } from "./JobTypes";
import {
  assertJobValue,
  getJobRowFilter,
  jobError,
  NULL_CHARACTER,
  PermanentJobError,
} from "./jobUtils";

export const runJob = async (
  prostgles: Prostgles,
  job: ClaimedJob,
  controller: AbortController,
  stopping: () => boolean,
) => {
  const db = prostgles.db;
  if (!db) throw new Error("Database is not initialized");
  const tableSQL = prostgles.jobs.tableSQL;
  const { definition } = job;
  const claim = { jobId: job.id, leaseToken: job.lease_token };
  const owned =
    "id = ${jobId} AND lease_token = ${leaseToken} AND status = 'running' AND locked_until > clock_timestamp()";
  const write = async (
    set: string,
    { message, ...values }: Record<string, unknown> & { message?: string | null },
  ) => {
    controller.signal.throwIfAborted();
    const result = await db.oneOrNone<{ id?: string }>(
      `UPDATE ${tableSQL} SET ${set} WHERE ${owned} AND NOT cancel_requested RETURNING id`,
      { ...claim, ...values, message: message && replaceNullCharacters(message) },
    );
    if (!result) {
      controller.abort(new Error("Job cancelled or lease lost"));
      controller.signal.throwIfAborted();
    }
  };
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let heartbeatWork = Promise.resolve();
  let finished = false;
  const scheduleHeartbeat = () => {
    if (finished) {
      return;
    }
    heartbeat = setTimeout(() => {
      /* Keep the connection so a due renewal never queues behind another pool checkout. */
      heartbeatWork = db
        .task(async (task) => {
          type Cancellation = Pick<JobRecord, "cancel_requested">;
          const lease = await task.oneOrNone<Cancellation & { renew: boolean }>(
            `SELECT cancel_requested, locked_until <= clock_timestamp() + ${jobLeaseDurationSQL} * 2 / 3 AS renew
             FROM ${tableSQL}
             WHERE ${owned}`,
            claim,
          );
          const row =
            lease?.renew ?
              await task.oneOrNone<Cancellation>(
                `UPDATE ${tableSQL}
                 SET locked_until = clock_timestamp() + ${jobLeaseDurationSQL}
                 WHERE ${owned}
                 RETURNING cancel_requested`,
                claim,
              )
            : lease;
          if (!row || row.cancel_requested) {
            controller.abort(new Error("Job cancelled or lease lost"));
          }
        })
        .catch((error: unknown) => controller.abort(error))
        .finally(scheduleHeartbeat);
    }, 250);
    heartbeat.unref();
  };
  scheduleHeartbeat();
  let failure: { error: unknown } | undefined;
  let output: JobValue = null;
  try {
    controller.signal.throwIfAborted();
    if (definition.timeoutMs) {
      timeout = setTimeout(
        () => controller.abort(new Error("Job timed out")),
        definition.timeoutMs,
      );
      timeout.unref();
    }
    const context = await getJobContext(prostgles, job);
    const rowJob = definition.type === "row" ? definition : undefined;
    const table = rowJob && prostgles.dboBuilder.dboMap.get(rowJob.table);
    const row =
      table &&
      (await context.dbo[table.name]?.findOne?.(getJobRowFilter(table, job.target_row_pkey)));
    if (rowJob && !row) {
      throw new PermanentJobError("Job row is missing or not permitted");
    }
    const progress = async (done: number, total: number, message?: string | null) => {
      await write(
        "progress_numeric = ${progress:json}" +
          (message === undefined ? "" : ", progress_message = ${message}"),
        { progress: validateProgress({ done, total }), message },
      );
    };
    const isRetry = job.attempts > 1;
    const appendLog = async (
      messages: readonly string[],
      milestone?: { message: string; progress: JobRecord["progress_numeric"] | undefined },
    ) => {
      if (!messages.length) {
        return;
      }
      const timestamp = new Date().toISOString();
      const prefix = isRetry ? `${timestamp} [attempt ${job.attempts}]` : timestamp;
      const entries = messages.slice(-maxJobLogEntries).map((line) => {
        const text =
          line.length > maxJobLogMessageLength ?
            `${line.slice(0, maxJobLogMessageLength - 1)}…`
          : line;
        return `${prefix} ${replaceNullCharacters(text)}`;
      });
      /* Keep only the tail that fits alongside this batch, in the same lease-checked update. */
      await write(
        "logs = logs[cardinality(logs) - ${keep} + 1:] || ${entries}::text[]" +
          (milestone ? ", progress_message = ${message}" : "") +
          (milestone?.progress ? ", progress_numeric = ${progress:json}" : ""),
        {
          keep: maxJobLogEntries - entries.length,
          entries,
          message: milestone?.message,
          progress: milestone?.progress && validateProgress(milestone.progress),
        },
      );
    };
    const jobContext: JobContext<void, string | undefined, ParamsSchema, unknown> = {
      ...context,
      jobs: prostgles.jobs.api,
      row,
      params: job.params,
      run: { id: job.id, attempt: job.attempts, reason: isRetry ? "retry" : job.reason },
      signal: controller.signal,
      progress,
      progressWithMessage: progress,
      progressMessage: (message) => write("progress_message = ${message}", { message }),
      log: (message) => appendLog(typeof message === "string" ? [message] : message),
      logProgress: (message, progress) => appendLog([message], { message, progress }),
      warn: (message) => write("warnings = array_append(warnings, ${message})", { message }),
      checkpoint: {
        get: async <C>() => {
          controller.signal.throwIfAborted();
          const result = await db.oneOrNone<{ checkpoint: C; has_checkpoint: boolean }>(
            `SELECT checkpoint, has_checkpoint FROM ${tableSQL} WHERE ${owned} AND NOT cancel_requested`,
            claim,
          );
          if (!result) throw new Error("Job cancelled or lease lost");
          return result.has_checkpoint ? result.checkpoint : undefined;
        },
        set: async (checkpoint) => {
          assertJobValue(checkpoint);
          await write("checkpoint = ${checkpoint:json}, has_checkpoint = TRUE", { checkpoint });
        },
      },
      fail: (reason) => {
        throw new PermanentJobError(reason);
      },
    };
    controller.signal.throwIfAborted();
    const result = await prostgles.runRegisteredExecution(
      {
        ...createExecutionContext(undefined, context.user, job.initiated_by),
        job: {
          id: job.id,
          name: job.job_name,
        },
        invocations: [
          {
            type: "function",
            id: job.id,
            functionName: job.job_name,
            runAs: job.run_as,
            relatedRecords:
              rowJob ?
                [
                  {
                    argName: "row",
                    tableName: rowJob.table,
                    rowPart: job.target_row_pkey,
                  },
                ]
              : [],
          },
        ],
      },
      () => definition.run(jobContext),
      controller.signal,
    );
    controller.signal.throwIfAborted();
    if (result !== undefined) {
      assertJobValue(result);
      output = result;
    }
  } catch (error) {
    failure = { error };
  } finally {
    finished = true;
    clearTimeout(heartbeat);
    clearTimeout(timeout);
    await heartbeatWork;
  }
  if (stopping()) {
    await db.none(
      `UPDATE ${tableSQL} 
      SET
        status = CASE WHEN cancel_requested THEN 'cancelled' ELSE 'pending' END,
        attempts = attempts - CASE WHEN cancel_requested THEN 0 ELSE 1 END,
        lease_token = NULL,
        locked_until = NULL,
        run_at = clock_timestamp(),
        started_at = CASE WHEN cancel_requested THEN started_at END,
        finished_at = CASE WHEN cancel_requested THEN clock_timestamp() END
      WHERE ${owned}`,
      claim,
    );
    return;
  }
  const failureAttempts = job.attempts - job.stalled_count;
  const delayMs = Math.min(
    2_147_483_647,
    job.delay_ms * (job.backoff === "exponential" ? 2 ** (failureAttempts - 1) : 1),
  );
  const finishJob = async (failure: { error: unknown } | undefined, output: JobValue) => {
    const retry =
      failure &&
      !(failure.error instanceof PermanentJobError) &&
      failureAttempts < job.max_attempts;
    const status =
      !failure ? "succeeded"
      : retry ? "pending"
      : "failed";
    const dependents = status === "succeeded" ? prostgles.jobs.getDependentJobs(job) : undefined;
    const finishedJob = await db.oneOrNone<Pick<JobRecord, "status">>(
      `
    UPDATE ${tableSQL} 
    SET 
      status = CASE WHEN cancel_requested THEN 'cancelled' ELSE \${status} END,
      error = \${error:json}, 
      output = CASE WHEN NOT cancel_requested AND \${status} = 'succeeded' THEN \${output:json}::jsonb END,
      child_jobs = CASE WHEN NOT cancel_requested THEN \${childJobs}::text[] END,
      after_tree_jobs = CASE WHEN NOT cancel_requested THEN \${afterTreeJobs}::text[] END,
      lease_token = NULL, 
      locked_until = NULL,
      run_at = clock_timestamp() + \${delayMs} * interval '1 millisecond',
      started_at = CASE WHEN cancel_requested OR \${status} <> 'pending' THEN started_at END,
      finished_at = CASE WHEN cancel_requested OR \${status} <> 'pending' THEN clock_timestamp() END
    WHERE ${owned}
    RETURNING status`,
      {
        ...claim,
        status,
        output,
        error: failure ? jobError(failure.error) : null,
        delayMs,
        childJobs: dependents?.childJobs.length ? dependents.childJobs : null,
        afterTreeJobs: dependents?.afterTreeJobs.length ? dependents.afterTreeJobs : null,
      },
    );
    if (finishedJob?.status === "failed" && failure) {
      await prostgles.logExecutionError("job", job.job_name, failure.error);
    }
  };
  try {
    await finishJob(failure, output);
  } catch (error) {
    if (failure) throw error;
    await finishJob({ error }, null);
  }
};

export const maxJobLogEntries = 2_000;
export const maxJobLogMessageLength = 8_000;

/* PostgreSQL rejects NUL in text, so one character can fail the entire update. */
const replaceNullCharacters = (text: string) => text.replaceAll(NULL_CHARACTER, "\uFFFD");

const validateProgress = ({ done, total }: NonNullable<JobRecord["progress_numeric"]>) => {
  if (!Number.isFinite(done) || done < 0 || !Number.isFinite(total) || total < 0 || done > total) {
    throw new Error("Invalid job progress. Expecting 0 <= done <= total and total must be finite.");
  }
  return { done, total };
};
