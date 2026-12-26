import { randomUUID } from "node:crypto";
import { pickKeys, stableStringify } from "prostgles-types";
import type { AuthClientRequest, SessionUser } from "./Auth/AuthTypes";
import type { ViewHandler } from "./DboBuilder/ViewHandler/ViewHandler";
import type { AuditTableRow } from "./Audit/AuditTable";
import type { Prostgles } from "./Prostgles";

type AuditExecutionContext = NonNullable<AuditTableRow["execution_context"]>;
type AuditInvocation = AuditExecutionContext["invocations"][number];

/** A server function or job in the current call chain, including its execution identity. */
export type FunctionInvocation = Required<Extract<AuditInvocation, { type: "function" }>> & {
  /**
   * Row data from top-level `RowLookup` and `ValueLookup` inputs or a job's target row.
   * These entries may contain only part of a row.
   */
  relatedRecords: {
    argName: string;
    tableName: string;
    rowPart: Record<string, unknown>;
  }[];
};

/**
 * A table hook in the current call chain. `rowParts` contains the row data available to the hook.
 */
export type TriggerInvocation = Extract<AuditInvocation, { type: "trigger" }> & {
  rowParts: Record<string, unknown>[];
};

/** An explicit job control operation and the row it targets. */
export type JobControlInvocation = Extract<AuditInvocation, { type: "jobControl" }> & {
  rowParts: Record<string, unknown>[];
};

type Invocation = FunctionInvocation | TriggerInvocation | JobControlInvocation;

/**
 * Links a request, function, hook or job to its originating run.
 * Database permissions still come from the caller of each operation.
 */
export type ExecutionContext = Omit<AuditExecutionContext, "invocations" | "initiatedBy"> & {
  /** Original caller's ID, or `null` for an automated run. Preserved across user changes. */
  readonly initiatedBy: Required<AuditExecutionContext>["initiatedBy"];
  /** User for the current execution, if any. */
  user: undefined | SessionUser["user"];
  /** Request associated with the execution, when one is available. */
  clientReq: undefined | AuthClientRequest;
  /** Invocation ancestry, oldest first. Parallel branches have separate lists. */
  invocations: Invocation[];
  /** Outer jobs while a control prepares a run that has no database row yet. */
  preparingParents?: JobIdentity[];
};

type JobIdentity = NonNullable<AuditExecutionContext["job"]>;
export type PreparedJob = { id: string; parents: JobIdentity[] };

export const getParentJobs = (execution: ExecutionContext | undefined) =>
  execution?.job ? [...(execution.preparingParents ?? []), execution.job] : [];

export const withPreparedJob = <T>(
  prostgles: Prostgles,
  job: JobIdentity,
  prepare: () => Promise<void>,
  operation: (preparedJob: PreparedJob) => Promise<T>,
) => {
  const parent = createExecutionContext(prostgles.getExecution());
  const parents = getParentJobs(parent);
  return prostgles.runWithExecution({ ...parent, job, preparingParents: parents }, async () => {
    await prepare();
    return operation({ id: job.id, parents });
  });
};

/** Record the row parts available to the hook, including rows without primary keys. */
export const runTableHook = <T>(
  table: ViewHandler,
  rows: Record<string, unknown>[],
  callback: () => T,
  hook?: { hookKey: string; preventRecursion?: boolean },
): T | undefined => {
  const prostgles = table.dboBuilder.prostgles;
  const parent = createExecutionContext(prostgles.getExecution());
  if (
    hook?.preventRecursion &&
    parent.invocations.some(
      (invocation) =>
        invocation.type !== "function" &&
        invocation.tableName === table.name &&
        hookKeys.get(invocation) === hook.hookKey &&
        (invocation.type === "trigger" ||
          rows.every((row) =>
            invocation.rowParts.some(
              (primaryKey) =>
                stableStringify(pickKeys(row, Object.keys(primaryKey))) ===
                stableStringify(primaryKey),
            ),
          )),
    )
  ) {
    return;
  }
  const invocation: TriggerInvocation = {
    type: "trigger",
    id: randomUUID(),
    tableName: table.name,
    rowParts: rows,
  };
  if (hook) hookKeys.set(invocation, hook.hookKey);
  return prostgles.runWithExecution(
    { ...parent, invocations: [...parent.invocations, invocation] },
    callback,
  );
};

export const getJobHook = (jobName: string) => ({
  hookKey: `job:${jobName}`,
  preventRecursion: true,
});

/** Record explicit row-job control and suppress its automatic enqueue hook during nested writes. */
export const runJobControl = <T>(
  table: ViewHandler,
  row: Record<string, unknown>,
  control: Pick<JobControlInvocation, "jobName" | "operation">,
  callback: () => T,
): T => {
  const prostgles = table.dboBuilder.prostgles;
  const parent = createExecutionContext(prostgles.getExecution());
  const invocation: JobControlInvocation = {
    type: "jobControl",
    id: randomUUID(),
    ...control,
    tableName: table.name,
    rowParts: [row],
  };
  hookKeys.set(invocation, getJobHook(control.jobName).hookKey);
  return prostgles.runWithExecution(
    { ...parent, invocations: [...parent.invocations, invocation] },
    callback,
  );
};

const hookKeys = new WeakMap<TriggerInvocation | JobControlInvocation, string>();

export const createExecutionContext = (
  parent: ExecutionContext | undefined,
  user?: SessionUser["user"],
  initiatedBy: ExecutionContext["initiatedBy"] = user?.id ?? null,
): ExecutionContext =>
  parent ?? {
    runId: randomUUID(),
    initiatedBy,
    invocations: [],
    clientReq: undefined,
    user,
  };
