import type { FullFilter, JobControlFunctionMetadata, JobRecord } from "prostgles-types";
import { jobControlStatuses } from "./JobTypes";
import { getAllowedJobControlOperations } from "./jobControlFunctionUtils";

/** A restricted cancel flag must not hide unrelated retry and rerun actions. */
export const getJobActionFilter = (
  { jobName, operation }: JobControlFunctionMetadata,
  filterFields: string[],
) => {
  const canCheckCancellation = filterFields.includes("cancel_requested" satisfies keyof JobRecord);
  const operations = getAllowedJobControlOperations(operation).filter(
    (op) => op !== "cancel" || canCheckCancellation,
  );
  if (!operations.length) {
    return;
  }
  return {
    $and: [
      { job_name: jobName },
      {
        $or: operations.map((op) => ({
          status: { $in: [...jobControlStatuses[op]] },
          ...(op === "cancel" && { cancel_requested: false }),
        })),
      },
    ],
  } satisfies FullFilter<Pick<JobRecord, "job_name" | "status" | "cancel_requested">, void>;
};
