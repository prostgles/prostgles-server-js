import { pickKeys } from "prostgles-types";
import { runJobControl } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import { enqueueJob } from "./enqueueJob";
import { getJobDefinition } from "./getJobDefinition";
import type { JobRecord, JobTransaction, JobValue } from "./JobTypes";
import { getJobRowFilter, matchesJobTriggerCondition } from "./jobUtils";

export const startJob = async (
  prostgles: Prostgles,
  transaction: JobTransaction,
  name: string,
  options: {
    params: Record<string, JobValue>;
    row: JobRecord["target_row_pkey"] | undefined;
    userId: string | undefined;
  },
) => {
  const job = getJobDefinition(prostgles.opts.jobs, name);
  const enqueue = async (targetRowPkey: JobRecord["target_row_pkey"]) => {
    const { jobId } = await enqueueJob(prostgles, transaction, name, targetRowPkey, options);
    return { jobId };
  };
  if (job.type !== "row") {
    if (options.row) throw new Error(`Job ${name} does not accept a row`);
    return enqueue({});
  }
  const rowTable = transaction.dbx[job.table];
  if (!rowTable) {
    throw new Error(`Job source table not found: ${job.table}`);
  }
  const filter = getJobRowFilter(rowTable, options.row);
  /* Lock the target row before enqueueing, matching automatic row triggers. */
  const row = await rowTable.findOne(filter, { forUpdate: true });
  if (!row) throw new Error("Job row is unavailable");
  const targetRowPkey: JobRecord["target_row_pkey"] = pickKeys(row, rowTable.primaryKey);
  if (!(await matchesJobTriggerCondition(rowTable, targetRowPkey, job.when))) {
    throw new Error("Job row does not satisfy its trigger condition");
  }
  return runJobControl(rowTable, targetRowPkey, { jobName: name, operation: "startOrRetry" }, () =>
    enqueue(targetRowPkey),
  );
};
