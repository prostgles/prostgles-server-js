import type { Prostgles } from "../Prostgles";
import type { JobRecord, JobTransaction } from "./JobTypes";
import { jobTableConfig } from "./jobTableConfig";

export const cancelActiveJobs = (
  { jobs }: Prostgles,
  { t }: JobTransaction,
  target: JobRecord["id"] | Pick<JobRecord, "job_name" | "target_table" | "target_row_pkey">,
) => {
  const byId = typeof target === "string";
  const filter =
    byId ? "id = ${id}" : (
      `job_name = \${job_name}
      AND target_table IS NOT DISTINCT FROM \${target_table}
      AND target_row_pkey = \${target_row_pkey:json}`
    );
  return t.none(
    `UPDATE ${jobs.tableSQL}
     SET cancel_requested = TRUE,
      status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END,
      finished_at = CASE WHEN status = 'pending' THEN clock_timestamp() ELSE finished_at END
     WHERE ${filter}
      AND ${jobTableConfig.indexes.active.where}
      AND (status = 'pending' OR NOT cancel_requested)`,
    byId ? { id: target } : target,
  );
};
