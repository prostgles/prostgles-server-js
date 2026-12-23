import type {
  ALLOWED_CONTENT_TYPE,
  ALLOWED_EXTENSION,
  JSONB,
  MaybePromise,
  StrictUnion,
  TableCheck,
} from "prostgles-types";
export type { TableCheck, TableCheckBranch, TableCheckValue } from "prostgles-types";
import type { DB, DBHandlerServerInternal } from "../Prostgles";
import type { Join } from "../ProstglesTypes";
import type { TableSchema } from "../DboBuilder/DboBuilderTypes";
import type { SyncConfig } from "../PublishParser/PublishParser";

/** Display hints returned by `getColumns`. Use database constraints to enforce value limits. */
export type ColExtraInfo = {
  min?: string | number;
  max?: string | number;
  hint?: string;
};

/** Translated display text keyed by language ID. Label lookup falls back to `en`. */
export type LangToTranslation = Record<string, string>;

/** Shared options for managed tables, including joins, permissions and database triggers. */
export type BaseTableDefinition = {
  /** Builds relationships from the completed table and view metadata on each schema rebuild. */
  getJoins?: (tables: TableSchema[]) => Join[];
  /**
   * Controls whether a join path with multiple hops may include this table, even as an endpoint.
   * Set to `false` to allow only direct joins.
   */
  allowMultiHopJoins?: boolean;
  /** Display metadata returned by `getInfo`. */
  info?: {
    label?: string | LangToTranslation;
  };
  /** Drops the table and its dependent objects before recreating it. Existing data is lost. */
  dropIfExistsCascade?: boolean;
  /** Drops and recreates the table during setup. Existing data is lost. */
  dropIfExists?: boolean;
  /** Identifies rows and tracks changes for clients using `sync`. */
  syncConfig?: SyncConfig;
  /**
   * Caps client permissions for this table. Set an operation to `false` to disable it.
   * Conflicting explicit grants fail. Wildcard and inferred grants are narrowed automatically.
   * Excluded fields also apply to `update.dynamicFields`. Server writes, `forcedData` and table
   * hooks remain trusted.
   */
  publishRestrictions?: {
    select?: false;
    insert?: false | { excludeFields: string[] };
    update?: false | { excludeFields: string[] };
    delete?: false;
  };

  /** PostgreSQL triggers keyed by function name. Prostgles creates one trigger per action. */
  triggers?: {
    [triggerName: string]: {
      /** Schema for the trigger function. Defaults to the current schema. */
      functionSchema?: string;
      /** When the trigger fires. Use `"before"` to change a row before PostgreSQL writes it. */
      type: "before" | "after" | "instead of";
      actions: ("insert" | "update" | "delete" | "truncate")[];
      /** Runs the trigger once per SQL statement or once per affected row. */
      forEach: "statement" | "row";
      /**
       * PL/pgSQL body of the trigger function. For `after` statement triggers on tables,
       * `old_table` contains deleted or updated rows and `new_table` contains inserted or
       * updated rows. Neither is available for `truncate`.
       *
       * @example
       * ```sql
       * BEGIN
       *   IF TG_OP = 'UPDATE' THEN
       *     RAISE NOTICE 'Updated % rows', (SELECT count(*) FROM new_table);
       *   END IF;
       *   RETURN NULL;
       * END;
       * ```
       */
      query: string;
    };
  };
};

type LookupTableDefinition<LANG_IDS> = BaseTableDefinition & {
  /** Creates a lookup table with a text primary key named `id`. */
  isLookupTable: {
    /** Rows keyed by ID. Extra properties become text columns, such as localized labels. */
    values: {
      [id_value: string]:
        | {}
        | {
            [lang_id in keyof LANG_IDS]: string;
          };
    };
  };
};

/** Display metadata shared by column definitions. */
export type BaseColumn<LANG_IDS> = {
  /** Extra metadata returned by `getColumns`. */
  info?: ColExtraInfo;

  /** Display name or translations keyed by language ID. */
  label?: string | Partial<{ [lang_id in keyof LANG_IDS]: string }>;
};

type SQLDefColumn = {
  /** SQL following the column name, including the type and any inline constraints. */
  sqlDefinition?: string;
};

/** Default value and nullability options for managed columns. */
export type BaseColumnTypes = {
  /** Value used when an insert omits this column. JSONB defaults must satisfy the schema. */
  defaultValue?: string | number | boolean | Record<string, any>;
  /** Allows SQL `NULL`. Managed columns are required by default. */
  nullable?: boolean;
};

type TextColumn = BaseColumnTypes & {
  isText: true;
  /** Trims surrounding whitespace before inserts and updates and adds a database check. */
  trimmed?: boolean;

  /** Converts text to lowercase before inserts and updates and adds a database check. */
  lowerCased?: boolean;
};

/**
 * Defines a JSONB column and its validation schema. Use `jsonbSchemaType` as shorthand
 * for an object schema or `jsonbSchema` for a complete schema.
 */
export type JSONBColumnDef = BaseColumnTypes &
  (
    | {
        /** Schema used to validate stored JSON values and infer their TypeScript type. */
        jsonbSchema: JSONB.JSONBSchema;
        jsonbSchemaType?: undefined;
      }
    | {
        jsonbSchema?: undefined;
        /** Field definitions for a JSON object. Equivalent to `jsonbSchema: { type: fields }`. */
        jsonbSchemaType: JSONB.ObjectType["type"];
      }
  );

/** Describes file references for a row. Configure file uploads through `fileTable`. */
type MediaColumn = {
  name: string;
  label?: string;
  files: "one" | "many";
} & (
  | {
      /** Accepted MIME types or groups, such as `image/*`. */
      allowedContentType?: Record<
        Partial<"audio/*" | "video/*" | "image/*" | "text/*" | ALLOWED_CONTENT_TYPE>,
        1
      >;
    }
  | {
      allowedExtensions?: Record<Partial<ALLOWED_EXTENSION>, 1>;
    }
);

type ReferencedColumn = BaseColumnTypes & {
  /** Creates a text foreign key to a column in an existing table. */
  references?: {
    tableName: string;
    /** Referenced column. Defaults to `id`. */
    columnName?: string;
    onDelete?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION" | "SET DEFAULT";
    onUpdate?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION" | "SET DEFAULT";
  };
};

type Enum<T extends string | number = any> = {
  /** Allowed values for this column. All-numeric lists use `NUMERIC`, otherwise `TEXT`. */
  enum: T[] | readonly T[];
  nullable?: boolean;
  defaultValue?: T;
};

/** Definition for one column. A string supplies raw SQL after the column name. */
export type ColumnConfig<LANG_IDS = { en: 1 }> =
  | string
  | StrictUnion<
      | MediaColumn
      | (BaseColumn<LANG_IDS> &
          (SQLDefColumn | ReferencedColumn | TextColumn | JSONBColumnDef | Enum))
    >;

/** Column definitions indexed by kind, for example `ColumnConfigs["jsonb"]`. */
export type ColumnConfigs<LANG_IDS = { en: 1 }> = {
  sql: string | (BaseColumn<LANG_IDS> & SQLDefColumn);
  media: BaseColumn<LANG_IDS> & MediaColumn;
  referenced: BaseColumn<LANG_IDS> & ReferencedColumn;
  text: BaseColumn<LANG_IDS> & TextColumn;
  jsonb: BaseColumn<LANG_IDS> & JSONBColumnDef;
  enum: BaseColumn<LANG_IDS> & Enum;
};

type ConstraintType = "PRIMARY KEY" | "UNIQUE" | "CHECK" | "FOREIGN KEY";

/**
 * Defines a PostgreSQL table and its constraints, indexes and lifecycle callbacks.
 * Use `constraints` for foreign keys that reference tables declared later.
 */
export type TableDefinition<LANG_IDS = { en: 1 }> = BaseTableDefinition & {
  /**
   * Runs after the schema is applied and before `createContext`. Return `onUnmount` to
   * release resources before reinitialization or shutdown.
   */
  onMount?: (params: {
    dbo: DBHandlerServerInternal;
    _db: DB;
  }) => MaybePromise<void | { onUnmount: () => void }>;
  /** Managed columns keyed by name. Use a migration to drop or rename a column. */
  columns?: {
    [column_name: string]: ColumnConfig<LANG_IDS>;
  };
  /**
   * Allowed row shapes enforced by a `CHECK` constraint and emitted as a TypeScript union.
   * Omitted nullable columns must be `NULL`. Other omitted columns remain unchanged.
   * Use a literal, `{ enum: [...] }`, `{ $ne: null }` or `{}` for an unrestricted column.
   * Non-null literals support text, varchar, boolean and types read as numbers.
   * Nested filters are unsupported.
   */
  check?: TableCheck;
  /** Table constraints as SQL fragments or a map of constraint names to definitions. */
  constraints?:
    | string[]
    | {
        [constraint_name: string]:
          | string
          | {
              type: ConstraintType;
              /** Requests replacement of a named constraint. Currently ignored during setup. */
              dropIfExists?: boolean;
              /**
               * SQL inside the constraint's parentheses, such as `customer_id, name` for `UNIQUE`.
               */
              content: string;
            };
        // & ({
        // }
        // | {
        //   type: "FOREIGN KEY",
        //   columns: string[];
        //   ftable: string;
        //   fcols: string[];
        // }
        // )
      };

  /**
   * Rebuilds configured indexes during setup unless an index sets `replace` explicitly.
   * This also applies to non-unique indexes.
   */
  replaceUniqueIndexes?: boolean;
  /** PostgreSQL indexes keyed by index name. Changed definitions are rebuilt automatically. */
  indexes?: {
    [index_name: string]: {
      /** Forces recreation of this index even if unchanged. Overrides `replaceUniqueIndexes`. */
      replace?: boolean;

      /**
       * Enforces uniqueness for rows covered by this index. Existing duplicates prevent creation.
       */
      unique?: boolean;

      /**
       * Builds the index while allowing writes. Create it separately before running migrations
       * that would need to build it inside a transaction.
       */
      concurrently?: boolean;

      /**
       * Table name
       */
      // on?: string;

      /** Comma-separated SQL columns or expressions to index, such as `id, lower(name)`. */
      columns: string;

      /** Predicate for a partial index, without `WHERE`. Only matching rows are indexed. */
      where?: string;

      /** Index access method. Defaults to `btree`. */
      using?: "btree" | "hash" | "gist" | "gin";
    };
  };
};

/** Defines a PostgreSQL view. Prostgles creates views after tables, in declaration order. */
export type ViewDefinition = Pick<
  TableDefinition,
  "info" | "getJoins" | "allowMultiHopJoins" | "publishRestrictions" | "triggers" | "onMount"
> & {
  /**
   * `SELECT` or `WITH` query for the view. Use the view's `dbo` identifier as the config key.
   * PostgreSQL's `CREATE OR REPLACE` rules apply. Use a migration to rename, remove or retype
   * output columns. Omitted options are preserved, including `WITH CHECK OPTION`.
   */
  view: string;
  isLookupTable?: never;
};

/** Tables, lookup tables and views managed during initialization, keyed by their `dbo` names. */
export type TableConfig<LANG_IDS = { en: 1 }> = {
  [table_name: string]:
    | StrictUnion<TableDefinition<LANG_IDS> | ViewDefinition>
    | (LookupTableDefinition<LANG_IDS> & { view?: never });
};
