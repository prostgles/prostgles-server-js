import type { DBHandlerServer, PublishFullyTyped } from "../DBSchemaBuilder/DBSchemaBuilder";
import type { LocalParams, TableOrViewInfo } from "../DboBuilder/DboBuilder";
import type { DB, DBHandlerServerInternal } from "../Prostgles";

export type Awaitable<T> = T | Promise<T>;

export type DboTable = {
  tableName: string;
  clientReq: AuthClientRequest | undefined;
};
export type DboTableCommand = DboTable & {
  command: string;
};

import type pgPromise from "pg-promise";
import type {
  AnyObject,
  DBSchema,
  FieldFilter,
  FullFilter,
  MaybePromise,
  RequiredNestedInsert,
  SelectParams,
  SQLHandler,
  TableSchema,
} from "prostgles-types";
import type { AuthClientRequest, LoginClientInfo, SessionUser } from "../Auth/AuthTypes";
import type { TableSchemaColumn } from "../DboBuilder/DboBuilderTypes";
import type { ClientHandlers, GetClientDBHandlers } from "../WebsocketAPI/getClientHandlers";
import { isArray } from "../utils/utils";
import { getSelectFieldIntersection } from "./mergeSelectRules";

export type InsertRequestData = {
  data: object | object[];
  returning: FieldFilter;
};
export type SelectRequestData = {
  filter: object;
  params: SelectParams;
};
export type DeleteRequestData = {
  filter: object;
  returning: FieldFilter;
};
export type UpdateRequestDataOne<R extends AnyObject, S extends DBSchema | void = void> = {
  filter: FullFilter<R, S>;
  data: Partial<R>;
  returning: FieldFilter<R>;
};
export type UpdateReq<R extends AnyObject, S extends DBSchema | void = void> = {
  filter: FullFilter<R, S>;
  data: Partial<R>;
};
export type UpdateRequestDataBatch<R extends AnyObject> = {
  data: UpdateReq<R>[];
};
export type UpdateRequestData<R extends AnyObject = AnyObject> =
  UpdateRequestDataOne<R> | UpdateRequestDataBatch<R>;

export type OnCommitCallback<DBO = DBHandlerServerInternal> = (args: {
  db: DB;
  dbo: DBO;
}) => MaybePromise<unknown>;
export type OnCommit<DBO = DBHandlerServerInternal> = (callback: OnCommitCallback<DBO>) => void;

export type TransactionCallbacks<DBO = DBHandlerServerInternal> = {
  /** Registers work to run after the outer transaction commits. Callback errors are logged. */
  onCommit: OnCommit<DBO>;
  /**
   * Registers work to run if the outer transaction rejects. Callback errors are logged.
   * If COMMIT acknowledgement failed, verify the outcome before destructive cleanup.
   */
  onRollback: OnCommit<DBO>;
};

export type ValidateBeforeRowArgsCommon<R = AnyObject, DBX = DBHandlerServerInternal> = {
  dbx: DBX;
  tx: pgPromise.ITask<{}> | DB;
  command: "insert" | "insertOnConflictDoUpdate" | "update";
  data: Partial<R>;
  filter: AnyObject | undefined;
};
export type ValidateRowArgsCommon<
  R = AnyObject,
  DBX = DBHandlerServerInternal,
  InputDataType = R,
> = {
  row: R;
  dbx: DBX;
  tx: pgPromise.ITask<{}> | DB;
} & (
  | {
      command: "delete";
      data: unknown;
    }
  | {
      command: "insert";
      /** The whole input, including all rows for a bulk insert. */
      data: Partial<InputDataType> | Partial<InputDataType>[];
    }
  | {
      command: "update";
      data: Partial<InputDataType>;
    }
);

/** Hook that can validate or replace pending data before an insert or update. */
export type BeforeEachTsTrigger<R, DBX, Context = undefined> = {
  commands: Partial<Record<"insert" | "update", 1>>;
  /**
   * Input fields that activate the hook. Any listed field with a value other than `undefined`
   * qualifies, including `null` and unchanged values.
   */
  changedFields?: (keyof R)[];
  /**
   * Checks pending data. Return `row` to replace it and optionally pass `hookContext` to the
   * next hook. Throw to reject the write.
   */
  validate: (
    params: ValidateBeforeRowArgsCommon<R, DBX> &
      TransactionCallbacks<DBX> & {
        localParams: undefined | LocalParams;
        /** Data passed from the previous `beforeEach` hook for this input. */
        hookContext: AnyObject | undefined;
        context: Context;
      },
  ) => MaybePromise<void | { row: Partial<R>; hookContext?: AnyObject }>;
};

/** Validates each affected row after SQL runs. Throwing rolls back the write. */
export type AfterEachTsTrigger<R, DBX, Context = undefined, InputDataType = R> = {
  commands: Partial<Record<"insert" | "update" | "delete", 1>>;
  /** Prevents this hook from triggering itself through nested writes. Defaults to `false`. */
  preventRecursion?: boolean;
  /**
   * Columns to compare on updates. Changes to any listed column qualify.
   * Inserts and deletes always qualify.
   */
  changedFields?: (keyof R)[];
  validate: (
    params: ValidateRowArgsCommon<R, DBX, InputDataType> &
      TransactionCallbacks<DBX> & {
        localParams: undefined | LocalParams;
        context: Context;
      },
  ) => MaybePromise<void>;
};

export type ValidateRowsArgsCommon<R = AnyObject, DBX = DBHandlerServerInternal> = {
  /** Affected rows after insert or update, or their state before deletion. */
  rows: R[];
  dbx: DBX;
  tx: pgPromise.ITask<{}> | DB;
} & (
  | {
      command: "delete";
      data: unknown;
    }
  | {
      command: "insert";
      /** Input for the entire insert, including rows handled by other hooks. */
      data: R[];
    }
  | {
      command: "update";
      /** Input for the entire update, even if only some rows matched this hook. */
      data: Partial<R>[];
    }
);

/** Validates a batch of affected rows after the per-row hooks in the same transaction. */
export type AfterAllTsTrigger<R, DBX, Context = undefined> = {
  commands: Partial<Record<"insert" | "update" | "delete", 1>>;
  /** Prevents this hook from triggering itself through nested writes. Defaults to `false`. */
  preventRecursion?: boolean;
  /**
   * Columns to compare on updates. Only rows with a change in at least one listed column qualify.
   */
  changedFields?: string[];
  validate: (
    params: ValidateRowsArgsCommon<R, DBX> &
      TransactionCallbacks<DBX> & {
        localParams: undefined | LocalParams;
        context: Context;
      },
  ) => Promise<void>;
};

/**
 * Runs once per affected batch after the outer transaction commits. Errors are logged and
 * cannot roll back the write.
 */
export type AfterCommitTsTrigger<R, DBO, Context = undefined, ClientSchema = void> = {
  commands: Partial<Record<"insert" | "update" | "delete", 1>>;
  /** Prevents this hook from triggering itself through nested writes. Defaults to `false`. */
  preventRecursion?: boolean;
  /**
   * Columns to compare on updates. Only rows with a change in at least one listed column qualify.
   */
  changedFields?: (keyof R)[];
  run: (params: {
    /** Committed rows, or the deleted rows' pre-delete state. */
    rows: R[];
    command: "insert" | "update" | "delete";
    context: Context;
    db: DB;
    dbo: DBO;
    getClientDBHandlers: GetClientDBHandlers<ClientSchema>;
    localParams: undefined | LocalParams;
  }) => MaybePromise<unknown>;
};

export type ValidateRowArgs<R = AnyObject, DBX = DBHandlerServerInternal> = ValidateRowArgsCommon<
  R,
  DBX
> & {
  localParams: LocalParams;
};
export type ValidateRow<R extends AnyObject = AnyObject, S = void> = (
  args: ValidateRowArgs<R, DBHandlerServer<S>>,
) => R | Promise<R>;
export type PostValidateRow<R extends AnyObject = AnyObject, S = void> = (
  args: ValidateRowArgs<R, DBHandlerServer<S>>,
) => void | Promise<void>;
export type PostValidateRowBasic = (args: ValidateRowArgs) => void | Promise<void>;
export type ValidateRowBasic = (args: ValidateRowArgs) => AnyObject | Promise<AnyObject>;

/** Read permissions, filters and limits for one table or view. */
export type SelectRule<Cols extends AnyObject = AnyObject, S extends DBSchema | void = void> = {
  /** Columns the client can read. Use an exclusion map to hide specific columns. */
  fields: FieldFilter<Cols>;

  /** Columns the client can sort by. Defaults to `fields`. Use `[]` to disable sorting. */
  orderByFields?: FieldFilter<Cols>;

  /** Maximum rows per select. Use a positive integer. Omit or pass `null` for no published cap. */
  maxLimit?: number | null;

  /** Filter applied to every read in addition to the client's filter. */
  forcedFilter?: FullFilter<Cols, S>;

  /** Columns the client can filter by. Defaults to `fields`. */
  filterFields?: FieldFilter<Cols>;

  /** Minimum interval between subscription updates in milliseconds. Defaults to 0. */
  subscribeThrottle?: number;

  /** Disables individual real-time methods otherwise available through the select rule. */
  disableMethods?: Partial<Record<"sync" | "subscribe", 1>>;
};

export type CommonInsertUpdateRule<
  Cols extends AnyObject = AnyObject,
  S extends DBSchema | void = void,
> = {
  /** Condition each resulting row must satisfy. A failed check rolls back the write. */
  checkFilter?: SelectRule<Cols, S>["forcedFilter"];

  /** Values supplied by the server on every write. The client cannot override these fields. */
  forcedData?: Partial<Cols>;
};

/** Controls client inserts, including nested writes and validation. */
export type InsertRule<
  Cols extends AnyObject = AnyObject,
  S extends DBSchema | void = void,
> = CommonInsertUpdateRule<Cols, S> & {
  /** Columns the client may supply when inserting rows. */
  fields: SelectRule<Cols>["fields"];

  /** Columns an insert may return. Defaults to select fields, falling back to insert fields. */
  returningFields?: SelectRule<Cols>["fields"];

  /**
   * Checks or transforms each insert row after `beforeEach` and before field validation.
   * Return the row to insert.
   */
  preValidate?: S extends DBSchema ? ValidateRow<Cols, S> : ValidateRowBasic;

  /**
   * Runs for each inserted row after SQL, inside the mutation transaction.
   * Throw to roll back. Use tableHooks.beforeEach to transform input data.
   */
  postValidate?: S extends DBSchema ? PostValidateRow<Required<Cols>, S> : PostValidateRowBasic;

  /**
   * Parent tables and columns that may insert into this table through a nested write.
   * Setting this option blocks direct inserts.
   */
  allowedNestedInserts?: {
    table: string;
    column: string;
  }[];

  /**
   * Related rows required with each parent. `ftable` names the related table and the input key.
   * Supply at least one row per parent, subject to `minRows` and `maxRows`.
   */
  requiredNestedInserts?: RequiredNestedInsert[];
};

/** Controls which rows clients can update and what they may change. */
export type UpdateRule<
  Cols extends AnyObject = AnyObject,
  S extends DBSchema | void = void,
> = CommonInsertUpdateRule<Cols, S> & {
  /** Columns the client may update when no `dynamicFields` rule matches. */
  fields: SelectRule<Cols>["fields"];

  /**
   * Overrides the writable columns for rows matching a filter. Filters must be disjoint.
   * An update targeting multiple rules fails. With no match, `fields` applies.
   * `ON CONFLICT DO UPDATE` is unavailable with these rules.
   */
  dynamicFields?: {
    filter: FullFilter<Cols, S>;
    fields: SelectRule<Cols>["fields"];
  }[];

  /** Restricts which existing rows the client may update. Use `checkFilter` for the new values. */
  forcedFilter?: SelectRule<Cols, S>["forcedFilter"];

  /**
   * Columns the client may use to target an update. Defaults to the select rule's filter fields,
   * or none without a read rule.
   */
  filterFields?: SelectRule<Cols>["fields"];

  /** Columns an update may return. Defaults to select fields, falling back to update fields. */
  returningFields?: SelectRule<Cols>["fields"];

  /**
   * Runs for each updated row after SQL, inside the mutation transaction.
   * Throw to roll back. Use tableHooks.beforeEach to transform input data.
   */
  postValidate?: S extends DBSchema ? PostValidateRow<Required<Cols>, S> : PostValidateRowBasic;

  /** Disables batch updates while retaining individual updates. */
  disableMethods?: Partial<Record<"updateBatch", 1>>;
};

/** Controls which rows clients can delete and what they may read back. */
export type DeleteRule<Cols extends AnyObject = AnyObject, S extends DBSchema | void = void> = {
  /** Restricts which rows the client may delete, in addition to the client's filter. */
  forcedFilter?: SelectRule<Cols, S>["forcedFilter"];

  /** Columns the client may use to target a delete. */
  filterFields: FieldFilter<Cols>;

  /**
   * Columns a delete may return. Defaults to select fields, falling back to delete filter fields.
   */
  returningFields?: SelectRule<Cols>["filterFields"];

  /** Checks the prepared delete filter before execution. Throw to reject the delete. */
  validate?(filter: FullFilter<Cols, S>): Awaitable<void>;
};

/** Row identity, change tracking and batch settings for synchronization. */
export type SyncConfig<Cols extends AnyObject = AnyObject> = {
  /** Columns that uniquely identify each row during synchronization. */
  id_fields: (keyof Cols)[];

  /** Numeric column that increases on each change, such as a last-modified timestamp. */
  synced_field: keyof Cols;

  /**
   * EXPERIMENTAL. Disabled by default. If true then server will attempt to delete any records missing from client.
   */
  // allow_delete?: boolean;

  /** Minimum interval between synchronization batches in milliseconds. Defaults to 100. */
  throttle?: number;

  /** Rows sent per synchronization batch. Defaults to 50. */
  batch_size?: number;
};

/**
 * Required but possibly undefined type
 * */
export type Required_ish<T> = {
  [K in keyof Required<T>]: T[K];
};
export type WithRequired<T, K extends keyof T> = T & { [P in K]-?: NonNullable<T[P]> };

export type TableRule<RowType extends AnyObject = AnyObject, S extends DBSchema | void = void> = {
  select?: SelectRule<RowType, S>;
  insert?: InsertRule<RowType, S>;
  update?: UpdateRule<RowType, S>;
  delete?: DeleteRule<RowType, S>;
  sync?: SyncConfig<RowType>;
};

export type ParsedViewRule<S extends AnyObject = AnyObject> = {
  /**
   * What can be read from the table
   */
  select?: WithRequired<SelectRule<S>, "filterFields" | "orderByFields">;
};
export type ParsedTableRule<
  RowType extends AnyObject = AnyObject,
  S extends DBSchema | void = void,
> = ParsedViewRule<RowType> & {
  insert?: WithRequired<InsertRule<RowType, S>, "returningFields">;
  update?: WithRequired<UpdateRule<RowType, S>, "filterFields" | "returningFields">;
  delete?: WithRequired<DeleteRule<RowType, S>, "returningFields">;
};

export const parsePublishTableRule = <R extends ParsedPublishTable>(tableRules: R | undefined) => {
  const selectRules: ParsedTableRule["select"] | undefined = tableRules?.select && {
    ...tableRules.select,
    /**
     * Unless specified. Filtering should be allowed on fields the user can select
     */
    filterFields: tableRules.select.filterFields ?? tableRules.select.fields,
    orderByFields: tableRules.select.orderByFields ?? tableRules.select.fields,
  };

  // Mutation defaults only include fields granted by every select rule.
  const defaultSelectFields = getSelectFieldIntersection(selectRules, "fields");
  const defaultSelectFilterFields = getSelectFieldIntersection(selectRules, "filterFields");

  const parsedTableRules: ParsedTableRule | undefined = tableRules && {
    ...tableRules,
    select: selectRules,
    insert: tableRules.insert && {
      ...tableRules.insert,
      returningFields:
        tableRules.insert.returningFields ?? defaultSelectFields ?? tableRules.insert.fields,
    },
    update: tableRules.update && {
      ...tableRules.update,
      filterFields: tableRules.update.filterFields ?? defaultSelectFilterFields ?? [],
      returningFields:
        tableRules.update.returningFields ?? defaultSelectFields ?? tableRules.update.fields,
    },
    delete: tableRules.delete && {
      ...tableRules.delete,
      returningFields:
        tableRules.delete.returningFields ?? defaultSelectFields ?? tableRules.delete.filterFields,
    },
  };
  return parsedTableRules;
};

/** Client permissions for a single table or view, grouped by operation. */
export type PublishTableRule<
  Col extends AnyObject = AnyObject,
  S extends DBSchema | void = void,
> = {
  /**
   * Read permissions for this table. Multiple rules grant the union of fields from matching
   * `forcedFilter` conditions. Other fields appear as `NULL`. Rows matching no rule are hidden.
   * An empty array denies reads. Arrays disable sync and use masked fields for filtering and
   * sorting. The lowest limit, highest throttle and all method restrictions apply.
   * Mutation `returningFields` and update `filterFields` default to the fields and filter fields
   * shared by all rules, respectively.
   */
  select?: SelectRule<Col, S> | SelectRule<Col, S>[] | PublishAllOrNothing;
  insert?: InsertRule<Col, S> | PublishAllOrNothing;
  update?: UpdateRule<Col, S> | PublishAllOrNothing;
  delete?: DeleteRule<Col, S> | PublishAllOrNothing;
};

export const TABLE_RULE_NO_LIMITS = {
  select: {
    fields: "*",
    disableMethods: undefined,
    subscribeThrottle: 0,
  },
  insert: {
    fields: "*",
  },
  update: {
    fields: "*",
    filterFields: "*",
  },
  delete: {
    filterFields: "*",
  },
} as const satisfies PublishTableRule;

export type ParsedPublishTable = {
  select?: SelectRule;

  insert?: InsertRule;
  update?: UpdateRule;
  delete?: DeleteRule;
};
export type DbTableInfo = {
  name: string;
  info: TableOrViewInfo;
  columns: TableSchemaColumn[];
};
/** Additional restrictions on the caller's published permissions for a set of client handlers. */
export type PermissionScope = {
  /** Permits published raw SQL and skips the scope's table restrictions. */
  allowSql?: boolean;
  /**
   * Allowed tables and commands. Use `true` to keep the published rule or narrow its fields
   * and filters. Applies when `allowSql` is disabled.
   */
  tables?: Record<
    string,
    Partial<{
      select:
        | true
        | {
            fields?: FieldFilter;
            forcedFilter?: AnyObject | undefined;
          };
      insert:
        | true
        | {
            fields?: FieldFilter;
          };
      update:
        | true
        | {
            fields?: FieldFilter;
            forcedFilter?: AnyObject | undefined;
          };
      delete:
        | true
        | {
            forcedFilter?: AnyObject | undefined;
          };
    }>
  >;
  /** Published functions the scoped handlers may call, keyed by function name. */
  methods?: Record<string, boolean>;
};
/** Caller, request metadata and server database access available when resolving publish rules. */
export type PublishParams<S = void, SUser extends SessionUser = SessionUser> = {
  sid: string | undefined;
  /** Unrestricted server table handlers used to resolve permissions. */
  dbo: DBHandlerServer<S>;
  db: DB;
  sql: SQLHandler;
  user?: SUser["user"];
  clientReq: AuthClientRequest;
  clientInfo: LoginClientInfo;
  tables: TableSchema[];
  /** Creates handlers that enforce the caller's published permissions. */
  getClientDBHandlers: (
    /** Additional access restrictions. Pass `undefined` for the caller's full published access. */
    scope: PermissionScope | undefined,
  ) => Promise<ClientHandlers<S>>;
};
export type RequestParams = { dbo?: DBHandlerServerInternal; socket?: any };
export type PublishAllOrNothing = boolean | "*" | null;
/** Permissions keyed by table or view name. `true` or `"*"` enables all available operations. */
export type PublishObject = Record<string, PublishTableRule | PublishAllOrNothing>;
export type ParsedPublishTables = {
  [table_name: string]: ParsedPublishTable;
};

type PublishAllOrNothingRoot = Exclude<PublishAllOrNothing, boolean>;
/** Applies the selected operations to all tables. Only `select` applies to views in this form. */
export type PublishAllTables = [
  "*",
  Partial<{ select: boolean; update: boolean; insert: boolean; delete: boolean }>,
];
/** Resolved access rules. `"*"` publishes all available operations and `null` grants none. */
export type PublishedResult<Schema = void> =
  PublishAllOrNothingRoot | PublishAllTables | PublishFullyTyped<Schema>;

/** Static publish rules for a set of user types, with a generated client schema. */
export type PublishProfile<Schema = void> = {
  /**
   * Type name for the generated client schema. Defaults to `Publish1Schema`, `Publish2Schema`, etc.
   */
  name?: string;
  /** User types matched against `user.type`. Each type may belong to only one profile. */
  userTypes: readonly string[] | string[];
  publish: PublishedResult<Schema>;
};

/**
 * Placeholder for a user property in publish rules. Prostgles substitutes its value per request
 * and rejects a missing property.
 */
export type PublishContextValue<C extends { user: AnyObject } = { user: AnyObject }> = {
  $prostglesContext: {
    [K in keyof C]: {
      objectName: K;
      objectPropertyName: keyof C[K];
    };
  }[keyof C];
};

/**
 * Controls client access to tables and views. Supply static rules, profiles selected by user
 * type, or a callback that resolves permissions for each request.
 */
export type Publish<Schema = void, SUser extends SessionUser = SessionUser> =
  | PublishedResult<Schema>
  | PublishProfile<Schema>[]
  | readonly PublishProfile<Schema>[]
  | ((params: PublishParams<Schema, SUser>) => Awaitable<PublishedResult<Schema>>);

export const isPublishProfiles = <const P extends Publish | undefined>(
  publish: P,
): publish is Extract<P, PublishProfile[] | readonly PublishProfile[]> => {
  return isArray(publish) && publish[0] !== "*";
};
