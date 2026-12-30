import {
  getFieldTypeObj,
  getFunctionInputVariants,
  getJobControlInputOperations,
  isEqual,
  jobsTableIdColumn,
  pickKeys,
  type JSONB,
} from "prostgles-types";
import { resolveJoinPath } from "../DboBuilder/ViewHandler/parseJoinPath";
import type { ViewHandler } from "../DboBuilder/ViewHandler/ViewHandler";
import type { Prostgles } from "../Prostgles";
import type { ServerFunctionDefinition } from "../PublishParser/defineServerFunction";
import { getJobDefinition, getJobTableName } from "./getJobDefinition";
import { getLinkedJobFilter } from "./getJobTableActions";
import { jobControlStatuses, type JobControlBinding } from "./JobTypes";
import { getAllowedJobControlOperations } from "./jobControlFunctionUtils";

export const getJobControlBinding = (
  jobs: Prostgles["opts"]["jobs"],
  method: ServerFunctionDefinition,
  jobsTable?: ViewHandler,
): JobControlBinding | undefined => {
  const control = method.jobControl;
  if (!control) {
    return;
  }
  const { jobName } = control;
  const job = getJobDefinition(jobs, jobName);
  const operations = getAllowedJobControlOperations(control.operation);
  const variants = getFunctionInputVariants(method.inputSchema ?? {});
  const operationsByVariant = variants.map(getJobControlInputOperations);
  const inputOperations = new Set(operationsByVariant.flat());
  const matchesInput =
    typeof control.operation === "string" ?
      variants.every((fields) => !fields.operation)
    : operationsByVariant.every((allowed) => allowed?.length) &&
      inputOperations.size === operations.length &&
      operations.every((operation) => inputOperations.has(operation));
  if (!matchesInput || !variants.length) {
    throw new Error("Job control input must match its configured operation");
  }
  const jobsTableName = getJobTableName(jobs);
  const binding = {
    jobName,
    jobsTableName,
    operations: pickKeys(jobControlStatuses, operations),
  };
  const validateJobIdLookup = (lookup: JSONB.FieldType | undefined) => {
    if (!lookup) {
      return;
    }
    if (
      typeof lookup !== "object" ||
      lookup.type !== "ValueLookup" ||
      lookup.table !== jobsTableName ||
      lookup.column !== jobsTableIdColumn
    ) {
      throw new Error(`Job control lookup must reference ${jobsTableName}.${jobsTableIdColumn}`);
    }
    return lookup;
  };
  if (job.type === "manual") {
    for (const { jobId } of variants) {
      if (!jobId) {
        throw new Error(`Manual job control requires a jobId input: ${jobName}`);
      }
      if (getFieldTypeObj(jobId).type !== "string") {
        validateJobIdLookup(jobId);
      }
    }
    return { ...binding, sourceRow: undefined };
  }
  if (job.type !== "row" || !job.jobIdColumn) {
    throw new Error(`Job control requires a row job with jobIdColumn: ${jobName}`);
  }
  const lookups: JSONB.ObjectType["type"] = {};
  for (const fields of variants) {
    const name = fields.jobId ? "jobId" : "row";
    const lookup = fields[name];
    if (!lookup || (fields.jobId && fields.row)) {
      throw new Error("Job control requires exactly one of row or jobId per variant");
    }
    if (lookups[name] && !isEqual(lookups[name], lookup)) {
      throw new Error(`Conflicting job control lookups for ${name}`);
    }
    lookups[name] = lookup;
  }
  const { row, jobId } = lookups;
  if (typeof row !== "object" || row.type !== "RowLookup" || row.table !== job.table) {
    throw new Error(`Job control lookup must reference ${job.table}`);
  }
  const sourceRow = { table: job.table, jobIdColumn: job.jobIdColumn };
  const lookup = validateJobIdLookup(jobId);
  if (lookup) {
    const filter = getLinkedJobFilter(jobsTableName, sourceRow, row);
    if (!isEqual(lookup.filter, filter)) {
      throw new Error(
        `Job control lookup must match ${job.table}.${job.jobIdColumn} and its row filter`,
      );
    }
    if (jobsTable) {
      resolveJoinPath({
        rawPath: filter.$existsJoined.path,
        rootTable: jobsTableName,
        viewHandler: jobsTable,
      });
    }
  }
  return { ...binding, sourceRow };
};

export const validateJobControlBindings = (
  { functions, jobs }: Pick<Prostgles["opts"], "functions" | "jobs">,
  builder: Prostgles["dboBuilder"] | undefined,
) => {
  const jobsTable = jobs && builder?.dboMap.get(getJobTableName(jobs));
  for (const group of Object.values(functions ?? {})) {
    for (const method of Object.values(group.functions)) {
      getJobControlBinding(jobs, method, jobsTable);
    }
  }
};
