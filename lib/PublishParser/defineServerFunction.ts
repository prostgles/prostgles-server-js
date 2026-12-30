import type {
  AnyObject,
  DBSchema,
  FullFilter,
  FunctionInputSchema,
  JSONBObjectTypeIfDefined,
  MaybePromise,
  SQLHandler,
} from "prostgles-types";
import type { SessionUser } from "../Auth/AuthTypes";
import type {
  DBHandlerServer,
  DBHandlerServerRestricted,
} from "../DBSchemaBuilder/DBSchemaBuilder";
import type { DB } from "../initProstgles";
import type { JobControlFunctionMetadata, Jobs } from "../Jobs/JobTypes";
import type { PublishParams } from "./publishTypesAndUtils";
import type { ClientHandlers } from "../WebsocketAPI/getClientHandlers";

type FunctionContextBase<S, SUser extends SessionUser, Context> = Pick<
  PublishParams<S, SUser>,
  "tables" | "clientReq" | "clientInfo"
> & {
  context: Context;
  jobs: Jobs;
  user: S extends DBSchema ?
    S["users"]["columns"] extends AnyObject ?
      Required<S["users"]["columns"]>
    : SUser["user"]
  : SUser["user"];
};

/**
 * Default server function context. `dbo` and `withClientDbTx` enforce the caller's publish rules.
 */
export type RestrictedFunctionContext<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = FunctionContextBase<S, SUser, Context> & {
  dbo: DBHandlerServerRestricted<S>;
  withClientDbTx: ClientHandlers<S>["withClientDbTx"];
};

/**
 * Context for functions with `unrestrictedDbAccess`. Provides server table handlers and direct
 * SQL access. Use `getClientDBHandlers` for operations subject to the caller's publish rules.
 */
export type UnrestrictedFunctionContext<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = FunctionContextBase<S, SUser, Context> & {
  dbo: DBHandlerServer<S>;
  db: DB;
  sql: SQLHandler;
  getClientDBHandlers: PublishParams<S, SUser>["getClientDBHandlers"];
};

/** Data and database access passed as the second argument to a published server function. */
export type ServerFunctionContext =
  | RestrictedFunctionContext<void, SessionUser, unknown>
  | UnrestrictedFunctionContext<void, SessionUser, unknown>;

/** Defines a callable server function. Use `defineFunction` to infer its inputs and context. */
export type ServerFunctionDefinition = {
  /**
   * Schema used to validate the caller's arguments. An array describes alternative input shapes.
   */
  inputSchema?: FunctionInputSchema;
  description?: string;
  /** Grants the handler direct server database access. By default `dbo` uses the caller's rules. */
  unrestrictedDbAccess?: true;
  /** Describes the job operations this function exposes to clients. */
  jobControl?: JobControlFunctionMetadata;
  /** Handles the validated input and execution context. The result is returned to the caller. */
  run: (...args: any[]) => MaybePromise<unknown>;
};

declare const serverFunctionContext: unique symbol;
/** Carries schema, user and context types through function composition. Has no runtime value. */
export type ServerFunctionContextMarker<S, SUser extends SessionUser, Context = undefined> = {
  [serverFunctionContext]?: [S, SUser, [Context] extends [undefined] ? never : Context];
};

type DefineFunctionArgs<TInput extends FunctionInputSchema | undefined, Context, Return> = {
  /** Schema for the arguments passed to `run`. An array describes alternative input shapes. */
  inputSchema?: TInput;
  description?: string;
  /** Handles the validated input and execution context. */
  run: (args: JSONBObjectTypeIfDefined<TInput>, context: Context) => MaybePromise<Return>;
};

export function defineFunction<
  const TInput extends FunctionInputSchema | undefined = undefined,
  S = void,
  SUser extends SessionUser = SessionUser,
  Return = unknown,
  Context = undefined,
>(
  args: DefineFunctionArgs<TInput, UnrestrictedFunctionContext<S, SUser, Context>, Return> & {
    unrestrictedDbAccess: true;
  },
): typeof args & ServerFunctionContextMarker<S, SUser, Context>;

export function defineFunction<
  const TInput extends FunctionInputSchema | undefined = undefined,
  S = void,
  SUser extends SessionUser = SessionUser,
  Return = unknown,
  Context = undefined,
>(
  args: DefineFunctionArgs<TInput, RestrictedFunctionContext<S, SUser, Context>, Return> & {
    unrestrictedDbAccess?: undefined;
  },
): typeof args & ServerFunctionContextMarker<S, SUser, Context>;
export function defineFunction(args: unknown) {
  return args;
}

type UsersTableRow<S> =
  S extends DBSchema ?
    S extends { users: { columns: infer UserRow extends AnyObject } } ?
      UserRow
    : AnyObject
  : AnyObject;

type ValidDbSchema<S> = S extends DBSchema ? S : void;

/** Functions keyed by their client-visible names. Names must be unique across groups. */
export type ServerFunctionGroupFunctions<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = Record<string, ServerFunctionDefinition & ServerFunctionContextMarker<S, SUser, Context>>;

/** Functions that share an access rule for the calling user. */
export type ServerFunctionGroup<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = {
  /**
   * Filter passed to `auth.findUser` together with the caller's ID. Only matching users get
   * access to this group's functions.
   */
  userFilter: FullFilter<UsersTableRow<S>, ValidDbSchema<S>>;
  functions: ServerFunctionGroupFunctions<S, SUser, Context>;
};

/**
 * Function groups keyed by configuration name. Clients call functions by their individual names.
 */
export type ServerFunctionDefinitions<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = Record<string, ServerFunctionGroup<S, SUser, Context>>;

/**
 * Creates a schema-aware identity helper for defining a server function group
 * while preserving its inferred function names and return types.
 */
export const createFunctionGroupDefiner = <
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
>() => {
  return <const T extends ServerFunctionGroup<S, SUser, Context>>(group: T): T => group;
};

/** Creates a schema-aware function group definer with application context. */
export const createFunctionGroupDefinerWithContext = <
  S,
  Context,
  SUser extends SessionUser = SessionUser,
>() => createFunctionGroupDefiner<S, SUser, Context>();

/**
 * Creates a schema-aware identity helper for function maps that are composed
 * into a server function group elsewhere.
 */
export const createFunctionsDefiner = <
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
>() => {
  return <const T extends ServerFunctionGroupFunctions<S, SUser, Context>>(functions: T): T =>
    functions;
};

/** Creates a schema-aware function-map definer with application context. */
export const createFunctionsDefinerWithContext = <
  S,
  Context,
  SUser extends SessionUser = SessionUser,
>() => createFunctionsDefiner<S, SUser, Context>();
