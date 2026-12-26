import { pickKeys, stableStringify, type AnyObject } from "prostgles-types";
import { randomUUID } from "node:crypto";
import type { DBTableHandlersFromSchema } from "../DBSchemaBuilder/DBSchemaBuilder";
import { runJobControl, withPreparedJob } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import type { AuthClientRequest } from "../Auth/AuthTypes";
import { runClientRequest } from "../runClientRequest";
import { enqueueJob } from "./enqueueJob";
import { getJobDefinition } from "./getJobDefinition";
import { getJobTableHandler } from "./getJobTableHandler";
import type {
  JobControlOptions,
  JobRecord,
  JobTransaction,
  ManualJobControlOptions,
} from "./JobTypes";
import {
  assertJobControlStatus,
  getJobPrimaryKeyNames,
  matchesJobTriggerCondition,
} from "./jobUtils";
import { controlManualJob } from "./controlManualJob";

export const controlJob = async <S, Row extends AnyObject>(
  prostgles: Prostgles,
  transaction: JobTransaction,
  clientReq: AuthClientRequest,
  name: string,
  options: JobControlOptions<S, Row> | ManualJobControlOptions<S>,
) => {
  const definition = getJobDefinition(prostgles.opts.jobs, name);
  const { trigger } = definition;
  if (trigger.type === "manual") {
    if ("row" in options) throw new Error(`Manual job ${name} does not accept a row`);
    return controlManualJob(prostgles, transaction, name, options, definition.params);
  }
  if (trigger.type !== "row" || !trigger.jobIdColumn) {
    throw new Error(`Job control requires a row job with jobIdColumn: ${name}`);
  }
  if (!("row" in options)) throw new Error(`Job control requires a row: ${name}`);
  const findReadableRows = (filter: AnyObject) =>
    runClientRequest.call(
      prostgles,
      {
        tableName: trigger.table,
        command: "find",
        param1: filter,
        param2: { limit: 1 },
        param3: undefined,
      },
      clientReq,
      undefined,
      transaction.dbx,
    ) as Promise<AnyObject[]>;

  const rowTable = transaction.dbx[trigger.table];
  if (!rowTable) throw new Error(`Job source table not found: ${trigger.table}`);
  const primaryKeys = getJobPrimaryKeyNames(rowTable);
  if (!primaryKeys.length || !primaryKeys.every((key) => options.row[key] !== undefined)) {
    throw new Error("Job row primary key is unavailable");
  }
  const filter = Object.fromEntries(primaryKeys.map((key) => [key, { $eq: options.row[key] }]));
  const rows = await findReadableRows(filter);
  const [readableRow] = rows;
  if (rows.length !== 1 || !readableRow) {
    throw new Error("Job lookup must reference one readable row");
  }
  const targetRowPkey = pickKeys(readableRow, primaryKeys) as JobRecord["target_row_pkey"];
  if (!primaryKeys.every((key) => key in targetRowPkey)) {
    throw new Error("Job row primary key is unavailable");
  }
  const sourceRow = await rowTable.findOne({ $and: [targetRowPkey, filter] });
  if (!sourceRow) {
    throw new Error("Job row is unavailable");
  }
  const jobIdColumn = trigger.jobIdColumn;
  const previousJobId = sourceRow[jobIdColumn] as string | null;
  return runJobControl(
    rowTable,
    targetRowPkey,
    { jobName: name, operation: options.operation },
    async () => {
      // A competing control or row trigger changes the link before this claim can commit.
      const row = await rowTable.findOne(
        { $and: [targetRowPkey, filter, { [jobIdColumn]: previousJobId }] },
        { forUpdate: true },
      );
      if (!row) {
        throw new Error("Job row changed; retry the operation");
      }
      // Recheck publish filters after the claim, including changes made in this transaction.
      if ((await findReadableRows({ $and: [targetRowPkey, filter] })).length !== 1) {
        throw new Error("Job row is no longer readable");
      }
      const dbx = transaction.dbx as unknown as DBTableHandlersFromSchema<S>;
      const job =
        previousJobId ?
          await getJobTableHandler(prostgles, transaction).findOne({ id: previousJobId })
        : undefined;
      if (
        previousJobId &&
        (!job ||
          job.job_name !== name ||
          job.target_table !== trigger.table ||
          stableStringify(job.target_row_pkey) !== stableStringify(targetRowPkey))
      ) {
        throw new Error("Linked job does not match the target row");
      }
      if (job) assertJobControlStatus(job, options.operation);
      if (!job && options.operation !== "startOrRetry") {
        throw new Error("Job has not started");
      }
      const prepare = async () => {
        await options.run?.(row as Row, dbx);
        if (
          !(await rowTable.findOne({
            $and: [targetRowPkey, { [jobIdColumn]: previousJobId }],
          }))
        ) {
          throw new Error("Job control must preserve the target row and job link");
        }
        if (!job && !(await matchesJobTriggerCondition(rowTable, targetRowPkey, trigger.when))) {
          throw new Error("Job row does not satisfy its trigger condition");
        }
      };
      const jobId = options.operation === "cancel" && job ? job.id : randomUUID();
      return withPreparedJob(prostgles, { id: jobId, name }, prepare, async (preparedJob) => {
        if (options.operation === "cancel") {
          await prostgles.jobs.api.withTransaction(transaction.dbx).cancel(jobId);
          return { jobId };
        }
        const enqueued = await enqueueJob(prostgles, transaction, name, targetRowPkey, {
          preparedJob,
          userId: prostgles.getExecution()?.user?.id,
          reason: job ? "rerun" : "trigger",
          params: job?.params,
        });
        if (enqueued.jobId !== jobId) {
          if (options.run || enqueued.jobId !== job?.id) {
            throw new Error(
              `Cannot rerun "${name}" while the previous run or its follow-ups are active`,
            );
          }
          return { jobId: enqueued.jobId };
        }
        if (!enqueued.targetRow) {
          throw new Error("Job row is unavailable");
        }
        return { jobId };
      });
    },
  );
};
