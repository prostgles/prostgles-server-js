import type {
  ClientServerFunctionSchema,
  DBSchemaTable,
  FileColumnConfig,
  JSONB,
  MaybePromise,
  RawJoinPath,
} from "prostgles-types";
import type {
  AuthConfig,
  AuthRequestParams,
  AuthResultWithSID,
  SessionUser,
} from "./Auth/AuthTypes";
import type { EventTriggerTagFilter } from "./Event_Trigger_Tags";
import type { CreateContext, DbConnection, OnReadyCallback } from "./initProstgles";
import type { EventInfo } from "./Logging";
import type { RestApiConfig } from "./RestApi";
import type { OnSchemaChangeCallback } from "./SchemaWatch/SchemaWatch";
import type { StorageClient } from "./StorageClient/StorageClientTypes";
import type { PGConstraint } from "./TableConfig/fetchTableConstraints";
import type { TableConfig } from "./TableConfig/TableConfigTypes";
import type { JobsOptions } from "./Jobs/JobTypes";
import type { TableHooks } from "./TableHooks/TableHooks";
import type { ResolvedAuditConfig, SchemaConfigAudit } from "./Audit/AuditTypes";

import type { ClientSocketWithCachedData } from "./DboBuilder/DboBuilder";

import type e from "express";
import type pgPromise from "pg-promise";
import type pg from "pg-promise/typescript/pg-subset";
import type { AnyObject } from "prostgles-types";
import type { Server } from "socket.io";
import type { ServerFunctionDefinitions } from "./PublishParser/defineServerFunction";
import type { Awaitable, Publish, PublishParams } from "./PublishParser/PublishParser";

/**
 * Allows uploading and downloading files.
 * Currently supports only S3.
 *
 * Will create a media table that contains file metadata and urls
 * Inserting a file into this table through prostgles will upload it to S3 and insert the relevant metadata into the media table
 * Requesting a file from HTTP GET {fileUrlPath}/{fileId} will:
 *  1. check auth (if provided)
 *  2. check the permissions in publish (if provided)
 *  3. redirect the request to the signed url (if allowed)
 *
 * Specifying referencedTables will:
 *  1. create a column in that table called media
 *  2. create a lookup table lookup_media_{referencedTable} that joins referencedTable to the media table
 */
export type FileTableConfig = {
  /**
   * Name of the table that will contain the file metadata.
   */
  tableName: string;

  /**
   * GET path used in serving media. defaults to /${tableName}
   */
  fileServePath?: string;

  expressApp: e.Express;

  /**
   * If defined the the files will not be deleted immediately
   * Instead, the "deleted" field will be updated to the current timestamp and after the day interval provided in "deleteAfterNDays" the files will be deleted
   * "checkIntervalMinutes" is the frequency in hours at which the files ready for deletion are deleted
   */
  delayedDelete?: {
    /**
     * Minimum amount of time measured in days for which the files will not be deleted after requesting delete
     */
    deleteAfterNDays: number;
    /**
     * How frequently the files will be checked for deletion delay
     */
    checkIntervalHours?: number;
  };

  /**
   * Keeps immutable metadata records for every uploaded file revision.
   * Existing file IDs and URLs continue to resolve to the latest version.
   */
  versioning?: {
    /** Defaults to `${tableName}_versions`. */
    tableName?: string;
    /** Maximum versions kept per file. Undefined keeps every version. */
    maxVersions?: number;
  };

  /**
   * Tables containing derived file content. Only select access is inherited.
   * A name requires one unambiguous direct join to the file or revision table.
   * Explicit paths run from the derived table to the file or revision table.
   * Specify on for each hop with multiple join constraints.
   * Source content permissions are required; explicit publish rules can only narrow access.
   */
  derivedTables?: (string | { tableName: string; joinPath: RawJoinPath })[];

  /**
   * Specifying referencedTables with referenceColumns allows restricting the
   * allowed file types that can be inserted and referenced in the specified tables.
   */
  referencedTables?: {
    [tableName: string]: /**
     * Will ensure these columns reference files_table(id)
     * Prostgles UI will use these hints (obtained through tableHandler.getInfo())
     * */
    { type: "column"; referenceColumns: Record<string, FileColumnConfig> };
  };

  /**
   * Callbacks for file upload and download.
   * Used for custom file handling.
   */
  storageClient: StorageClient;
};

export type ComputedJoin = {
  /** Set joinPath.on to this name when another join connects the same table pair. */
  $joinName: string;
  /** Object schema for request params. Undeclared parameters are rejected. */
  $params?: JSONB.ObjectType["type"];
  /** Trusted server SQL. Helpers validate and quote columns using the declared table order. */
  $sql: (args: {
    left: (column: string) => string;
    right: (column: string) => string;
    /** Validated values. Use asValue when interpolating values into SQL. */
    params: Record<string, unknown>;
    asValue: (value: unknown) => string;
  }) => string;
};
export type Join = {
  tables: [string, string];
  on: (Record<string, string> | ComputedJoin)[];
  /** Replace inferred joins for this table pair. Defaults to false. */
  override?: boolean;
};
export type ColumnJoin = Omit<Join, "on"> & { on: Record<string, string>[] };
type Joins = Join[] | "inferred";

type ModifyClientSchema<SUser extends SessionUser = SessionUser> = (
  table: DBSchemaTable,
  tableConfig: TableConfig[string] | undefined,
  userData: AuthResultWithSID<SUser> | undefined,
  resolvedAuditConfig: ResolvedAuditConfig | undefined,
) => MaybePromise<DBSchemaTable>;

type ModifyClientFunctionSchema<SUser extends SessionUser = SessionUser> = (
  functionSchema: ClientServerFunctionSchema,
  userData: AuthResultWithSID<SUser> | undefined,
) => MaybePromise<ClientServerFunctionSchema>;

export type ProstglesInitOptions<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = {
  /**
   * Database connection details and options
   */
  dbConnection: DbConnection;

  /**
   * Called when the prostgles server is ready to accept connections.
   * It waits for auth, tableConfig and other async configurations to complete before executing
   */
  onReady: OnReadyCallback<S, SUser, Context>;

  /**
   * Creates instance-scoped dependencies after the database object is ready.
   * The returned context is available to onReady, server functions, and table hooks.
   * Registered cleanups run in reverse order before context replacement and destruction.
   */
  createContext?: CreateContext<S, Context>;

  /**
   * Path to the directory where the generated types (`DBGeneratedSchema.d.ts`) will be saved.
   * This file exports a `DBGeneratedSchema` type which contains types for the database tables and
   * can be used as a generic type input for the prostgles instances to ensure type safety
   */
  tsGeneratedTypesDir?: string;
  /**
   * Path to the prostgles instance typescript file.
   * Used to extract the server functions return types for generating the `GeneratedFunctionSchema` type in `DBGeneratedSchema.d.ts`
   */
  tsGeneratedTypesFunctionsPath?: string;

  /**
   * Socket.IO server instance object required to allow clients to connect through websockets
   */
  io?: Server;

  /**
   * Rest API configuration.
   * The REST API allows interacting with the database similarly to the websocket connection.
   * with the exception of subscriptions and realtime features.
   *
   * POST Routes:
   * - /api/db/:tableName/:command
   * - /api/db/sql
   * - /api/methods/:method
   * - /api/schema
   *
   * Example request:
   * ```typescript
   * const res = await fetch(
   *  `http://127.0.0.1:3001/api/db/items/findOne`,
   *  {
   *    method: "POST",
   *    headers: new Headers({
   *      'Authorization': `Bearer ${Buffer.from(token, "utf-8").toString("base64")}`,
   *      'Accept': 'application/json',
   *      'Content-Type': 'application/json'
   *    }),
   *    body: JSON.stringify([{ id: 1 }]),
   *  }
   * );
   * ```
   */
  restApi?: RestApiConfig;

  /**
   * If true then schema watch, subscriptions and syncs will be disabled.
   * No `prostgles` schema will be created which is needed for the realtime features.
   * This is useful when you want to connect to a database and prevent any changes to the schema
   */
  disableRealtime?: boolean;

  /**
   * Data access rules applied to clients.
   * By default, nothing is allowed.
   */
  publish?: Publish<S, SUser>;

  /**
   * If defined and resolves to true then the connected client can run SQL queries
   */
  publishRawSQL?(params: PublishParams<S, SUser>): Awaitable<boolean | "*">;

  /**
   * Server-side functions that can be invoked by the client
   */
  functions?: ServerFunctionDefinitions<S, SUser, Context>;

  /** Durable jobs triggered manually, by row changes or by schedules. */
  jobs?: JobsOptions<S, Context>;

  /**
   * If true then will test all table methods on each socket connect.
   * Not recommended for production
   */
  testRulesOnConnect?: boolean;

  /**
   * Allows defining custom table relationships that can then be used in filters and data inserts.
   * By default FKs are used to infer the joins.
   */
  joins?: Joins;

  /**
   * Maximum select join depth per branch. Defaults to 4. Set to 0 to disable joined selects.
   * Each joined projection counts as one level, including a multi-hop path.
   */
  maxNestedJoinDepth?: number;

  /**
   * If defined then the specified schemas are included/excluded from the prostgles schema.
   * By default only current_schema() is included.
   */
  schemaFilter?: Record<string, 1> | Record<string, 0>;

  /**
   * Path to a SQL file that will be executed on startup (but before onReady).
   */
  sqlFilePath?: string;

  /**
   * If true then will allow transactions on the server through the db.tx method:
   * ```typescript
   *  db.tx(async t => {
   *    await t.items.insert({ name: "a" });
   *    throw new Error("rollback");
   *  })
   * ```
   */
  transactions?: boolean;

  /**
   * Called when a socket connects
   * Use for connection verification. Will disconnect socket on any errors
   */
  onSocketConnect?: (
    args: AuthRequestParams<S, SUser> & { socket: ClientSocketWithCachedData },
  ) => void | Promise<void>;

  /**
   * Called when a socket disconnects
   */
  onSocketDisconnect?: (
    args: AuthRequestParams<S, SUser> & {
      socket: ClientSocketWithCachedData;
      /** Session identifier for cleanup after socket authentication has been cleared. */
      sid: string | undefined;
    },
  ) => void | Promise<void>;

  /**
   * Auth configuration.
   * Supports email and OAuth strategies
   */
  auth?: AuthConfig<S, SUser>;

  /**
   * Used internally for debugging
   */
  DEBUG_MODE?: boolean;

  /**
   * Callback called when a query is executed.
   * Useful for logging or debugging
   */
  onQuery?: (error: any, ctx: pgPromise.IEventContext<pg.IClient>) => void;
  /**
   * Called when a connection error is received from the database
   */
  onConnectionError?: (error: Error, ctx: pgPromise.IEventContext<pg.IClient>) => void;

  /**
   * What schema change watcher to use when watchSchema is enabled:
   * - `"DDL_trigger"` - (default) - Use a database event trigger for schema changes. Requires superuser.
   * - `"prostgles_queries"` - Check db.sql() initiated queries for schema changes. Any other queries are ignored.
   */
  watchSchemaType?: "DDL_trigger" | "prostgles_queries";

  /**
   * Reloads schema on schema change.
   * Either calls the provided callback or triggers "onReady" on both the server
   * and any connected clients when schema changes and also updates `DBGeneratedSchema.d.ts` if enabled.
   * Options:
   * - `true` - "onReady" call and "DBGeneratedSchema" rewrite
   * - `EventTriggerTagFilter` - same as `true` but only on specified events
   * - `"hotReloadMode"` - only rewrites `DBGeneratedSchema.d.ts`. Used in development when server restarts on file change.
   * - `OnSchemaChangeCallback` - custom callback to be fired. Nothing else triggered
   * Useful for development
   */
  watchSchema?: boolean | EventTriggerTagFilter | "hotReloadMode" | OnSchemaChangeCallback;

  /**
   * Called when a notice is received from the database
   */
  onNotice?: (notice: AnyObject, message?: string) => void;

  /**
   * Enables file storage and serving.
   * Currently supports saving files locally or to AWS S3.
   * By designating a file table files can be inserted through the table handler:
   * ```typescript
   * const file = await db.files.insert(
   *    { file: new Buffer("file content"), name: "file.txt" },
   *    { returnType: "*" }
   * );
   *
   * const fileUrl = file.url;
   * ```
   */
  fileTable?: FileTableConfig;

  /**
   * Define tables and SQL views through a configuration object.
   * Allows adding runtime JSONB validation and type safety.
   * Should be used with caution because it tends to revert any changes
   * made to the database schema through SQL queries
   */
  tableConfig?: TableConfig;
  /** Audit committed row changes after bootstrap, before application callbacks run. Requires PostgreSQL 14 or later. */
  audit?: SchemaConfigAudit<S>;

  /**
   * Migration logic used when the new tableConfig version is higher than the one in the database.
   * Use `migrations` for numbered files, or both `version` and `onMigrate` for callbacks.
   * By default server will fail to start if the tableConfig schema changes cannot be applied without errors
   */
  tableConfigMigrations?: TableConfigMigrations;

  /**
   * Allows defining hooks for table events such as insert, update, delete and select.
   */
  tableHooks?: TableHooks<S, Context>;

  /**
   * Useful for logging or debugging
   */
  onLog?: (evt: EventInfo) => Promise<void> | void;

  /**
   * Used to add custom metadata to the table and column schemas.
   * This metadata is then available in the client schema and can be used for custom logic on the client side.
   */
  modifyClientSchema?: ModifyClientSchema<SUser>;
  /** Adds JSON-serializable metadata to each authorized function schema, without its run handler. */
  modifyClientFunctionSchema?: ModifyClientFunctionSchema<SUser>;
};

export type TableConfigMigrations = {
  /**
   * If false then prostgles won't start on any tableConfig error
   * false by default
   */
  silentFail?: boolean;

  /**
   * Table that will contain the schema version number and the tableConfig
   * Defaults to schema_version
   */
  versionTableName?: string;
} & (LegacyTableConfigMigrations | NumberedTableConfigMigrations);

export type LegacyTableConfigMigrations = {
  /**
   * Current schema version number.
   * Must increase on each schema change.
   */
  version: number;

  /**
   * Script executed before tableConfig is loaded and IF an older schema_version is present.
   * Any data conflicting with the new schema changes should be resolved here.
   */
  onMigrate: OnMigrate;
  migrations?: never;
  baseline?: never;
};

export type NumberedTableConfigMigrations = {
  /** Numbered upgrade files, normally loaded with loadTableConfigMigrations. */
  migrations: readonly TableConfigMigration[];
  /** Explicitly adopt an existing database through this version without running those files. */
  baseline?: number;
  version?: never;
  onMigrate?: never;
};

export type TableConfigMigration = {
  /** Filename starting with a positive integer and underscore, e.g. 0002_rename_customer.js. */
  name: string;
  /** Stable content checksum. Applied files must remain unchanged. */
  checksum: string;
  /** Runs before the latest tableConfig; include any intermediate schema changes here. */
  run: OnMigrate;
};

export type OnMigrate = (args: {
  db: pgPromise.ITask<{}>;
  oldVersion: number | undefined;
  getConstraints: (
    table: string,
    column?: string,
    types?: PGConstraint["type"][],
  ) => Promise<PGConstraint[]>;
}) => void | Promise<void>;
