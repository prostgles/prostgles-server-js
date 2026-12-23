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
 * Configures uploads, downloads and the table that stores file metadata. The storage client
 * holds the bytes locally or in cloud storage. Downloads use the caller's published access.
 */
export type FileTableConfig = {
  /** Name of the managed file metadata table. */
  tableName: string;

  /** Base path for file downloads by ID. Defaults to `/${tableName}`. Omit the trailing slash. */
  fileServePath?: string;

  /** Express application on which to register the download route. */
  expressApp: e.Express;

  /**
   * Marks deleted files with a `deleted` timestamp and keeps their content in storage.
   * Prostgles currently leaves permanent removal to the application.
   */
  delayedDelete?: {
    /** Retention period in days for application-managed cleanup. Prostgles does not enforce it. */
    deleteAfterNDays: number;
    /** Cleanup interval in hours. Prostgles does not schedule a cleanup task. */
    checkIntervalHours?: number;
  };

  /**
   * Keeps metadata for each uploaded revision. A file's ID and URL resolve to the latest
   * version. Append `?version=1` to request a specific revision.
   */
  versioning?: {
    /**
     * Name of the managed revision table. Defaults to `${tableName}_versions`.
     * Use a separate name and leave this table out of `tableConfig`.
     */
    tableName?: string;
    /** Maximum revisions retained per file. Use a positive integer or omit to keep all versions. */
    maxVersions?: number;
  };

  /**
   * Tables whose read access depends on access to the source file or revision.
   * A table name requires an unambiguous direct join. Explicit paths start at the derived
   * table. Specify `on` for ambiguous hops. Explicit publish rules can only narrow access.
   */
  derivedTables?: (string | { tableName: string; joinPath: RawJoinPath })[];

  /**
   * Upload restrictions for columns that reference files. Configure accepted file types and
   * size limits per referencing table and column.
   */
  referencedTables?: {
    [tableName: string]: {
      type: "column";
      /**
       * Upload rules keyed by the column referencing the file ID. Choose a content group,
       * MIME type or file extension filter, with an optional size limit in MB.
       */
      referenceColumns: Record<string, FileColumnConfig>;
    };
  };

  /**
   * Backend for storing, retrieving and deleting file contents. Use `getLocalStorageClient`
   * for local files or supply a cloud storage client.
   */
  storageClient: StorageClient;
};

/** A named SQL join condition built from column references and validated request parameters. */
export type ComputedJoin = {
  /** Unique name within this table pair. Use it in `joinPath.on` to select this condition. */
  $joinName: string;
  /** Schema for parameters supplied by the caller. Undeclared parameters are rejected. */
  $params?: JSONB.ObjectType["type"];
  /**
   * Builds the SQL condition. `left` and `right` quote columns in the declared table order.
   * Use `asValue` to quote parameter values.
   */
  $sql: (args: {
    left: (column: string) => string;
    right: (column: string) => string;
    /** Request parameters validated against `$params`. */
    params: Record<string, unknown>;
    asValue: (value: unknown) => string;
  }) => string;
};
/** Relationship between two tables. Put all conditions for the pair in a single `on` array. */
export type Join = {
  /** Left and right table names, in the order used by `on`. */
  tables: [string, string];
  /**
   * Alternative join conditions. Each object maps left columns to right columns or defines
   * a named SQL condition.
   */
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

/**
 * Configuration for one Prostgles server. The type parameters describe its database schema,
 * session user and application context.
 */
export type ProstglesInitOptions<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = {
  /** PostgreSQL connection URI or connection parameters. */
  dbConnection: DbConnection;

  /**
   * Called after the database handlers and application context are ready, including after
   * reinitialization. Initialization does not wait for an async callback to finish.
   */
  onReady: OnReadyCallback<S, SUser, Context>;

  /**
   * Creates shared dependencies for `onReady`, server functions, jobs and table hooks.
   * Registered cleanups run in reverse order before context replacement or shutdown.
   */
  createContext?: CreateContext<S, Context>;

  /**
   * Directory where Prostgles writes `DBGeneratedSchema.ts`. Pass its `DBGeneratedSchema`
   * type to `createProstgles` for typed table access.
   */
  tsGeneratedTypesDir?: string;
  /**
   * Path to the TypeScript entry point used to infer return types for `GeneratedFunctionSchema`.
   * Unresolved return types default to `unknown`.
   */
  tsGeneratedTypesFunctionsPath?: string;

  /** Socket.IO server that accepts real-time client connections. */
  io?: Server;

  /**
   * Exposes table commands, raw SQL, published functions and schema queries as HTTP POST routes.
   * Subscriptions and sync require Socket.IO. With `path` set to `/api`, the routes are
   * `/api/db/:tableName/:command`, `/api/db/sql`, `/api/methods/:name` and `/api/schema`.
   *
   * @example
   * ```typescript
   * const res = await fetch("/api/db/items/findOne", {
   *   method: "POST",
   *   headers: { "Content-Type": "application/json" },
   *   body: JSON.stringify([{ id: 1 }]),
   * });
   * ```
   */
  restApi?: RestApiConfig;

  /**
   * Disables subscriptions, sync and database event triggers for schema watching.
   * When `watchSchema` is enabled, it falls back to watching queries run through Prostgles.
   */
  disableRealtime?: boolean;

  /** Controls which tables, rows, columns and operations clients can access. Defaults to none. */
  publish?: Publish<S, SUser>;

  /**
   * Decides whether this caller may run raw SQL. Return `true` or `"*"` to allow it.
   * Raw SQL bypasses table publish rules.
   */
  publishRawSQL?(params: PublishParams<S, SUser>): Awaitable<boolean | "*">;

  /** Groups of server functions available to callers matching each group's `userFilter`. */
  functions?: ServerFunctionDefinitions<S, SUser, Context>;

  /** Durable jobs triggered manually, by row changes or by schedules. */
  jobs?: JobsOptions<S, Context>;

  /**
   * Tests published table methods while building the client schema. Adds work on each connection.
   */
  testRulesOnConnect?: boolean;

  /**
   * Relationships used for joined queries and nested inserts. Set `"inferred"` to use foreign
   * keys or supply additional joins. Use `override` to replace an inferred relationship.
   */
  joins?: Joins;

  /**
   * Maximum select join depth per branch. Defaults to 4. Set to 0 to disable joined selects.
   * Each joined projection counts as one level, including a multi-hop path.
   */
  maxNestedJoinDepth?: number;

  /**
   * PostgreSQL schemas to include (`1`) or exclude (`0`). Defaults to `{ public: 1 }`.
   * Supply at least one schema and use a single mode.
   */
  schemaFilter?: Record<string, 1> | Record<string, 0>;

  /** Path to the SQL file executed before migrations and `tableConfig` during initialization. */
  sqlFilePath?: string;

  /**
   * Enables `dbo.tx` and `withClientDbTx` for transactions. Throwing rolls back the transaction.
   *
   * @example
   * ```typescript
   * await dbo.tx(async (dbx) => {
   *   await dbx.items.insert({ name: "a" });
   *   throw new Error("rollback");
   * });
   * ```
   */
  transactions?: boolean;

  /** Checks a new socket before request handlers are installed. Throw to disconnect it. */
  onSocketConnect?: (
    args: AuthRequestParams<S, SUser> & { socket: ClientSocketWithCachedData },
  ) => void | Promise<void>;

  /** Runs when a socket disconnects. Use `sid` for session cleanup. */
  onSocketDisconnect?: (
    args: AuthRequestParams<S, SUser> & {
      socket: ClientSocketWithCachedData;
      /** Session identifier for cleanup after socket authentication has been cleared. */
      sid: string | undefined;
    },
  ) => void | Promise<void>;

  /** Resolves users for client requests and optionally manages login and registration. */
  auth?: AuthConfig<S, SUser>;

  /** Enables diagnostic logging for database activity. */
  DEBUG_MODE?: boolean;

  /** Receives pg-promise query and error events. The error is `undefined` on query events. */
  onQuery?: (error: any, ctx: pgPromise.IEventContext<pg.IClient>) => void;
  /** Handles database connection errors. */
  onConnectionError?: (error: Error, ctx: pgPromise.IEventContext<pg.IClient>) => void;

  /**
   * How schema changes are detected. The default `"DDL_trigger"` requires a superuser and
   * real-time support. Otherwise `"prostgles_queries"` watches only SQL run through Prostgles.
   */
  watchSchemaType?: "DDL_trigger" | "prostgles_queries";

  /**
   * Controls the response to schema changes. Disabled by default.
   * - `true` reinitializes the server, regenerates configured types and calls `onReady`.
   * - With DDL triggers, `true` watches common schema events and `"*"` watches all supported
   *   tags. A tag map includes (`1`) or excludes (`0`) specific events.
   * - `"hotReloadMode"` refreshes the handlers and rewrites types. Requires `tsGeneratedTypesDir`.
   * - A callback receives the change event and handles the refresh itself.
   */
  watchSchema?: boolean | EventTriggerTagFilter | "hotReloadMode" | OnSchemaChangeCallback;

  /** Receives PostgreSQL notices. */
  onNotice?: (notice: AnyObject, message?: string) => void;

  /**
   * Enables file uploads through a managed table and downloads through Express.
   *
   * @example
   * ```typescript
   * const file = await dbo.files.insert(
   *   { data: Buffer.from("file content"), original_name: "file.txt" },
   *   { returning: "*" },
   * );
   * ```
   */
  fileTable?: FileTableConfig;

  /**
   * Defines tables, views, constraints and triggers to apply during initialization.
   * Prostgles reconciles managed definitions and may revert manual schema edits.
   */
  tableConfig?: TableConfig;
  /**
   * Records committed row changes in a managed audit table. Triggers are installed after
   * schema setup and before application callbacks. Requires PostgreSQL 14 or later.
   */
  audit?: SchemaConfigAudit<S>;

  /**
   * Upgrades existing databases before applying `tableConfig`. Supply numbered `migrations`
   * or a target `version` with an `onMigrate` callback.
   */
  tableConfigMigrations?: TableConfigMigrations;

  /** Runs application callbacks before or after table inserts, updates and deletes. */
  tableHooks?: TableHooks<S, Context>;

  /** Receives structured events for connections, authentication, queries, sync and errors. */
  onLog?: (evt: EventInfo) => Promise<void> | void;

  /** Customizes table and column metadata sent to the client after publish rules are applied. */
  modifyClientSchema?: ModifyClientSchema<SUser>;
  /** Adds JSON-serializable metadata to each authorized function schema, without its run handler. */
  modifyClientFunctionSchema?: ModifyClientFunctionSchema<SUser>;
};

/**
 * Versioned upgrades for a managed schema. Pending migrations, table changes and trigger
 * updates share a transaction.
 */
export type TableConfigMigrations = {
  /**
   * Allows startup to continue after logging a table configuration error. Defaults to `false`.
   * With auditing enabled, configuration errors always stop initialization.
   */
  silentFail?: boolean;

  /**
   * Table that stores migration history and `tableConfig` snapshots. Defaults to `schema_version`.
   */
  versionTableName?: string;
} & (LegacyTableConfigMigrations | NumberedTableConfigMigrations);

export type LegacyTableConfigMigrations = {
  /** Target schema version. Increase it to run `onMigrate` on an existing database. */
  version: number;

  /**
   * Upgrades a database with an older stored version before applying the latest `tableConfig`.
   * Skipped when no previous version is recorded.
   */
  onMigrate: OnMigrate;
  migrations?: never;
  baseline?: never;
};

export type NumberedTableConfigMigrations = {
  /**
   * Upgrade files run in numeric order, typically loaded by `loadTableConfigMigrations`.
   * Applied files must keep their original names and checksums.
   */
  migrations: readonly TableConfigMigration[];
  /**
   * Last migration already represented by the database. Files through this version are
   * recorded without running. Required for existing databases without numbered history.
   * Fresh databases default to the latest version. Use 0 to run every file.
   */
  baseline?: number;
  version?: never;
  onMigrate?: never;
};

/** One numbered upgrade applied before the latest table definitions. */
export type TableConfigMigration = {
  /** Migration filename. Start with a unique positive integer and `_`, as in `0002_rename.js`. */
  name: string;
  /** Stable content checksum. Applied files must remain unchanged. */
  checksum: string;
  /** Applies this upgrade. Include any intermediate schema changes needed by later migrations. */
  run: OnMigrate;
};

/** Upgrades the schema or data inside the migration transaction. Throw to roll it back. */
export type OnMigrate = (args: {
  /** Transaction shared by all pending migrations and the final schema changes. */
  db: pgPromise.ITask<{}>;
  /** Schema version immediately before this step. */
  oldVersion: number | undefined;
  /** Lists existing constraints on a table, optionally filtered by column and constraint type. */
  getConstraints: (
    table: string,
    column?: string,
    types?: PGConstraint["type"][],
  ) => Promise<PGConstraint[]>;
}) => void | Promise<void>;
