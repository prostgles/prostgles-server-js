import { pickKeys, stableStringify, type AnyObject } from "prostgles-types";
import { randomUUID } from "node:crypto";
import type { DBTableHandlersFromSchema } from "../DBSchemaBuilder/DBSchemaBuilder";
import { runJobControl, withPreparedJob } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import type { AuthClientRequest } from "../Auth/AuthTypes";
import { replaceContextPlaceholders } from "../PublishParser/getPublishedObjectFromResult";
import { runClientRequest } from "../runClientRequest";
import { enqueueJob } from "./enqueueJob";
import { getJobDefinition } from "./getJobDefinition";
import { getJobParams } from "./getJobParams";
import { getJobTableHandler, lockReadableJob } from "./getJobTableHandler";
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
  const isRowControl = "row" in options || "rowJobId" in options;
  if (definition.type === "manual") {
    if (isRowControl) {
      throw new Error(`Manual job ${name} does not accept a row`);
    }
    return controlManualJob(prostgles, transaction, name, options, definition.params);
  }
  if (definition.type !== "row" || !definition.jobIdColumn) {
    throw new Error(`Job control requires a row job with jobIdColumn: ${name}`);
  }
  if (!isRowControl) {
    throw new Error(`Job control requires a row: ${name}`);
  }
  const { table, jobIdColumn, when } = definition;
  const findReadableRows = (filter: AnyObject) =>
    runClientRequest.call(
      prostgles,
      {
        tableName: table,
        command: "find",
        param1: filter,
        param2: { limit: 1 },
        param3: undefined,
      },
      clientReq,
      undefined,
      transaction.dbx,
    ) as Promise<AnyObject[]>;

  const rowTable = transaction.dbx[table];
  if (!rowTable) {
    throw new Error(`Job source table not found: ${table}`);
  }
  const primaryKeys = getJobPrimaryKeyNames(rowTable);
  const jobs = getJobTableHandler(prostgles, transaction);
  const transactionJobs = prostgles.jobs.api.withTransaction(transaction.dbx);
  const { rowJobId } = options;
  let rowLookup = options.row;
  if (rowJobId) {
    if (!(await transactionJobs.get(rowJobId))) {
      throw new Error("Job is unavailable or not readable");
    }
    const run = await jobs.findOne(
      { id: rowJobId, job_name: name, target_table: table },
      { select: { target_row_pkey: 1 } },
    );
    rowLookup = run?.target_row_pkey;
  }
  if (
    !rowLookup ||
    !primaryKeys.length ||
    primaryKeys.some((key) => rowLookup[key] === undefined)
  ) {
    throw new Error("Job row primary key is unavailable");
  }
  const filter = Object.fromEntries(primaryKeys.map((key) => [key, { $eq: rowLookup[key] }]));
  const rows = await findReadableRows(filter);
  const [readableRow] = rows;
  if (rows.length !== 1 || !readableRow) {
    throw new Error("Job lookup must reference one readable row");
  }
  const targetRowPkey = pickKeys(readableRow, primaryKeys) as JobRecord["target_row_pkey"];
  if (!primaryKeys.every((key) => key in targetRowPkey)) {
    throw new Error("Job row primary key is unavailable");
  }
  /* A run action must lock the requested link, even if the job definition has changed. */
  const previousJobId: string | null | undefined =
    rowJobId ?? (await rowTable.findOne({ $and: [targetRowPkey, filter] }))?.[jobIdColumn];
  if (previousJobId === undefined) {
    throw new Error("Job row is unavailable");
  }
  return runJobControl(
    rowTable,
    targetRowPkey,
    { jobName: name, operation: options.operation },
    async () => {
      const row = await rowTable.findOne(
        { $and: [targetRowPkey, filter, { [jobIdColumn]: previousJobId }] },
        { forUpdate: true },
      );
      if (!row) {
        throw new Error("Job row changed; retry the operation");
      }
      const job =
        rowJobId ? await lockReadableJob(prostgles, transaction, transactionJobs, rowJobId)
        : previousJobId ? await jobs.findOne({ id: previousJobId })
        : undefined;
      /* Another row may link to this run and match the lookup instead of the target. */
      const rowFilter = replaceContextPlaceholders(
        options.rowFilter,
        prostgles.getExecution(),
        "runtime",
      );
      const matches = await findReadableRows({ $and: [targetRowPkey, filter, rowFilter ?? {}] });
      if (matches.length !== 1) {
        throw new Error("Job row is no longer readable");
      }
      const dbx = transaction.dbx as unknown as DBTableHandlersFromSchema<S>;
      if (
        previousJobId &&
        (!job ||
          job.job_name !== name ||
          job.target_table !== table ||
          stableStringify(job.target_row_pkey) !== stableStringify(targetRowPkey))
      ) {
        throw new Error("Linked job does not match the target row");
      }
      if (job) {
        assertJobControlStatus(job, options.operation);
      }
      if (!job && options.operation !== "startOrRetry") {
        throw new Error("Job has not started");
      }
      const input = { ...job?.params, ...options.params };
      const params =
        options.run && options.operation !== "cancel" ?
          await getJobParams(prostgles, definition.params, input)
        : input;
      const prepare = async () => {
        await options.run?.(row as Row, dbx, params);
        if (
          !(await rowTable.findOne({
            $and: [targetRowPkey, { [jobIdColumn]: previousJobId }],
          }))
        ) {
          throw new Error("Job control must preserve the target row and job link");
        }
        if (!job && !(await matchesJobTriggerCondition(rowTable, targetRowPkey, when))) {
          throw new Error("Job row does not satisfy its trigger condition");
        }
      };
      const jobId = options.operation === "cancel" && job ? job.id : randomUUID();
      return withPreparedJob(prostgles, { id: jobId, name }, prepare, async (preparedJob) => {
        if (options.operation === "cancel") {
          await transactionJobs.cancel(jobId);
          return { jobId };
        }
        const enqueued = await enqueueJob(prostgles, transaction, name, targetRowPkey, {
          preparedJob,
          userId: prostgles.getExecution()?.user?.id,
          reason: job ? "rerun" : "trigger",
          params,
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
