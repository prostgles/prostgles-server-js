import type pgPromise from "pg-promise";
import type {
  AnyObject,
  AtLeastOne,
  DBSchema,
  ExactlyOne,
  FieldFilter,
  FullFilter,
  JobControlOperation,
  JobStatus,
  JobRecord,
  JobValue,
  JSONB,
  MaybePromise,
} from "prostgles-types";
export type {
  JobRecord,
  JobInsertRecord,
  JobValue,
  JobStatus,
  JobControlOperation,
  JobControlFunctionMetadata,
  JobControlBinding,
} from "prostgles-types";
import type { SessionUser } from "../Auth/AuthTypes";
import type {
  DBHandlerServer,
  DBTableHandlersFromSchema,
} from "../DBSchemaBuilder/DBSchemaBuilder";
import type { DbTxTableHandlers } from "../DboBuilder/DboBuilderTypes";
import type { JSONBColumnDef } from "../TableConfig/TableConfigTypes";

/** Named inputs for a job. Each parameter must be optional or provide a default. */
export type ParamsSchema = Record<
  string,
  JSONBColumnDef & ({ optional: true } | { default: unknown })
>;
export type JobParamSchema<P extends JSONBColumnDef> =
  P extends { jsonbSchema: infer Field extends JSONB.JSONBSchema } ? Field
  : { type: NonNullable<P["jsonbSchemaType"]> };
type ParamType<P extends JSONBColumnDef> = JSONB.GetSchemaType<JobParamSchema<P>>;
/** Validated inputs passed to the job handler. Keys with defaults are always present. */
export type ParamsOutput<P extends ParamsSchema> = {
  -readonly [K in keyof P as P[K] extends { default: unknown } ? K : never]: ParamType<P[K]>;
} & {
  -readonly [K in keyof P as P[K] extends { default: unknown } ? never : K]?: ParamType<P[K]>;
};

/** Starts a job for a specific table row. The table must have a primary key. */
export type RowTrigger<S, T extends JobTableName<S>> = {
  type: "row";
  table: T;
  /** Any configured event can start this job. Omit `on` for explicit starts only. */
  on?: {
    insert?: true;
    /**
     * `true` matches every update, including unchanged values. A field filter requires
     * at least one selected value to change. Use `"*"` to watch all columns.
     */
    update?: true | FieldFilter<JobRow<S, T>>;
    /**
     * Each successful run of a named job on this row queues a start. Use `"success"`
     * to start immediately or `"treeSettled"` to wait for all descendants to settle.
     * Failed and cancelled descendants count as settled. Pending retries and dependencies
     * awaiting dispatch keep the tree open, including those from earlier attempts.
     * Shared follow-ups of top-level jobs queue by default until the preceding tree settles.
     * Other nested starts cannot queue behind an active tree or restart their own root job.
     *
     * The child inherits the parent's execution user and checks `when` against the current row.
     * Writing `jobIdColumn` runs table hooks but skips automatic job triggers. Enqueue errors
     * are recorded on the child when possible. Siblings proceed independently.
     * Workers leave unknown children queued for another worker. Drain pending starts
     * before retiring the last worker for a child. Cycles are rejected.
     */
    after?: Record<string, "success" | "treeSettled">;
  };
  /**
   * Column that stores the latest job ID, including reruns. It must be outside the primary
   * key and reference the jobs table's id. The write runs table hooks in the enqueue transaction.
   */
  jobIdColumn?: keyof JobRow<S, T> & string;
  /** Filter the current row must match to start the job. Omit to accept any row. */
  when?: FullFilter<JobRow<S, T>, S extends DBSchema ? S : void>;
};
/** Starts jobs on a schedule. Workers skip occurrences missed while all were offline. */
export type ScheduleTrigger = {
  type: "schedule";
  /** Five-field cron expression with optional leading seconds. */
  cron: string;
  /** IANA time zone used to evaluate the schedule. Defaults to UTC. */
  timezone?: string;
};
/** Starts a job only when explicitly requested through the jobs API. */
export type ManualTrigger = { type: "manual" };
export const jobRetentionStatuses = [
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies readonly JobStatus[];
/**
 * Limits how many completed runs to keep and for how long, by status. A string sets `maxAge`.
 * Cleanup removes runs that exceed either limit. Omitted statuses and `"forever"` keep all runs.
 */
export type JobRetention =
  | "forever"
  | Partial<
      Record<
        (typeof jobRetentionStatuses)[number],
        | string
        | AtLeastOne<{
            /**
             * Retention period after `finished_at` in milliseconds or as a PostgreSQL interval.
             * The duration must be positive.
             */
            maxAge: number | string;
            /** Keep the newest runs of this status. Zero removes all eligible runs. */
            maxCount: number;
          }>
      >
    >;
/** Data and controls available to the handler for one job attempt. */
export type JobContext<
  S,
  T extends JobTableName<S> | undefined,
  P extends ParamsSchema,
  Context = undefined,
> = {
  /** Current trigger row, fetched at the start of each attempt. Undefined for non-row jobs. */
  row: T extends string ? Required<JobRow<S, T>> : undefined;
  params: ParamsOutput<P>;
  /** Table handlers with the permissions selected by `runAs`. */
  dbo: DBHandlerServer<S>;
  /** Jobs started during this attempt are children of the current run. */
  jobs: Jobs;
  /** Execution user, if any. System jobs retain their caller even with unrestricted `dbo`. */
  user: SessionUser["user"] | undefined;
  /** Application dependencies returned by `createContext`. */
  context: Context;
  /**
   * Run ID, attempt number and reason. Resuming after graceful shutdown keeps the attempt number.
   */
  run: { id: string; attempt: number; reason: "trigger" | "rerun" | "retry" };
  /** Signals cancellation or timeout. The handler must observe it to stop work. */
  signal: AbortSignal;
  /** Updates completed and total counts. Both must be finite and satisfy `0 <= done <= total`. */
  progress: (done: number, total: number) => Promise<void>;
  /** Updates the counts and progress label in one write. Pass `null` to clear the label. */
  progressWithMessage: (done: number, total: number, message: string | null) => Promise<void>;
  /** Updates the progress label without changing the counts. Pass `null` to clear it. */
  progressMessage: (message: string | null) => Promise<void>;
  /** Appends timestamped messages to this run's bounded log, including across retries. */
  log: (message: string | readonly string[]) => Promise<void>;
  /** Logs a milestone and updates the progress label and optional counts in one write. */
  logProgress: (
    message: string,
    progress?: NonNullable<JobRecord["progress_numeric"]>,
  ) => Promise<void>;
  /** Appends a message to the `warnings` column without failing the attempt. */
  warn: (message: string) => Promise<void>;
  /**
   * Saves and retrieves JSON state across attempts of this run. `get` returns `undefined`
   * until the first checkpoint is saved.
   */
  checkpoint: { get<C>(): Promise<C | undefined>; set<C>(value: C): Promise<void> };
  /** Fails the job immediately and skips any remaining retries. */
  fail: (reason: string) => never;
};

type SharedJobConflictPolicy = "queue" | "replace" | "skip";
type RowJobOptions<S, T extends JobTableName<S>> = RowTrigger<S, T> & { retention?: never };
type NonRowJobOptions = (ScheduleTrigger | ManualTrigger) & {
  onConflict?: SharedJobConflictPolicy;
  /**
   * History policy for manual and scheduled jobs. Cleanup preserves the current
   * scheduling minute to prevent duplicate runs.
   */
  retention: JobRetention;
};

/** Defines when a job runs, which inputs it accepts and how each attempt executes. */
export type JobDefinition<
  S = void,
  T extends JobTableName<S> | undefined = JobTableName<S> | undefined,
  P extends ParamsSchema = ParamsSchema,
  Context = undefined,
> = JobDefinitionOptions<S, T, P, Context> &
  (T extends JobTableName<S> ? RowJobOptions<S, T> : NonRowJobOptions);

/** Job definitions keyed by the names used in `jobs.start` and `on.after`. */
export type JobsConfig<S = void, Context = undefined> = Record<
  string,
  WithParamsSchema<
    | { [T in JobTableName<S>]: JobDefinition<S, T, any, Context> }[JobTableName<S>]
    | JobDefinition<S, undefined, any, Context>
  >
>;
/* Apply Omit to each variant so scheduled jobs still require cron. */
type WithParamsSchema<Job> =
  Job extends unknown ? Omit<Job, "params"> & { params?: ParamsSchema } : never;

/** Configures the job worker and the table that stores its runs. */
export type JobsOptions<S = void, Context = undefined> = {
  definitions: JobsConfig<S, Context>;
  /** Table managed by `tableConfig` for job runs. Defaults to `prostgles_jobs`. */
  tableName?: string;
};

/** Infers a job's params and row while sharing the application's schema/context. */
export const createJobDefiner =
  <S = void, Context = undefined>(): DefineJob<S, Context> =>
  <Definition>(definition: Definition) =>
    definition;

type DefineJob<S, Context> = {
  <T extends JobTableName<S>, const P extends ParamsSchema = {}>(
    definition: JobDefinitionOptions<S, T, P, Context> & RowJobOptions<S, T>,
  ): JobDefinition<S, T, P, Context>;
  <
    const P extends ParamsSchema = {},
    Type extends NonRowJobOptions["type"] = NonRowJobOptions["type"],
  >(
    definition: JobDefinition<S, undefined, P, Context> & { type: Type },
  ): JobDefinition<S, undefined, P, Context> & { type: Type };
};

export const jobControlStatuses: Record<JobControlOperation, readonly JobStatus[]> = {
  startOrRetry: ["failed", "cancelled"],
  rerun: ["succeeded"],
  cancel: ["pending", "running"],
};

/** Controls a row job by its primary key or its currently linked run. */
export type JobControlOptions<S = void, Row extends AnyObject = AnyObject> = ExactlyOne<{
  /** Supply all primary key columns. */
  row: AnyObject;
  /** The caller must be able to read the run and its source row. */
  rowJobId: string;
}> & {
  /** Recheck the action's row lookup against the locked source row. */
  rowFilter?: JSONB.RowLookup["filter"];
  /** Prepares the operation in the same transaction. Preserve the row and its job ID. */
  run?: (
    row: Row,
    dbx: DBTableHandlersFromSchema<S>,
    params: Record<string, JobValue>,
  ) => MaybePromise<void>;
} & (
    | { operation: "cancel"; params?: never }
    | {
        operation: Exclude<JobControlOperation, "cancel">;
        /** Supplied values override previous inputs on retry or rerun. */
        params?: Record<string, JobValue>;
      }
  );
/** Controls a manual job by run ID or starts a new run. */
export type ManualJobControlOptions<S = void> = {
  /** Run to control. Omit only for a new `startOrRetry` request. */
  jobId?: string;
  /** Inputs for the new run. Supplied values override previous inputs on retry or rerun. */
  params?: Record<string, JobValue>;
  operation: JobControlOperation;
  /** Prepares the operation in the same transaction. `job` is undefined for a new run. */
  run?: (context: {
    job: JobRecord | undefined;
    params: Record<string, JobValue>;
    dbx: DBTableHandlersFromSchema<S>;
  }) => MaybePromise<void>;
};
/**
 * Starts, reads and controls job runs. Mutations use a new transaction unless bound with
 * `withTransaction`. Calls without an execution user or explicit `userId` are trusted server
 * operations. `control` requires an execution user.
 */
export type Jobs = {
  /**
   * Binds operations to this instance's `dbx` from `dbo.tx`, `withClientDbTx` or a table hook.
   * The binding expires when the transaction ends.
   */
  withTransaction: (dbx: object) => Jobs;
  /** Reads a run by ID. For a user, the jobs table's `publish.select` limits rows and fields. */
  get: (id: string, options?: { userId: string }) => Promise<Partial<JobRecord> | undefined>;
  /**
   * Enqueues a job by name. Row jobs require `options.row` with the primary key and must
   * satisfy `when`. Authorize client calls through a published server function.
   */
  start: (
    name: string,
    params?: Record<string, JobValue>,
    options?: { row?: JobRecord["target_row_pkey"]; userId?: string },
  ) => Promise<{ jobId: string }>;
  /**
   * Cancels a pending run or requests cancellation of a running job.
   * Authorize client calls through a published server function.
   */
  cancel: (id: string) => Promise<void>;
  /**
   * Creates a new run using the previous parameters plus any supplied overrides. The caller
   * is `options.userId` or the current user. Authorize client calls through a published function.
   */
  rerun: (
    id: string,
    params?: Record<string, JobValue>,
    options?: { userId: string },
  ) => Promise<{ jobId: string }>;
  /** Applies an operation to a row or manual job on behalf of the current user. */
  control: {
    <S = void, Row extends AnyObject = AnyObject>(
      name: string,
      options: JobControlOptions<S, Row>,
    ): Promise<{ jobId: string }>;
    <S = void>(name: string, options: ManualJobControlOptions<S>): Promise<{ jobId: string }>;
  };
};
export type JobTransaction = { t: pgPromise.ITask<{}>; dbx: DbTxTableHandlers };
export type RuntimeJobDefinition = JobDefinition<void, string | undefined, ParamsSchema, unknown>;
type JobDefinitionOptions<
  S,
  T extends JobTableName<S> | undefined,
  P extends ParamsSchema,
  Context,
> = {
  /** Input schema used to validate job parameters and apply defaults. */
  params?: P;
  /**
   * Identity used for the row lookup and the handler's `dbo`. Defaults to `"system"`.
   * `"user"` uses the caller's permissions and is unavailable for scheduled jobs.
   */
  runAs?: "system" | "user" | { userId: string };
  /**
   * Retry policy for failed attempts and stalled workers. Each has its own limit and backoff
   * count. Graceful shutdowns consume neither.
   */
  retry?: {
    /**
     * Attempt limit including the first run. Failed attempts are retried only with a retry policy.
     */
    maxAttempts: number;
    /** Maximum recoveries after a worker stalls. Defaults to 3. Set to 0 to disable recovery. */
    maxStalledCount?: number;
    /** How the delay changes between retries. Defaults to `"fixed"`. */
    backoff?: "exponential" | "fixed";
    /** Initial retry delay in milliseconds. Defaults to 1000. */
    delayMs?: number;
  };
  /** Time limit per attempt in milliseconds. Expiry aborts the handler's `signal`. */
  timeoutMs?: number;
  /**
   * How to handle an active run with the same job name and, for row jobs, primary key.
   * Queue by default, request cancellation with `"replace"`, or reuse the active run with
   * `"skip"`. Within a job tree, a nested start can only reuse its own child.
   * Row jobs can also use `"reject"` to throw immediately on a conflict.
   * A successful run stays active for conflict handling until its `"treeSettled"` follow-ups
   * settle. Queued replacements wait for those follow-ups too.
   */
  onConflict?: SharedJobConflictPolicy | "reject";
  /** Maximum parallel runs across workers. Defaults to 1. Same-key runs are serialized. */
  concurrency?: number;
  /** Executes one attempt. Successful JSON results are stored in `output`. */
  run: (ctx: JobContext<S, T, P, Context>) => Promise<JobValue | void>;
};
type JobTableName<S> = S extends DBSchema ? keyof S & string : string;
type JobRow<S, T extends string> =
  S extends Record<T, { columns: infer R extends AnyObject }> ? R : AnyObject;
