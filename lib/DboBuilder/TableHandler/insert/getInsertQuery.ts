import { isObject, type AnyObject, type FieldFilter, type InsertParams } from "prostgles-types";
import { prepareNewData } from "../DataValidator";
import type { TableHandler } from "../TableHandler";
import type { ParsedTableRule } from "../../../PublishParser/PublishParser";
import type { LocalParams } from "../../DboBuilder";
import type { InsertedRowWithInfo } from "./insert";
import { getConflictUpdateQuery } from "./getConflictUpdateQuery";

export const getInsertQuery = async ({
  rows,
  tableHandler,
  forcedData,
  fields,
  tableRules,
  insertParams,
  localParams,
}: {
  tableHandler: TableHandler;
  rows: (InsertedRowWithInfo | undefined)[];
  forcedData: AnyObject | undefined;
  fields: FieldFilter | undefined;
  tableRules: ParsedTableRule | undefined;
  localParams: LocalParams | undefined;
  insertParams: InsertParams | undefined;
}) => {
  const { removeDisallowedFields = false } = insertParams ?? {};
  const preparedData = rows.map((rowWithInfo) => {
    const { row: _row, columnsAddedFromBeforeHooks = [] } = rowWithInfo ?? {};
    const row = { ..._row };

    if (!isObject(row)) {
      throw (
        "\nInvalid insert data provided. Expected an object but received: " + JSON.stringify(row)
      );
    }

    const { data, allowedCols } = prepareNewData({
      row,
      forcedData,
      allowedFields: fields,
      tableRules,
      removeDisallowedFields,
      tableHandler,
      columnsAddedFromBeforeHooks,
    });
    return { row: data, allowedCols, columnsAddedFromBeforeHooks };
  });

  const { getQuery, validatedRows } = tableHandler.dataValidator.parse({
    command: "insert",
    rows: preparedData.map(({ row }) => row),
    allowedCols: [...new Set(preparedData.flatMap(({ allowedCols }) => allowedCols))],
  });
  const { onConflict } = insertParams ?? {};
  if (!onConflict) return getQuery();
  const conflictUpdate =
    typeof onConflict === "object" && onConflict.action === "DoUpdate" ? onConflict : undefined;
  if (!conflictUpdate && onConflict !== "DoUpdate") return getQuery() + " ON CONFLICT DO NOTHING";

  const conflictColumns =
    conflictUpdate?.conflictColumns ?? getConflictColumns(tableHandler, validatedRows[0]);
  if (!conflictColumns.length) {
    throw "Cannot on conflict DoUpdate. No conflict columns could be determined. Please specify conflictColumns in onConflict param.";
  }
  const conflictQuery = await getConflictUpdateQuery({
    table: tableHandler,
    tableRules,
    localParams,
    rows: preparedData,
    conflictColumns,
    useInsertDefaults: conflictUpdate?.missingColumns === "useInsertDefault",
    removeDisallowedFields,
  });
  return getQuery() + " " + conflictQuery;
};

const getConflictColumns = (table: TableHandler, firstRow: AnyObject | undefined) => {
  const keys = Object.keys(firstRow ?? {});
  return (
    table.tableOrViewInfo.uniqueColumnGroups?.find((group) => {
      if (!keys.length) throw "Cannot determine conflict columns for onConflict DoUpdate";
      return group.every((column) => keys.includes(column));
    }) ?? table.columns.filter((column) => column.is_pkey).map((column) => column.name)
  );
};
