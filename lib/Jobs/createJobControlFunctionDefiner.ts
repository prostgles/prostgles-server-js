import type { AnyObject, JSONB, MaybePromise } from "prostgles-types";
import type { SessionUser } from "../Auth/AuthTypes";
import type { DBTableHandlersFromSchema } from "../DBSchemaBuilder/DBSchemaBuilder";
import type {
  ServerFunctionContextMarker,
  ServerFunctionDefinition,
  UnrestrictedFunctionContext,
} from "../PublishParser/defineServerFunction";
import type {
  JobControlOperation,
  JobsConfig,
  JobValue,
  ManualTrigger,
  ParamsOutput,
  ParamsSchema,
} from "./JobTypes";
import { getJobControlInput } from "./getJobControlInput";
import type { RowJobHandler } from "./getJobTableActions";
import {
  createManualJobControlFunction,
  type ManualJobControlFunctionContext,
} from "./createManualJobControlFunction";
import {
  getAllowedJobControlOperations,
  getJobControlOperation,
  type JobControlOperations,
  type SelectedJobControlOperation,
} from "./jobControlFunctionUtils";

/**
 * Row controls accept { row } and optionally params. Manual controls accept { jobId, params }.
 * An operation array requires callers to choose an operation, even for a single entry.
 * Omit jobId only for a new manual startOrRetry. Existing rows/runs must be readable by the caller.
 */
export const createJobControlFunctionDefiner =
  <S = void, Context = undefined, SUser extends SessionUser = SessionUser>() =>
  <Definitions extends JobsConfig<S, Context>>(jobs: Definitions) =>
  <
    Name extends ControllableJobName<Definitions>,
    const Selection extends JobControlOperations,
    AllowParamOverrides extends true | undefined = undefined,
  >(definition: {
    jobName: Name;
    operation: Selection;
    /** Let callers override this row job's params on start, retry and rerun. */
    allowParamOverrides?: Definitions[Name] extends ManualTrigger ? never : AllowParamOverrides;
    description?: string;
    /** Validate and prepare in the control transaction. Throw to roll back everything. */
    run?: (
      context: (Definitions[Name] extends ManualTrigger ?
        ManualJobControlFunctionContext<S, SUser, Context, JobParams<Definitions, Name>>
      : JobControlFunctionContext<
          S,
          SUser,
          Context,
          JobRow<Definitions, Name>,
          JobParams<Definitions, Name>
        >) & {
        operation: SelectedJobControlOperation<Selection>;
      },
    ) => MaybePromise<void>;
  }) => {
    const { jobName, operation: selection, description, run } = definition;
    const job = jobs[jobName];
    if (!job) {
      throw new Error(`Unknown job: ${jobName}`);
    }
    getAllowedJobControlOperations(selection);
    const params = job.params as JobParamsSchema<Definitions, Name> | undefined;
    const createManualControl = createManualJobControlFunction<
      S,
      SUser,
      Context,
      JobParamsSchema<Definitions, Name>,
      Selection
    >;
    const createRowControl = createRowJobControlFunction<
      S,
      SUser,
      Context,
      JobRow<Definitions, Name>,
      JobParamsSchema<Definitions, Name>,
      Selection,
      AllowParamOverrides
    >;
    type FunctionDefinition =
      Definitions[Name] extends ManualTrigger ? ReturnType<typeof createManualControl>
      : ReturnType<typeof createRowControl>;
    if (job.type === "manual") {
      return createManualControl({
        jobName,
        selection,
        description,
        params,
        run: run as Parameters<typeof createManualControl>[0]["run"],
      }) as FunctionDefinition;
    }
    if (job.type !== "row" || !job.jobIdColumn) {
      throw new Error(
        `Job control requires a manual job or a row job with jobIdColumn: ${jobName}`,
      );
    }
    return createRowControl({
      jobName,
      selection,
      description,
      table: job.table,
      params,
      allowParamOverrides: definition.allowParamOverrides,
      run: run as Parameters<typeof createRowControl>[0]["run"],
    }) as FunctionDefinition;
  };

const createRowJobControlFunction = <
  S,
  SUser extends SessionUser,
  Context,
  Row extends AnyObject,
  Schema extends ParamsSchema,
  Selection extends JobControlOperations,
  AllowParamOverrides extends true | undefined,
>({
  jobName,
  selection,
  description,
  table,
  params,
  allowParamOverrides,
  run,
}: {
  jobName: string;
  selection: Selection;
  description: string | undefined;
  table: string;
  params: Schema | undefined;
  allowParamOverrides?: AllowParamOverrides;
  run:
    | ((
        context: JobControlFunctionContext<S, SUser, Context, Row, ParamsOutput<Schema>> & {
          operation: SelectedJobControlOperation<Selection>;
        },
      ) => MaybePromise<void>)
    | undefined;
}) => {
  const target = { row: { type: "RowLookup" as const, table } };
  const withJobRowFilter =
    (rowFilter: JSONB.RowLookup["filter"]) =>
    (
      input: ({ row: AnyObject } | { jobId: string }) & {
        operation?: JobControlOperation;
        params?: Record<string, JobValue>;
      },
      context: UnrestrictedFunctionContext<S, SUser, Context>,
    ) => {
      const operation = getJobControlOperation(selection, input);
      return context.jobs.control<S, Row>(jobName, {
        rowFilter,
        ...("row" in input ? { row: input.row } : { rowJobId: input.jobId }),
        ...(operation === "cancel" ? { operation } : { operation, params: input.params }),
        run:
          run &&
          ((row, dbx, params) =>
            run({
              ...context,
              row,
              params: params as ParamsOutput<Schema>,
              operation,
              dbx,
              jobs: context.jobs.withTransaction(dbx),
            })),
      });
    };
  /* Keep the ability to bind a row filter on the handler so replacing run opts out. */
  const handler = withJobRowFilter(undefined);
  Object.assign(handler, { withJobRowFilter } satisfies RowJobHandler);
  const functionDefinition = {
    inputSchema: getJobControlInput({
      params,
      selection,
      start: target,
      existing: target,
      allowParamOverrides,
    }),
    description,
    unrestrictedDbAccess: true,
    jobControl: { jobName, operation: selection },
    run: handler,
  } as const;
  return functionDefinition satisfies ServerFunctionDefinition as typeof functionDefinition &
    ServerFunctionContextMarker<S, SUser, Context>;
};

type ControllableJobName<Definitions> = {
  [Name in keyof Definitions]: Definitions[Name] extends { type: "row" | "manual" } ? Name : never;
}[keyof Definitions] &
  string;

type JobRow<
  Definitions extends Record<string, { run: (...args: any[]) => unknown }>,
  Name extends keyof Definitions,
> = NonNullable<Parameters<Definitions[Name]["run"]>[0]["row"]>;

type JobParams<
  Definitions extends Record<string, { run: (...args: any[]) => unknown }>,
  Name extends keyof Definitions,
> = Parameters<Definitions[Name]["run"]>[0]["params"];

type JobControlFunctionContext<S, SUser extends SessionUser, Context, Row, Params> = Omit<
  UnrestrictedFunctionContext<S, SUser, Context>,
  "dbo" | "db" | "sql"
> & {
  row: Row;
  params: Params;
  /** Transactional handlers for validation and preparation writes. */
  dbx: DBTableHandlersFromSchema<S>;
};

type JobParamsSchema<
  Definitions extends Record<string, { params?: ParamsSchema }>,
  Name extends keyof Definitions,
> = NonNullable<Definitions[Name]["params"]>;
