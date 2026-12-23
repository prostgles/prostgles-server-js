import type pgPromise from "pg-promise";
import type { AnyObject, DBSchema, InsertDataWithNested } from "prostgles-types";

import type { DbTxTableHandlers } from "../DboBuilder/DboBuilderTypes";
import type { DBHandlerServer } from "../DBSchemaBuilder/DBSchemaBuilder";
import type {
  AfterAllTsTrigger,
  AfterCommitTsTrigger,
  AfterEachTsTrigger,
  BeforeEachTsTrigger,
  TransactionCallbacks,
} from "../PublishParser/PublishParser";

/** Server-side mutation hooks keyed by table name. */
export type TableHooks<S = void, Context = undefined> =
  S extends DBSchema ?
    Partial<{
      [tableName in keyof S]: TableHooksDefinition<
        Required<S[tableName]["columns"]>,
        DBHandlerServer<S>,
        Context,
        InsertDataWithNested<S[tableName]["columns"], S, tableName>,
        S
      >;
    }>
  : Record<string, TableHooksDefinition<AnyObject, DbTxTableHandlers, Context>>;

/**
 * Callbacks for one table's writes. Choose a stage based on whether you need to change the
 * input, validate affected rows or act after commit.
 */
export type TableHooksDefinition<
  RowDataType = AnyObject,
  DBX = DbTxTableHandlers,
  Context = undefined,
  InputDataType = RowDataType,
  ClientSchema = void,
> = {
  /**
   * Validates or replaces input before SQL runs. Hooks run in order for each inserted row or
   * once per update request, even when no row matches. Pass `hookContext` to the next hook.
   * Input includes nested inserts and values awaiting PostgreSQL casts. Update filters include
   * `forcedFilter`.
   *
   * Upserts use `insertOnConflictDoUpdate` without a filter. Applicable hooks must handle
   * both insert and update and run once before the outcome is known.
   * Hooks also run when generating SQL, including `updateBatch`. File writes reject SQL-only
   * requests and file updates lock matching rows before hooks run.
   *
   * Register `onCommit` or `onRollback` before external work so cleanup runs even if the hook
   * throws. Both callbacks receive non-transactional `db` and `dbo` after the outer transaction.
   */
  beforeEach?: BeforeEachTsTrigger<InputDataType, DBX, Context>[];

  /**
   * Checks each affected row after SQL in the same transaction. Throw to roll back.
   * `row` is the inserted or updated row, or the row before deletion. `data` is the entire
   * operation's input, including all rows in a bulk insert.
   *
   * After hooks require trigger privileges on an ordinary or partitioned table. Tracking
   * actual updates with `changedFields` requires an ordinary table. Use `onCommit` for work
   * that needs non-transactional `db` and `dbo` after commit.
   */
  afterEach?: AfterEachTsTrigger<RowDataType, DBX, Context, InputDataType>[];

  /**
   * Checks affected `rows` after all `afterEach` hooks in the same transaction. Throw to roll back.
   * Mixed upserts run once per actual command. `data` contains the entire operation's input.
   * Nested writes run hooks again unless the hook sets `preventRecursion: true`.
   * Use `onCommit` for work that needs non-transactional `db` and `dbo` after commit.
   */
  afterAll?: AfterAllTsTrigger<RowDataType, DBX, Context>[];

  /**
   * Runs after the outer transaction commits with at least one affected row. Receives the
   * committed rows and non-transactional handlers. The mutation waits for this hook to finish.
   * Errors are logged and cannot change the result.
   */
  afterCommit?: AfterCommitTsTrigger<RowDataType, DBX, Context, ClientSchema>[];

  /**
   * Replaces the generated DELETE. Must perform the mutation and shape its return value using
   * the prepared filter and returning arguments. Delete `afterEach`/`afterAll`/`afterCommit`
   * hooks do not run.
   * Use `onCommit`/`onRollback` for external side effects after the outer transaction finishes.
   */
  onInsteadOfDelete?: (
    args: {
      context: Context;
      dbx: DBX;
      tx: pgPromise.ITask<{}>;
      /** Prepared SQL `RETURNING` clause for the replacement operation. */
      returningQuery: string;
      /** Whether the caller expects a single row or `undefined`. */
      isOneOrNone: boolean;
      queryType: "any" | "none";
      /** Prepared SQL `WHERE` clause and the equivalent filter object. */
      filterOpts: {
        where: string;
        filter: AnyObject;
      };
    } & TransactionCallbacks<DBX>,
  ) => Promise<AnyObject[] | undefined>;
};
