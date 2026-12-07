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

export type ColExtraInfo = {
  min?: string | number;
  max?: string | number;
  hint?: string;
};

export type LangToTranslation = Record<string, string>;

export type BaseTableDefinition = {
  /**
   * Relationships generated from the completed schema on each rebuild.
   * */
  getJoins?: (tables: TableSchema[]) => Join[];
  /**
   * Set false to reject multi-hop paths containing this table, including either endpoint. Direct joins remain allowed.
   * */
  allowMultiHopJoins?: boolean;
  info?: {
    label?: string | LangToTranslation;
  };
  dropIfExistsCascade?: boolean;
  dropIfExists?: boolean;
  syncConfig?: SyncConfig;
  /**
   * Limits client publishing without granting access. false disables an operation.
   * Reject explicit publish conflicts and restrict wildcard/inferred permissions.
   * Excluded fields also apply to update.dynamicFields; forcedData and table hooks remain trusted.
   * Does not affect trusted server writes.
   */
  publishRestrictions?: {
    select?: false;
    insert?: false | { excludeFields: string[] };
    update?: false | { excludeFields: string[] };
    delete?: false;
  };

  triggers?: {
    [triggerName: string]: {
      /** Defaults to the current schema when omitted. */
      functionSchema?: string;
      /**
       * Use "before" when you need to change the data before the action
       */
      type: "before" | "after" | "instead of";
      actions: ("insert" | "update" | "delete" | "truncate")[];
      forEach: "statement" | "row";
      /**
       * @example
       * DECLARE
          x_rec record;
        BEGIN
            raise notice '=operation: % =', TG_OP;
            IF (TG_OP = 'UPDATE' OR TG_OP = 'DELETE') THEN
                FOR x_rec IN SELECT * FROM old_table LOOP
                    raise notice 'OLD: %', x_rec;
                END loop;
            END IF;
            IF (TG_OP = 'INSERT' OR TG_OP = 'UPDATE') THEN
                FOR x_rec IN SELECT * FROM new_table LOOP
                    raise notice 'NEW: %', x_rec;
                END loop;
            END IF;

            RETURN NULL;
        END;
       */
      query: string;
    };
  };
};

type LookupTableDefinition<LANG_IDS> = BaseTableDefinition & {
  isLookupTable: {
    values: {
      [id_value: string]:
        | {}
        | {
            [lang_id in keyof LANG_IDS]: string;
          };
    };
  };
};

export type BaseColumn<LANG_IDS> = {
  /**
   * Will add these values to .getColumns() result
   */
  info?: ColExtraInfo;

  label?: string | Partial<{ [lang_id in keyof LANG_IDS]: string }>;
};

type SQLDefColumn = {
  /**
   * Raw sql statement used in creating/adding column
   */
  sqlDefinition?: string;
};

export type BaseColumnTypes = {
  defaultValue?: string | number | boolean | Record<string, any>;
  nullable?: boolean;
};

type TextColumn = BaseColumnTypes & {
  isText: true;
  /**
   * Value will be trimmed before update/insert
   */
  trimmed?: boolean;

  /**
   * Value will be lower cased before update/insert
   */
  lowerCased?: boolean;
};

export type JSONBColumnDef = BaseColumnTypes &
  (
    | {
        jsonbSchema: JSONB.JSONBSchema;
        jsonbSchemaType?: undefined;
      }
    | {
        jsonbSchema?: undefined;
        jsonbSchemaType: JSONB.ObjectType["type"];
      }
  );

/**
 * Allows referencing media to this table.
 * Requires this table to have a primary key AND a valid fileTable config
 */
type MediaColumn = {
  name: string;
  label?: string;
  files: "one" | "many";
} & (
  | {
      /**
       * https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/accept
       */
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
  /**
   * Will create a lookup table that this column will reference
   */
  references?: {
    tableName: string;
    /**
     * Defaults to id
     */
    columnName?: string;
    onDelete?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION" | "SET DEFAULT";
    onUpdate?: "CASCADE" | "SET NULL" | "RESTRICT" | "NO ACTION" | "SET DEFAULT";
  };
};

type Enum<T extends string | number = any> = {
  enum: T[] | readonly T[];
  nullable?: boolean;
  defaultValue?: T;
};

export type ColumnConfig<LANG_IDS = { en: 1 }> =
  | string
  | StrictUnion<
      | MediaColumn
      | (BaseColumn<LANG_IDS> &
          (SQLDefColumn | ReferencedColumn | TextColumn | JSONBColumnDef | Enum))
    >;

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
 * Each column definition cannot reference to tables that appear later in the table definition.
 * These references should be specified in constraints property
 */
export type TableDefinition<LANG_IDS = { en: 1 }> = BaseTableDefinition & {
  onMount?: (params: {
    dbo: DBHandlerServerInternal;
    _db: DB;
  }) => MaybePromise<void | { onUnmount: () => void }>;
  columns?: {
    [column_name: string]: ColumnConfig<LANG_IDS>;
  };
  /**
   * Allowed row variants, enforced by a CHECK constraint and emitted as a generated union.
   * Nullable configured columns omitted from a variant must be NULL; other columns are unchanged.
   * Supports literals, { enum: [...] }, { $ne: null }, and {} to leave a column unconstrained.
   * Nested filters are not supported.
   * Non-null literals support text/varchar, boolean, and PostgreSQL types read as numbers.
   */
  check?: TableCheck;
  constraints?:
    | string[]
    | {
        [constraint_name: string]:
          | string
          | {
              type: ConstraintType;
              dropIfExists?: boolean;
              /**
               * E.g.:
               * columnName
               * col1, col2
               * col1 > col3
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
   * Similar to unique constraints but expressions are allowed inside definition
   */
  replaceUniqueIndexes?: boolean;
  indexes?: {
    [index_name: string]: {
      /**
       * If true then will drop any existing index with this name
       * Overrides replaceUniqueIndexes
       */
      replace?: boolean;

      /**
       * Causes the system to check for duplicate values in the table when the index is created (if data already exist) and each time data is added.
       * Attempts to insert or update data which would result in duplicate entries will generate an error.
       */
      unique?: boolean;

      /**
       * When this option is used, PostgreSQL will build the index without taking any locks that prevent
       * concurrent inserts, updates, or deletes on the table; whereas a standard index build locks out writes (but not reads) on the table until it's done.
       * There are several caveats to be aware of when using this option — see Building Indexes Concurrently.
       */
      concurrently?: boolean;

      /**
       * Table name
       */
      // on?: string;

      /**
       * Column list
       * @example: col1, col2
       */
      columns: string;

      /**
       * Where clause without the "where"
       * Used to create a partial index. A partial index is an index that contains entries for only a portion of a table
       * Another possible application is to use WHERE with UNIQUE to enforce uniqueness over a subset of a table
       */
      where?: string;

      /**
       * The name of the index method to be used.
       * Choices are btree, hash, gist, and gin. The default method is btree.
       */
      using?: "btree" | "hash" | "gist" | "gin";
    };
  };
};

export type ViewDefinition = Pick<
  TableDefinition,
  "info" | "getJoins" | "allowMultiHopJoins" | "publishRestrictions" | "triggers" | "onMount"
> & {
  /**
   * SELECT or WITH query defining a PostgreSQL view. Use its dbo identifier as the key,
   * e.g. active_projects or reports."Active Projects".
   * Views are applied after tables, in declaration order. PostgreSQL's CREATE OR REPLACE
   * rules apply to updates. Use a migration to rename, remove or retype output columns.
   * An explicit WITH CHECK OPTION updates the check. Omitted view options are preserved.
   */
  view: string;
  isLookupTable?: never;
};

export type TableConfig<LANG_IDS = { en: 1 }> = {
  [table_name: string]:
    | StrictUnion<TableDefinition<LANG_IDS> | ViewDefinition>
    | (LookupTableDefinition<LANG_IDS> & { view?: never });
};
