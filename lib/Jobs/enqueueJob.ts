import { stableStringify } from "prostgles-types";
import { randomUUID } from "node:crypto";
import { getParentJobs, type PreparedJob } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import { hasUnsettledDescendantsSQL } from "./advanceJobTrees";
import { getJobDefinition } from "./getJobDefinition";
import type { JobInsertRecord, JobRecord, JobTransaction, RuntimeJobDefinition } from "./JobTypes";
import { getJobTableHandler } from "./getJobTableHandler";
import { getJobParams } from "./getJobParams";
import { retryableStatusesSQL } from "./jobTableConfig";

/** Enqueue configured jobs inside the trigger, start or rerun transaction. */
export const enqueueJob = async (
  prostgles: Prostgles,
  transaction: JobTransaction,
  name: string,
  targetRowPkey: JobRecord["target_row_pkey"],
  options: {
    preparedJob?: PreparedJob;
    userId?: string;
    params?: Record<string, unknown>;
    reason?: "trigger" | "rerun";
    dependencyParent?: Pick<JobRecord, "parent_job_id" | "job_name" | "target_table">;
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
      options.dependencyParent ? { skipJobTriggers: true } : undefined,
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
  const execution = prostgles.getExecution();
  const parents = options.preparedJob?.parents ?? getParentJobs(execution);
  const parentJobId = parents.at(-1)?.id;
  if (definition.onConflict === "skip" || definition.onConflict === "reject") {
    const active = await jobs.findOne(
      {
        $and: [
          { job_name: name, target_table: table, target_row_pkey: targetRowPkey },
          {
            $or: [{ status: "pending" }, { status: "running" }, { after_tree_jobs: { $ne: null } }],
          },
        ],
      },
      { select: { id: 1, parent_job_id: 1 }, orderBy: { created_at: 1 } },
    );
    if (active) {
      if (definition.onConflict === "reject") {
        throw new Error(`Job "${name}" (${active.id}) or its follow-ups are still active`);
      }
      if (
        parentJobId &&
        parentJobId !== active.parent_job_id &&
        (await findTreeAncestor(prostgles, transaction, parents))
      ) {
        throw new Error(`Cannot reuse job "${name}" (${active.id}) with a different parent`);
      }
      if (options.preparedJob) {
        return { jobId: active.id, targetRow: undefined };
      }
      return setJobId(active.id);
    }
  }
  if (parentJobId && table !== null) {
    /* Top-level follow-ups follow the validated acyclic graph. Let claimJob serialize them.
     * A nested parent may have been started dynamically by the tree it would wait on. */
    const { dependencyParent } = options;
    const canQueueFollowUp =
      dependencyParent?.parent_job_id === null &&
      (definition.onConflict ?? "queue") === "queue" &&
      prostgles.jobs.getDependentJobs(dependencyParent)?.afterTreeJobs.includes(name);
    if (!canQueueFollowUp) {
      await checkTreeConflict(prostgles, transaction, { parents, name, table, targetRowPkey });
    }
  }
  const job = getNewJob({
    name,
    targetTable: table,
    retry: definition.retry,
    targetRowPkey,
    userId: options.userId,
    initiatedBy: execution ? execution.initiatedBy : (options.userId ?? null),
    parentJobId: parentJobId ?? null,
    id: options.preparedJob?.id,
  });
  if (definition.onConflict === "replace") {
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
  targetTable,
  retry,
  targetRowPkey,
  userId,
  initiatedBy,
  parentJobId,
  id = randomUUID(),
}: {
  name: string;
  targetTable: JobRecord["target_table"];
  retry: RuntimeJobDefinition["retry"];
  targetRowPkey: JobRecord["target_row_pkey"];
  userId: string | undefined;
  initiatedBy: JobRecord["initiated_by"];
  parentJobId: JobRecord["parent_job_id"];
  id?: string;
}) =>
  ({
    id,
    parent_job_id: parentJobId,
    job_name: name,
    target_table: targetTable,
    target_row_pkey: targetRowPkey,
    params: {},
    user_id: userId ?? null,
    initiated_by: initiatedBy,
    max_attempts: retry?.maxAttempts ?? 1,
    max_stalled_count: retry?.maxStalledCount ?? 3,
    delay_ms: retry?.delayMs ?? 1000,
    backoff: retry?.backoff ?? "fixed",
  }) satisfies JobInsertRecord;

/** Reject nested starts that can make trees wait on each other, even through a retry. */
const checkTreeConflict = async (
  prostgles: Prostgles,
  transaction: JobTransaction,
  target: {
    parents: PreparedJob["parents"];
    name: string;
    table: string;
    targetRowPkey: JobRecord["target_row_pkey"];
  },
) => {
  const { name, parents } = target;
  const { tableSQL } = prostgles.jobs;
  const isRoot = prostgles.jobs.isTreeRoot(name);
  if (isRoot) {
    const ancestor = await findTreeAncestor(prostgles, transaction, parents, name);
    if (ancestor) {
      throw new Error(`Cannot queue job "${name}" behind its own ancestor ${ancestor.id}`);
    }
  }
  /* A different worker may have registered follow-ups that this worker doesn't know. */
  const otherRuns =
    isRoot ?
      `OR parent.status IN ('pending', 'running')
     OR (parent.status IN (${retryableStatusesSQL}) AND ${hasUnsettledDescendantsSQL(tableSQL)})`
    : "";
  const blocker = await transaction.t.oneOrNone<Pick<JobRecord, "id">>(
    `SELECT parent.id FROM ${tableSQL} parent
     WHERE parent.job_name = \${name} AND parent.target_table = \${table}
       AND parent.target_row_pkey = \${targetRowPkey:json}
       AND (parent.after_tree_jobs IS NOT NULL ${otherRuns})
     LIMIT 1`,
    target,
  );
  if (blocker && (await findTreeAncestor(prostgles, transaction, parents))) {
    throw new Error(`Cannot queue job "${name}" behind active tree ${blocker.id}`);
  }
};

/** Check prepared controls in memory, then follow the outermost job's stored ancestry. */
const findTreeAncestor = async (
  { jobs }: Prostgles,
  { t }: JobTransaction,
  parents: PreparedJob["parents"],
  rootName?: string,
) => {
  /* Two rows of the same root job could otherwise queue each other and wait forever. */
  const matchesRoot = (name: string) => (rootName ? name === rootName : jobs.isTreeRoot(name));
  const ancestor = parents.find(({ name }) => matchesRoot(name));
  if (ancestor) {
    return ancestor;
  }
  const [outermost] = parents;
  const ancestors = await t.any<Pick<JobRecord, "id" | "job_name"> & { has_tree: boolean }>(
    `WITH RECURSIVE ancestors(id) AS (
       SELECT \${parentId}::uuid
       UNION ALL
       SELECT j.parent_job_id
       FROM ${jobs.tableSQL} j
        JOIN ancestors a ON j.id = a.id
       WHERE j.parent_job_id IS NOT NULL
     )
     SELECT j.id, j.job_name, j.after_tree_jobs IS NOT NULL AS has_tree
     FROM ${jobs.tableSQL} j JOIN ancestors a ON j.id = a.id`,
    { parentId: outermost?.id },
  );
  return ancestors.find(
    ({ job_name, has_tree }) => matchesRoot(job_name) || (!rootName && has_tree),
  );
};
