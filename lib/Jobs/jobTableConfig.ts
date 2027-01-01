import { as } from "pg-promise";
import { jobTableSchema } from "prostgles-types";
import type { TableDefinition } from "../TableConfig/TableConfigTypes";
import { jobControlStatuses, jobRetentionStatuses, type JobStatus } from "./JobTypes";

export const retryableStatusesSQL = as.csv(jobControlStatuses.startOrRetry);
/* Preserve the SQL formatting used for existing index definition hashes. */
const statusListSQL = (statuses: readonly JobStatus[]) =>
  statuses.map((status) => as.text(status)).join(", ");

export const jobTableConfig = {
  ...jobTableSchema,
  indexes: {
    occurrence: { unique: true, columns: "job_name, occurrence", where: "occurrence IS NOT NULL" },
    pending: { columns: "job_name, run_at", where: "status = 'pending'" },
    running: { columns: "job_name", where: "status = 'running'" },
    active: {
      columns: "job_name",
      where: `status IN (${statusListSQL(jobControlStatuses.cancel)})`,
    },
    retryable: { columns: "job_name", where: `status IN (${retryableStatusesSQL})` },
    child_jobs: { columns: "finished_at, id", where: "child_jobs IS NOT NULL" },
    parent: { columns: "parent_job_id", where: "parent_job_id IS NOT NULL" },
    after_tree: { columns: "finished_at, id", where: "after_tree_jobs IS NOT NULL" },
    retention: {
      columns: "job_name, status, finished_at, id",
      where: `target_table IS NULL AND status IN (${statusListSQL(jobRetentionStatuses)})`,
    },
  },
} as const satisfies TableDefinition;

export const getJobIndexes = (tableName: string): NonNullable<TableDefinition["indexes"]> =>
  Object.fromEntries(
    Object.entries(jobTableConfig.indexes).map(([name, index]) => [`${tableName}_${name}`, index]),
  );
