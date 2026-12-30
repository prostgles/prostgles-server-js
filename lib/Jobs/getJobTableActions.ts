import {
  getFieldTypeObj,
  getJobJoinPaths,
  isFunctionInputUnion,
  jobsTableIdColumn,
  omitKeys,
  type FullFilter,
  type JobControlBinding,
  type JobRecord,
  type JSONB,
} from "prostgles-types";
import type { SessionUser } from "../Auth/AuthTypes";
import type {
  ServerFunctionDefinition,
  ServerFunctionDefinitions,
} from "../PublishParser/defineServerFunction";
import type { JobsOptions } from "./JobTypes";
import { getJobTableName } from "./getJobDefinition";

/** Expose controls on eligible runs. Row controls require the job ID join (e.g. joins: "inferred"). */
export const getJobTableActions = <
  S,
  SUser extends SessionUser,
  Context,
  Groups extends ServerFunctionDefinitions<S, SUser, Context> = ServerFunctionDefinitions<
    S,
    SUser,
    Context
  >,
>({
  jobs,
  functions,
}: {
  jobs: JobsOptions<S, Context> | undefined;
  functions: Groups;
}) => {
  const result: ServerFunctionDefinitions<S, SUser, Context> = jobs ? { ...functions } : functions;
  if (jobs) {
    for (const [groupName, group] of Object.entries(functions)) {
      const actions = { ...group.functions };
      for (const [name, method] of Object.entries(group.functions)) {
        actions[name] = addJobIdLookup(jobs, method);
      }
      result[groupName] = { ...group, functions: actions };
    }
  }
  return result as typeof result & WithJobLookups<Groups>;
};

/* Schema generation reads the original group names, function names and run signatures. */
type WithJobLookups<Groups extends Record<string, { functions: object }>> = {
  [Group in keyof Groups]: Omit<Groups[Group], "functions"> & {
    functions: {
      [Name in keyof Groups[Group]["functions"]]: WithJobLookup<Groups[Group]["functions"][Name]>;
    };
  };
};
type WithJobLookup<Method> =
  "jobControl" extends keyof Method ?
    Omit<Method, "inputSchema"> & Pick<ServerFunctionDefinition, "inputSchema">
  : Method;

export type RowJobHandler = {
  withJobRowFilter: (filter: JSONB.RowLookup["filter"]) => ServerFunctionDefinition["run"];
};

const addJobIdLookup = <S, Context>(
  jobs: JobsOptions<S, Context>,
  method: ServerFunctionDefinition,
): ServerFunctionDefinition => {
  if (!method.jobControl || !method.inputSchema) {
    return method;
  }
  const { jobName } = method.jobControl;
  const job = jobs.definitions[jobName];
  const { inputSchema } = method;
  const jobIdLookup = {
    type: "ValueLookup",
    table: getJobTableName(jobs),
    column: jobsTableIdColumn,
  } satisfies JSONB.ValueLookup;
  if (job?.type === "manual") {
    /* A new manual run can omit its ID. Existing runs require a readable ID. */
    const withLookup = (fields: JSONB.ObjectType["type"]) => {
      const field = fields.jobId && getFieldTypeObj(fields.jobId);
      if (field?.type !== "string") {
        throw new Error(`Manual job control requires a jobId input: ${jobName}`);
      }
      const jobId = { ...jobIdLookup, optional: field.optional } satisfies JSONB.ValueLookup;
      return { ...fields, jobId };
    };
    if (!isFunctionInputUnion(inputSchema)) {
      return { ...method, inputSchema: withLookup(inputSchema) };
    }
    const [first, ...rest] = inputSchema;
    return { ...method, inputSchema: [withLookup(first), ...rest.map(withLookup)] };
  }
  if (job?.type !== "row" || !job.jobIdColumn) {
    throw new Error(`Job control requires a linked row for ${jobName}`);
  }

  /* A custom run may retain the control metadata but only accept a row. */
  const handler: ServerFunctionDefinition["run"] & Partial<RowJobHandler> = method.run;
  if (!handler.withJobRowFilter) {
    return method;
  }
  const variants = isFunctionInputUnion(inputSchema) ? inputSchema : ([inputSchema] as const);
  const { row } = variants[0];
  if (typeof row !== "object" || row.type !== "RowLookup") {
    throw new Error(`Expected a row lookup for job control: ${jobName}`);
  }
  const { table, jobIdColumn } = job;
  const filter = getLinkedJobFilter(jobIdLookup.table, { table, jobIdColumn }, row);
  const jobId = { ...jobIdLookup, filter };
  return {
    ...method,
    inputSchema: [
      ...variants,
      ...variants.map((fields) => ({ ...omitKeys(fields, ["row"]), jobId })),
    ],
    run: handler.withJobRowFilter(row.filter),
  };
};

export const getLinkedJobFilter = (
  jobsTableName: string,
  sourceRow: NonNullable<JobControlBinding["sourceRow"]>,
  row: JSONB.RowLookup,
) => {
  const { toSourceRow } = getJobJoinPaths(jobsTableName, sourceRow);
  return {
    $existsJoined: { path: [toSourceRow], filter: row.filter ?? {} },
  } satisfies FullFilter<JobRecord, void>;
};
