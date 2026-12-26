import { as } from "pg-promise";
import { jobTableSchema } from "prostgles-types";
import type { TableDefinition } from "../TableConfig/TableConfigTypes";
import { jobControlStatuses, jobRetentionStatuses } from "./JobTypes";

export const retryableStatusesSQL = as.csv(jobControlStatuses.startOrRetry);
const retentionStatusesSQL = jobRetentionStatuses.map((status) => as.text(status)).join(", ");

export const jobTableConfig = {
  ...jobTableSchema,
  indexes: {
    occurrence: { unique: true, columns: "job_name, occurrence", where: "occurrence IS NOT NULL" },
    pending: { columns: "job_name, run_at", where: "status = 'pending'" },
    active: { columns: "job_name", where: "status IN ('pending', 'running')" },
    retryable: { columns: "job_name", where: `status IN (${retryableStatusesSQL})` },
    child_jobs: { columns: "finished_at, id", where: "child_jobs IS NOT NULL" },
    parent: { columns: "parent_job_id", where: "parent_job_id IS NOT NULL" },
    after_tree: { columns: "finished_at, id", where: "after_tree_jobs IS NOT NULL" },
    retention: {
      columns: "job_name, status, finished_at, id",
      where: `target_table IS NULL AND status IN (${retentionStatusesSQL})`,
    },
  },
} as const satisfies TableDefinition;
