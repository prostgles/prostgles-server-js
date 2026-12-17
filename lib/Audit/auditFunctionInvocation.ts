import { as } from "pg-promise";
import type { ExecutionContext } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import type { InvocationAuditInsertRow } from "./AuditTable";

export const auditFunctionInvocation = async <T>(
  prostgles: Prostgles,
  execution: ExecutionContext,
  callback: () => T,
) => {
  const tableName = prostgles.opts.audit?.invocationsTableName;
  if (!tableName) {
    return callback();
  }
  const { adminClient } = prostgles;
  const lastInvocation = execution.invocations.at(-1);
  if (!adminClient || lastInvocation?.type !== "function") {
    throw new Error("Function audit requires an active database and function invocation");
  }
  /* Skip the job callback in the ancestry. Its ID is stored in job_id. */
  const parent = execution.invocations.findLast(
    ({ type, id }) => type === "function" && id !== lastInvocation.id && id !== execution.job?.id,
  );
  const identity = {
    run_id: execution.runId,
    invocation_id: lastInvocation.id,
    parent_invocation_id: parent?.id ?? null,
    name: lastInvocation.functionName,
    initiated_by: execution.initiatedBy,
    run_as: lastInvocation.runAs,
    job_id: execution.job?.id ?? null,
  } satisfies Omit<InvocationAuditInsertRow, "event">;

  /* The independent connection also works when a caller holds the only pooled transaction. */
  const append = (event: InvocationAuditInsertRow["event"]) => {
    const row = { ...identity, event } satisfies InvocationAuditInsertRow;
    return adminClient.query(
      as.format("INSERT INTO $1:name ($2:name) VALUES ($2:csv)", [tableName, row]),
    );
  };
  await append("started");
  let result: Awaited<T>;
  try {
    result = await callback();
  } catch (error) {
    try {
      await append("failed");
    } catch (auditError) {
      throw new AggregateError([error, auditError], "Function and invocation audit both failed");
    }
    throw error;
  }
  /* A caller, including a job, may retry the function if we reject after it succeeded. */
  try {
    await append("succeeded");
  } catch (error) {
    console.error(
      `Failed to audit success for function ${lastInvocation.id} in ${tableName}`,
      error,
    );
  }
  return result;
};
