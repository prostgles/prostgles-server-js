import { isObject } from "prostgles-types";
import type { TableHandler } from "../DboBuilder/TableHandler/TableHandler";
import { prepareWhere } from "../DboBuilder/ViewHandler/prepareWhere";
import { createExecutionContext, runTableHook } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import { advanceJobTrees } from "./advanceJobTrees";
import { enqueueJob, getNewJob } from "./enqueueJob";
import { getJobExecutionUserId, getJobUser } from "./getJobContext";
import { getJobDefinition } from "./getJobDefinition";
import { getJobTableHandler } from "./getJobTableHandler";
import { getJobRowFilter, jobError, matchesJobTriggerCondition } from "./jobUtils";
import type { JobRecord, JobTransaction } from "./JobTypes";

export const startPendingJobs = async (
  prostgles: Prostgles,
  offset: number,
  isStopping: () => boolean,
) => {
  const db = prostgles.db;
  if (!db) throw new Error("Database is not initialized");
  const jobsTableName = prostgles.jobs.tableSQL;
  const jobNames = Object.keys(prostgles.opts.jobs?.definitions ?? {});
  await advanceJobTrees({ db, jobsTableName, batchSize: pendingChildBatchSize });
  const requests = await db.any<
    Pick<JobRecord, (typeof parentFields)[number]> & { child_name: string }
  >(
    `SELECT ${parentFields.join(", ")}, child.child_name
     FROM ${jobsTableName} AS parent, 
      unnest(child_jobs) WITH ORDINALITY AS child(child_name, position)
     WHERE child_jobs IS NOT NULL
       AND child.child_name = ANY(\${jobNames}::text[])
     ORDER BY finished_at, id, child.position 
     LIMIT \${batchSize}
     OFFSET \${offset}`,
    { jobNames, batchSize: pendingChildBatchSize, offset },
  );
  let deferredCount = 0;
  for (const parent of requests) {
    if (isStopping()) return 0;
    const childJobName = parent.child_name;
    const childJob = getJobDefinition(prostgles.opts.jobs, childJobName);
    const userId = getJobExecutionUserId(parent);
    const primaryKey = parent.target_row_pkey;
    const claim = async (transaction: Pick<JobTransaction["t"], "oneOrNone">) => {
      const claimed = await transaction.oneOrNone<Pick<JobRecord, "id">>(
        `UPDATE ${jobsTableName}
         SET child_jobs = NULLIF(array_remove(child_jobs, \${childName}), '{}'::text[])
         WHERE id = (
           SELECT id
           FROM ${jobsTableName}
           WHERE id = \${parentId}
             AND \${childName} = ANY(child_jobs)
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id`,
        { parentId: parent.id, childName: childJobName },
      );
      if (!claimed) {
        deferredCount++;
      }
      return claimed;
    };
    try {
      const { user } = await getJobUser(prostgles, userId);
      await prostgles.runWithExecution(
        {
          ...createExecutionContext(undefined, user, parent.initiated_by),
          job: { id: parent.id, name: parent.job_name },
        },
        () =>
          prostgles.dboBuilder.getTX(async (dbx, t) => {
            /* A crash rolls back both the name removal and the child enqueue. */
            if (!(await claim(t))) {
              return;
            }
            if (childJob.type !== "row" || childJob.table !== parent.target_table) {
              throw new Error(
                `Dependent job ${childJobName} no longer targets ${parent.target_table}`,
              );
            }
            const table = dbx[childJob.table];
            if (!table) {
              throw new Error(`Job source table not found: ${childJob.table}`);
            }
            if (
              !(await lockTargetRow(table, primaryKey, t)) ||
              !(await matchesJobTriggerCondition(table, primaryKey, childJob.when))
            ) {
              return;
            }
            await runTableHook(table, [primaryKey], () =>
              enqueueJob(prostgles, { dbx, t }, childJobName, primaryKey, {
                userId,
                dependencyParent: parent,
              }),
            );
          }),
      );
    } catch (error) {
      if (isStopping()) return 0;
      if (error === targetRowLocked) {
        deferredCount++;
        continue;
      }
      /* Another worker may have completed the request after this attempt rolled back. */
      try {
        await prostgles.dboBuilder.getTX(async (dbx, t) => {
          if (!(await claim(t))) {
            return;
          }
          const failedAt = new Date().toISOString();
          await getJobTableHandler(prostgles, { dbx, t }).insert({
            ...getNewJob({
              name: childJobName,
              targetTable: parent.target_table,
              retry: childJob.retry,
              targetRowPkey: primaryKey,
              userId,
              initiatedBy: parent.initiated_by,
              parentJobId: parent.id,
            }),
            status: "failed",
            error: jobError(error),
            created_at: failedAt,
            finished_at: failedAt,
          });
          prostgles.dboBuilder.registerOnCommitCallback(t, () =>
            prostgles.logExecutionError("job", childJobName, error),
          );
        });
      } catch (recordError) {
        if (isStopping()) return 0;
        console.error(
          `Failed to record dependent job ${childJobName} for parent ${parent.id}`,
          jobError(error),
          jobError(recordError),
        );
        /* An application hook can reject even the failure record. */
        await claim(db);
      }
    }
  }
  /* If the whole batch was busy, give later requests a turn on the next tick. */
  return deferredCount === pendingChildBatchSize ? offset + pendingChildBatchSize : 0;
};

export const pendingChildBatchSize = 32;
const targetRowLocked = Symbol("targetRowLocked");
const LOCK_NOT_AVAILABLE = "55P03";

const lockTargetRow = async (
  table: TableHandler,
  primaryKey: JobRecord["target_row_pkey"],
  transaction: JobTransaction["t"],
) => {
  const { where } = await prepareWhere(table, {
    filter: getJobRowFilter(table, primaryKey),
    select: undefined,
    localParams: undefined,
    tableRule: undefined,
  });
  try {
    const row = await transaction.oneOrNone<{}>(
      `SELECT 1 FROM ${table.escapedName} ${where} FOR UPDATE NOWAIT`,
    );
    return !!row;
  } catch (error) {
    if (isObject(error) && error.code === LOCK_NOT_AVAILABLE) {
      throw targetRowLocked;
    }
    throw error;
  }
};

const parentFields = [
  "id",
  "parent_job_id",
  "job_name",
  "target_table",
  "target_row_pkey",
  "user_id",
  "run_as",
  "initiated_by",
] as const satisfies readonly (keyof JobRecord)[];
