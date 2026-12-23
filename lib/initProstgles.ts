import type { ExecutionContext } from "./ExecutionContext";
import { withAuditQueryContext } from "./Audit/withAuditQueryContext";
import { deferDbQueries } from "./deferDbQueries";
import type pgPromise from "pg-promise";
import type pg from "pg-promise/typescript/pg-subset";
import type { MaybePromise, SQLHandler, TableSchema } from "prostgles-types";
import type { SessionUser } from "./Auth/AuthTypes";
import { removeExpressRoutesTest } from "./Auth/utils/removeExpressRoute";
import { DBEventsManager } from "./DBEventsManager";
import type { DboBuilder } from "./DboBuilder/DboBuilder";
import type { DBHandlerServer } from "./DBSchemaBuilder/DBSchemaBuilder";
import { getDbConnection } from "./getDbConnection";
import type { DBHandlerServerInternal, Prostgles } from "./Prostgles";
import { getIsSuperUser } from "./Prostgles";
import type { ProstglesInitOptions } from "./ProstglesTypes";
import type { PermissionScope } from "./PublishParser/PublishParser";
import { SchemaWatch } from "./SchemaWatch/SchemaWatch";
import { updateConfiguration, type clientOnlyUpdateKeys } from "./updateConfiguration";
import { sleep } from "./utils/utils";
import { getAdminClient } from "./DboBuilder/runSql/getAdminClient";
import type { ClientDBHandlerRequest, GetClientDBHandlers } from "./WebsocketAPI/getClientHandlers";
import type { Jobs } from "./Jobs/JobTypes";

/** PostgreSQL connection URI or connection parameters. */
export type DbConnection = string | pg.IConnectionParameters<pg.IClient>;
export type DbConnectionOpts = pg.IDefaults;

export type PGP = pgPromise.IMain<{}, pg.IClient>;
/** The pg-promise database used for direct SQL queries and transactions. */
export type DB = pgPromise.IDatabase<{}, pg.IClient>;

export type UpdatableOptions<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
> = Pick<
  ProstglesInitOptions<S, SUser, Context>,
  | "io"
  | "fileTable"
  | "restApi"
  | "tableHooks"
  | "tableConfig"
  | "audit"
  | "schemaFilter"
  | "auth"
  | "publish"
  | "functions"
  | "jobs"
  | "publishRawSQL"
  | "tsGeneratedTypesDir"
  | "tsGeneratedTypesFunctionsPath"
  | "modifyClientSchema"
  | "modifyClientFunctionSchema"
  | "createContext"
>;
export type OnInitReason =
  | {
      type: "schema change";
      query: string;
      command: string | undefined;
    }
  | {
      type: "prgl.update";
      newOpts: Omit<
        UpdatableOptions<void, SessionUser, any>,
        (typeof clientOnlyUpdateKeys)[number]
      >;
    }
  | {
      type: "init" | "prgl.restart" | "TableConfig" | "dbo.refresh";
    };

/** Database access and schema information shared by `createContext` and `onReady`. */
type OnReadyParamsCommon = {
  /** Raw pg-promise database. Use `dbo` for table handlers. */
  db: DB;
  sql: SQLHandler;
  tables: TableSchema[];
  /** What triggered initialization, such as a schema change or a configuration update. */
  reason: OnInitReason;
};
export type OnReadyParamsBasic = OnReadyParamsCommon & {
  dbo: DBHandlerServerInternal;
  context: any;
};
/** Database handlers, schema and application context passed to `onReady`. */
export type OnReadyParams<S, Context = undefined> = OnReadyParamsCommon & {
  dbo: DBHandlerServer<S>;
  context: Context;
};

/** Releases resources owned by an application context before replacement or shutdown. */
export type ContextCleanup = () => MaybePromise<void>;
/** Database access and lifecycle callbacks available while creating the application context. */
export type CreateContextParams<S> = OnReadyParamsCommon & {
  dbo: DBHandlerServer<S>;
  /**
   * Returns the current execution when called. Outside a job, function, client operation
   * or table hook it returns `undefined`.
   */
  getExecution: () => ExecutionContext | undefined;
  /** Registers a cleanup callback. Cleanups run in reverse order of registration. */
  onCleanup: (cleanup: ContextCleanup) => void;
};
/** Builds shared dependencies for one Prostgles instance after its database handlers are ready. */
export type CreateContext<S, Context> = (params: CreateContextParams<S>) => MaybePromise<Context>;

export type OnReadyCallback<S, SUser extends SessionUser, Context = undefined> = (
  params: OnReadyParams<S, Context>,
  update: (newOpts: UpdatableOptions<S, SUser, Context>, force?: true) => Promise<void>,
) => void | Promise<void>;
export type OnReadyCallbackBasic = (
  params: OnReadyParamsBasic,
  update: (newOpts: UpdatableOptions<void, SessionUser, any>, force?: true) => Promise<void>,
) => void | Promise<void>;

/** Initialized server instance with database access, application context and lifecycle controls. */
export type InitResult<
  S = void,
  SUser extends SessionUser = SessionUser,
  Context = undefined,
  ClientSchema = S,
> = {
  /** Starts, inspects and controls background jobs. */
  jobs: Jobs;
  /** Server table handlers, exposed as `dbo` in `onReady`. */
  db: DBHandlerServer<S>;
  context: Context;
  sql: SQLHandler;
  /** Raw pg-promise database, exposed as `db` in `onReady`. */
  _db: DB;
  /** pg-promise instance used to create `_db`. */
  pgp: PGP;
  io: ProstglesInitOptions<S, SUser, Context>["io"];
  /** Drop cached authentication and reconnect affected sessions, removing their subscriptions. */
  invalidateAuth: (sessionIds: readonly string[]) => void;
  /** Closes connections, releases resources and stops the instance. Safe to call again. */
  destroy: () => Promise<boolean>;
  /** Generates TypeScript definitions for the database schema. */
  getTSSchema: typeof DboBuilder.prototype.getTsDefinitions;
  /** Returns the current table and view metadata. */
  getSchema: typeof DboBuilder.prototype.getSchema;
  /** Forces a rewrite of the generated schema file in `tsGeneratedTypesDir`. */
  reWriteDBSchema: () => Promise<void>;
  /** Applies changed options. Pass `true` as the second argument to reapply unchanged values. */
  update: (newOpts: UpdatableOptions<S, SUser, Context>, force?: true) => Promise<void>;
  /** Reinitializes the instance with its current options and returns the new handlers. */
  restart: () => Promise<InitResult<S, SUser, Context, ClientSchema>>;
  options: ProstglesInitOptions<S, SUser, Context>;
  /**
   * Builds handlers with the caller's published permissions. The generic defaults to the
   * configured client schema. Only pass a `userId` chosen by trusted server code.
   */
  getClientDBHandlers: GetClientDBHandlers<ClientSchema>;

  /** Resolves PostgreSQL type information for query result fields. */
  getFieldsWithTypes: typeof DboBuilder.prototype.getDetailedFieldInfo;
};

export const initProstgles = async function (
  this: Prostgles,
  onReady: OnReadyCallbackBasic,
  reason: OnInitReason,
): Promise<InitResult<void, SessionUser, any>> {
  this.checkNotDestroyed();
  this.loaded = false;
  const expressApp =
    this.opts.fileTable?.expressApp ??
    this.opts.restApi?.expressApp ??
    this.opts.auth?.loginSignupConfig?.app;

  /** Crucial in ensuring the runtime version of express works as expected */
  if (expressApp) {
    await removeExpressRoutesTest(expressApp);
  }

  if (!this.db) {
    let existingAppName = "";
    let connString = "";
    if (typeof this.opts.dbConnection === "string") {
      connString = this.opts.dbConnection;
    } else if (this.opts.dbConnection.connectionString) {
      connString = this.opts.dbConnection.connectionString;
    } else {
      existingAppName = this.opts.dbConnection.application_name ?? "";
    }

    if (connString) {
      try {
        const url = new URL(connString);
        existingAppName =
          url.searchParams.get("application_name") ?? url.searchParams.get("ApplicationName") ?? "";
      } catch {}
    }

    const conObj =
      typeof this.opts.dbConnection === "string" ?
        { connectionString: this.opts.dbConnection }
      : this.opts.dbConnection;
    const application_name = `prostgles ${this.appId} ${existingAppName}`;

    /* 1. Connect to db */
    const { db, pgp } = getDbConnection({
      withQueryContext: (query) => withAuditQueryContext(this, query),
      onQuery: this.opts.onQuery,
      onConnectionError: this.opts.onConnectionError,
      DEBUG_MODE: this.opts.DEBUG_MODE,
      dbConnection: { ...conObj, application_name },
      onNotice: (notice) => {
        if (this.opts.onNotice) this.opts.onNotice(notice);
        if (this.dbEventsManager) {
          this.dbEventsManager.onNotice(notice);
        }
      },
    });

    this.adminClient = await getAdminClient(db);

    /** Drop stale triggers */
    await db
      .any(
        `
      WITH active_app_ids AS (
        SELECT DISTINCT (string_to_array(application_name, ' '))[2] AS app_id
        FROM pg_stat_activity
        WHERE application_name LIKE 'prostgles %'
      )
      DELETE FROM prostgles.app_triggers
      WHERE app_id NOT IN (SELECT app_id FROM active_app_ids)
      AND app_id != $1
      `,
        [this.appId],
      )
      .catch(() => {});

    this.dbForSchema = db;
    this.db = deferDbQueries(db, () => this.schemaReady);
    this.pgp = pgp;
    this.isSuperUser = await getIsSuperUser(db);
  }
  this.checkDb();

  const db = this.db;
  const pgp = this.pgp;
  if (!pgp) throw new Error("Database connection is not initialized");

  try {
    await this.cleanupContext();

    await this.tableConfigurator?.destroy();
    await this.initTableConfig(reason);
    const tableConfigurator = this.tableConfigurator;
    if (!tableConfigurator) throw new Error("Table configurator is not initialized");
    await tableConfigurator.setTableOnMounts();
    // onMount may create additional targets; validate joins against the completed schema.
    await tableConfigurator.refresh();
    await this.jobs.validate();
    await this.createContext(reason);
    // Context setup may resolve publish rules that require mutation triggers.
    await tableConfigurator.sync();
    this.initRestApi();

    // Preserve schema events queued during reinitialization.
    this.schemaWatch ??= await SchemaWatch.create(this.dboBuilder);

    if (this.opts.publish) {
      if (!this.opts.io && !this.opts.restApi) {
        console.warn("IO missing. Publish has no effect without io or restApi");
      }

      /* 3.9 Check auth config */
      this.initAuthHandler();

      /* 4. Set publish and auth listeners */
      this.initPublishParser();
      this.setupSocketIO();
    } else if (this.opts.auth) {
      throw "Auth config does not work without publish";
    }

    this.dbEventsManager = new DBEventsManager(db, pgp);

    await this.writeDBSchema();

    /* 5. Finish init and provide DBO object */
    try {
      if (!this.destroyed) {
        if (!this.dbo) throw new Error("Database handlers are not initialized");
        void onReady(
          {
            sql: this.dboBuilder.sql,
            dbo: this.dbo,
            db,
            tables: this.dboBuilder.tables,
            reason,
            context: this.context,
          },
          async (...args) => {
            await updateConfiguration(this, onReady, ...args);
          },
        );
      }
    } catch (err) {
      console.error("Prostgles: Error within onReady: \n", err);
    }

    this.loaded = !this.destroyed;
    if (this.loaded) this.jobs.start();
    const getContext = () => this.context;
    const initResult: InitResult<void, SessionUser, any> = {
      jobs: this.jobs.api,
      db: this.dbo as DBHandlerServer,
      get context() {
        return getContext();
      },
      sql: this.dboBuilder.sql,
      _db: db,
      pgp,
      io: this.opts.io,
      invalidateAuth: (sessionIds) => {
        const affectedSessions = new Set(sessionIds);
        for (const socket of [...this.connectedSockets]) {
          const sid = this.authHandler.getValidatedSid({ socket });
          if (!sid || !affectedSessions.has(sid)) continue;
          this.authHandler.clearSocketSession(socket);
          socket.conn.close();
        }
      },
      getTSSchema: this.dboBuilder.getTsDefinitions,
      getSchema: this.dboBuilder.getSchema,
      reWriteDBSchema: () => this.writeDBSchema(true),
      options: this.opts,
      update: async (...args) => {
        await updateConfiguration(this, onReady, ...args);
      },
      getFieldsWithTypes: this.dboBuilder.getDetailedFieldInfo,
      restart: () => this.init(onReady, { type: "prgl.restart" }),
      destroy: async () => {
        if (this.destroyed) return true;
        console.log("destroying prgl instance");
        this.destroyed = true;
        await this.schemaWatch?.destroy();
        if (this.opts.io) {
          this.opts.io.off("connection", this.onSocketConnected);
          // Close transports so clients can reconnect, but keep the caller's server reusable.
          for (const socket of this.opts.io.sockets.sockets.values()) {
            socket.conn.close();
          }
        }
        this.restApi?.destroy();
        await this.cleanupContext();
        this.destroyExecutionContext();
        await this.dboBuilder.destroy();
        this.authHandler.destroy();
        await this.tableConfigurator?.destroy();
        this.dbo = undefined;
        this.db = undefined;
        this.dbForSchema = undefined;
        await db.$pool.end();
        await this.adminClient?.end().catch(() => {});
        this.adminClient = undefined;
        await sleep(1000);
        return true;
      },
      getClientDBHandlers: async <ClientSchema = void>(
        clientReq: ClientDBHandlerRequest,
        scope: PermissionScope | undefined,
      ) => this.getClientDBHandlers<ClientSchema>(clientReq, scope),
    };

    return initResult;
  } catch (e: any) {
    await this.cleanupContext();
    console.trace(e);
    throw "init issues: " + (e as Error).toString();
  }
};
