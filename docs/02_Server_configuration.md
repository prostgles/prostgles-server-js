### Configuration options

- **dbConnection** <span style="color: red">required</span> <span style="color: green;">DbConnection</span>

  PostgreSQL connection URI or connection parameters.
- **onReady** <span style="color: red">required</span> <span style="color: green;">OnReadyCallback</span>

  Called after the database handlers and application context are ready, including after
  reinitialization. Initialization does not wait for an async callback to finish.
- **createContext** <span style="color: grey">optional</span> <span style="color: green;">CreateContext</span>

  Creates shared dependencies for `onReady`, server functions, jobs and table hooks.
  Registered cleanups run in reverse order before context replacement or shutdown.
- **tsGeneratedTypesDir** <span style="color: grey">optional</span> <span style="color: green;">string</span>

  Directory where Prostgles writes `DBGeneratedSchema.ts`. Pass its `DBGeneratedSchema`
  type to `createProstgles` for typed table access.
- **tsGeneratedTypesFunctionsPath** <span style="color: grey">optional</span> <span style="color: green;">string</span>

  Path to the TypeScript entry point used to infer return types for `GeneratedFunctionSchema`.
  Unresolved return types default to `unknown`.
- **io** <span style="color: grey">optional</span> <span style="color: green;">Server&lt;DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, any&gt; | undefined</span>

  Socket.IO server that accepts real-time client connections.
- **restApi** <span style="color: grey">optional</span> <span style="color: green;">RestApiConfig</span>

  Exposes table commands, raw SQL, published functions and schema queries as HTTP POST routes.
  Subscriptions and sync require Socket.IO. With `path` set to `/api`, the routes are
  `/api/db/:tableName/:command`, `/api/db/sql`, `/api/methods/:name` and `/api/schema`.
- **disableRealtime** <span style="color: grey">optional</span> <span style="color: green;">boolean | undefined</span>

  Disables subscriptions, sync and database event triggers for schema watching.
  When `watchSchema` is enabled, it falls back to watching queries run through Prostgles.
- **publish** <span style="color: grey">optional</span> <span style="color: green;">Publish</span>

  Controls which tables, rows, columns and operations clients can access. Defaults to none.
- **publishRawSQL** <span style="color: grey">optional</span> <span style="color: green;">(params: PublishParams&lt;S, SUser&gt;) =&gt; Awaitable&lt;boolean | "*"&gt;</span>

  Decides whether this caller may run raw SQL. Return `true` or `"*"` to allow it.
  Raw SQL bypasses table publish rules.
- **functions** <span style="color: grey">optional</span> <span style="color: green;">ServerFunctionDefinitions</span>

  Groups of server functions available to callers matching each group's `userFilter`.
- **jobs** <span style="color: grey">optional</span> <span style="color: green;">JobsOptions</span>

  Durable jobs triggered manually, by row changes or by schedules.
- **testRulesOnConnect** <span style="color: grey">optional</span> <span style="color: green;">boolean | undefined</span>

  Tests published table methods while building the client schema. Adds work on each connection.
- **joins** <span style="color: grey">optional</span> <span style="color: green;">Joins</span>

  Relationships used for joined queries and nested inserts. Set `"inferred"` to use foreign
  keys or supply additional joins. Use `override` to replace an inferred relationship.
- **maxNestedJoinDepth** <span style="color: grey">optional</span> <span style="color: green;">number</span>

  Maximum select join depth per branch. Defaults to 4. Set to 0 to disable joined selects.
  Each joined projection counts as one level, including a multi-hop path.
- **schemaFilter** <span style="color: grey">optional</span> <span style="color: green;">Record&lt;string, 1&gt; | Record&lt;string, 0&gt; | undefined</span>

  PostgreSQL schemas to include (`1`) or exclude (`0`). Defaults to `{ public: 1 }`.
  Supply at least one schema and use a single mode.
- **sqlFilePath** <span style="color: grey">optional</span> <span style="color: green;">string</span>

  Path to the SQL file executed before migrations and `tableConfig` during initialization.
- **transactions** <span style="color: grey">optional</span> <span style="color: green;">boolean | undefined</span>

  Enables `dbo.tx` and `withClientDbTx` for transactions. Throwing rolls back the transaction.
- **onSocketConnect** <span style="color: grey">optional</span> <span style="color: green;">(args: AuthRequestParams&lt;S, SUser&gt; & { socket: ClientSocketWithCachedData; }) =&gt; void | Promise&lt;void&gt;</span>

  Checks a new socket before request handlers are installed. Throw to disconnect it.
- **onSocketDisconnect** <span style="color: grey">optional</span> <span style="color: green;">(args: AuthRequestParams&lt;S, SUser&gt; & { socket: ClientSocketWithCachedData; sid: string | undefined; }) =&gt; void | Promise&lt;...&gt;</span>

  Runs when a socket disconnects. Use `sid` for session cleanup.
- **auth** <span style="color: grey">optional</span> <span style="color: green;">AuthConfig</span>

  Resolves users for client requests and optionally manages login and registration.
- **DEBUG_MODE** <span style="color: grey">optional</span> <span style="color: green;">boolean | undefined</span>

  Enables diagnostic logging for database activity.
- **onQuery** <span style="color: grey">optional</span> <span style="color: green;">(error: any, ctx: IEventContext&lt;IClient&gt;) =&gt; void</span>

  Receives pg-promise query and error events. The error is `undefined` on query events.
- **onConnectionError** <span style="color: grey">optional</span> <span style="color: green;">(error: Error, ctx: IEventContext&lt;IClient&gt;) =&gt; void</span>

  Handles database connection errors.
- **watchSchemaType** <span style="color: grey">optional</span> <span style="color: green;">"DDL_trigger" | "prostgles_queries" | undefined</span>

  How schema changes are detected. The default `"DDL_trigger"` requires a superuser and
  real-time support. Otherwise `"prostgles_queries"` watches only SQL run through Prostgles.
- **watchSchema** <span style="color: grey">optional</span> <span style="color: green;">boolean | EventTriggerTagFilter | "hotReloadMode" | OnSchemaChangeCallback | undefined</span>

  Controls the response to schema changes. Disabled by default.
  - `true` reinitializes the server, regenerates configured types and calls `onReady`.
  - With DDL triggers, `true` watches common schema events and `"*"` watches all supported
    tags. A tag map includes (`1`) or excludes (`0`) specific events.
  - `"hotReloadMode"` refreshes the handlers and rewrites types. Requires `tsGeneratedTypesDir`.
  - A callback receives the change event and handles the refresh itself.
- **onNotice** <span style="color: grey">optional</span> <span style="color: green;">(notice: AnyObject, message?: string | undefined) =&gt; void</span>

  Receives PostgreSQL notices.
- **fileTable** <span style="color: grey">optional</span> <span style="color: green;">FileTableConfig</span>

  Enables file uploads through a managed table and downloads through Express.
- **tableConfig** <span style="color: grey">optional</span> <span style="color: green;">TableConfig</span>

  Defines tables, views, constraints and triggers to apply during initialization.
  Prostgles reconciles managed definitions and may revert manual schema edits.
- **audit** <span style="color: grey">optional</span> <span style="color: green;">SchemaConfigAudit</span>

  Records committed row changes in a managed audit table. Triggers are installed after
  schema setup and before application callbacks. Requires PostgreSQL 14 or later.
- **tableConfigMigrations** <span style="color: grey">optional</span> <span style="color: green;">TableConfigMigrations</span>

  Upgrades existing databases before applying `tableConfig`. Supply numbered `migrations`
  or a target `version` with an `onMigrate` callback.
  - **silentFail** <span style="color: grey">optional</span> <span style="color: green;">boolean | undefined</span>

    Allows startup to continue after logging a table configuration error. Defaults to `false`.
    With auditing enabled, configuration errors always stop initialization.
  - **versionTableName** <span style="color: grey">optional</span> <span style="color: green;">string</span>

    Table that stores migration history and `tableConfig` snapshots. Defaults to `schema_version`.
  - **version** <span style="color: grey">optional</span> <span style="color: green;">number</span>

    Target schema version. Increase it to run `onMigrate` on an existing database.
  - **onMigrate** <span style="color: grey">optional</span> <span style="color: green;">OnMigrate</span>

    Upgrades a database with an older stored version before applying the latest `tableConfig`.
    Skipped when no previous version is recorded.
  - **migrations** <span style="color: grey">optional</span> <span style="color: green;">readonly TableConfigMigration[]</span>

    Upgrade files run in numeric order, typically loaded by `loadTableConfigMigrations`.
    Applied files must keep their original names and checksums.
  - **baseline** <span style="color: grey">optional</span> <span style="color: green;">number</span>

    Last migration already represented by the database. Files through this version are
    recorded without running. Required for existing databases without numbered history.
    Fresh databases default to the latest version. Use 0 to run every file.
- **tableHooks** <span style="color: grey">optional</span> <span style="color: green;">TableHooks</span>

  Runs application callbacks before or after table inserts, updates and deletes.
- **onLog** <span style="color: grey">optional</span> <span style="color: green;">(evt: EventInfo) =&gt; void | Promise&lt;void&gt;</span>

  Receives structured events for connections, authentication, queries, sync and errors.
- **modifyClientSchema** <span style="color: grey">optional</span> <span style="color: green;">ModifyClientSchema</span>

  Customizes table and column metadata sent to the client after publish rules are applied.
- **modifyClientFunctionSchema** <span style="color: grey">optional</span> <span style="color: green;">ModifyClientFunctionSchema</span>

  Adds JSON-serializable metadata to each authorized function schema, without its run handler.