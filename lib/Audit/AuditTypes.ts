/** Table names in the supplied schema. Without a schema, any string is accepted. */
export type SchemaConfigTableName<S> = [S] extends [void] ? string : Extract<keyof S, string>;
/** Column names for one table in the supplied schema. Without a schema, any string is accepted. */
export type SchemaConfigColumnName<S, T extends SchemaConfigTableName<S>> =
  [S] extends [void] ? string
  : T extends keyof S ?
    S[T] extends { columns: infer C } ?
      Extract<keyof C, string>
    : never
  : never;

/** Columns used to identify a row and control what appears in its audit history. */
export type SchemaConfigAuditTableOptions<S, T extends SchemaConfigTableName<S>> = {
  /**
   * Columns saved in `old_id` and `new_id` to identify the affected row.
   * Defaults to the primary key. Required for tables without a primary key.
   */
  idColumns?: readonly SchemaConfigColumnName<S, T>[];
  /**
   * Columns to omit from the old and new row snapshots. Updates that only change these
   * columns produce no audit event. The list can contain up to 512 columns and must leave
   * out every column in `idColumns`.
   *
   * If you drop or rename an excluded column, update this list. Writes to the table fail
   * until Prostgles refreshes the audit triggers after migrations.
   */
  excludeColumns?: readonly SchemaConfigColumnName<S, T>[];
};
/** Tables to audit. Use `1` for the default column settings or specify them per table. */
export type SchemaConfigAuditIncludedTables<S> = {
  [T in SchemaConfigTableName<S>]?: 1 | SchemaConfigAuditTableOptions<S, T>;
};
/** Tables to skip when auditing all other eligible tables. */
export type SchemaConfigAuditExcludedTables<S> = {
  [T in SchemaConfigTableName<S>]?: 0;
};
/** Records row changes and, optionally, published function calls in separate audit tables. */
export type SchemaConfigAudit<S = void> = {
  /** Name of the append-only table that stores row changes. */
  tableName: string;
  /** Name of the table that records the start and outcome of each published function call. */
  invocationsTableName?: string;
  /**
   * Tables to audit or skip within `schemaFilter`. Omit or pass `{}` for all eligible tables.
   * Use either inclusion or exclusion rules. Views, hypertables and audit tables are ineligible.
   */
  tables?: SchemaConfigAuditIncludedTables<S> | SchemaConfigAuditExcludedTables<S>;
};

/** Validated audit targets with all column defaults resolved. */
export type ResolvedAuditConfig = {
  tableName: string;
  tables: Record<string, Required<SchemaConfigAuditTableOptions<void, string>>>;
};
