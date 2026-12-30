import type { TableHandler as TypedTableHandler } from "prostgles-types";
import type { Prostgles } from "../Prostgles";
import type { JobInsertRecord, JobRecord, Jobs, JobTransaction } from "./JobTypes";

/** Uses the normal table handler, bound to the supplied transaction. */
export const getJobTableHandler = (prostgles: Prostgles, transaction?: JobTransaction) => {
  prostgles.checkNotDestroyed();
  const { tableName } = prostgles.jobs;
  const handler =
    transaction ? transaction.dbx[tableName] : prostgles.dboBuilder.dboMap.get(tableName);
  if (!handler) throw new Error(`Job table ${tableName} is not available in schemaFilter`);
  return handler as unknown as JobTableHandler;
};

/** Permissions can change while waiting for the source row or run to be locked. */
export const lockReadableJob = async (
  prostgles: Prostgles,
  { t }: JobTransaction,
  transactionJobs: Jobs,
  jobId: string,
) => {
  const job = await t.oneOrNone<JobRecord>(
    `SELECT * FROM ${prostgles.jobs.tableSQL} WHERE id = \${jobId} FOR UPDATE`,
    { jobId },
  );
  if (!job || !(await transactionJobs.get(jobId))) {
    throw new Error("Job is unavailable or not readable");
  }
  return job;
};

type JobTableHandler = Pick<
  TypedTableHandler<
    {
      jobs: { columns: JobRecord; insertColumns: JobInsertRecord };
    },
    "jobs"
  >,
  "findOne" | "insert" | "count"
>;
