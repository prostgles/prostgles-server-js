import type {
  ManagedTableColumnDefinition,
  ManagedTableSchema,
  TableInsertRowFromTableConfig as SharedTableInsertRowFromTableConfig,
  TableRowFromColumnDefinitions as SharedTableRowFromColumnDefinitions,
  TableRowFromTableConfig as SharedTableRowFromTableConfig,
} from "prostgles-types";

/**
 * Infers a row from managed column definitions. Database-generated fields are optional and
 * binary values use Node.js `Buffer`.
 */
export type TableRowFromColumnDefinitions<T extends Record<string, ManagedTableColumnDefinition>> =
  SharedTableRowFromColumnDefinitions<T, Buffer>;

/**
 * Infers a selected row, including variants from `check`. Use `ValueTypes` to override
 * individual column types.
 */
export type TableRowFromTableConfig<
  T extends ManagedTableSchema,
  ValueTypes extends Partial<Record<keyof T["columns"], unknown>> = {},
> = SharedTableRowFromTableConfig<T, ValueTypes, Buffer>;

/**
 * Infers an insert row with the same variants as a selected row. Nullable columns and columns
 * with database defaults may be omitted.
 */
export type TableInsertRowFromTableConfig<
  T extends ManagedTableSchema,
  ValueTypes extends Partial<Record<keyof T["columns"], unknown>> = {},
> = SharedTableInsertRowFromTableConfig<T, ValueTypes, Buffer>;
