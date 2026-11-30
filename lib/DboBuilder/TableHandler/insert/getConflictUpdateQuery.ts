import { asName, isEqual, omitKeys } from "prostgles-types";
import type { ParsedTableRule } from "../../../PublishParser/PublishParser";
import type { LocalParams } from "../../DboBuilder";
import { prepareWhere } from "../../ViewHandler/prepareWhere";
import { prepareNewData } from "../DataValidator";
import type { TableHandler } from "../TableHandler";
import type { InsertedRowWithInfo } from "./insert";

/** Upsert rules must be enforceable without reading conflicting rows first. */
export const getConflictUpdateQuery = async ({
  table,
  tableRules,
  localParams,
  rows,
  conflictColumns,
  removeDisallowedFields,
}: {
  table: TableHandler;
  tableRules: ParsedTableRule | undefined;
  localParams: LocalParams | undefined;
  rows: InsertedRowWithInfo[];
  conflictColumns: string[];
  removeDisallowedFields: boolean;
}) => {
  const { fields, forcedData, forcedFilter, filterFields } = await table.parseUpdateRules(
    {},
    undefined,
    tableRules,
    localParams,
  );
  const allowedFilterFields = table.parseFieldFilter(filterFields);
  if (conflictColumns.some((column) => !allowedFilterFields.includes(column))) {
    throw new Error(
      `ON CONFLICT DO UPDATE conflict columns must be allowed by update.filterFields on ${table.name}`,
    );
  }
  let firstUpdate: ReturnType<typeof prepareNewData> | undefined;
  for (const { row, columnsAddedFromBeforeHooks } of rows) {
    const update = prepareNewData({
      row: omitKeys(row, conflictColumns),
      forcedData,
      allowedFields: fields,
      tableRules,
      removeDisallowedFields,
      tableHandler: table,
      columnsAddedFromBeforeHooks,
    });
    firstUpdate ??= update;
    if (!isEqual(update.allowedCols, firstUpdate.allowedCols)) {
      throw new Error("All rows in an onConflict DoUpdate batch must update the same columns");
    }
  }
  if (!firstUpdate) throw new Error("Empty insert. Provide data");
  const target = `ON CONFLICT (${conflictColumns.map(asName).join(", ")})`;
  if (!firstUpdate.allowedCols.length) return `${target} DO NOTHING`;
  const forcedColumns = new Set(Object.keys(forcedData ?? {}).map(asName));
  const { getAssignments } = table.dataValidator.parse({
    command: "update",
    rows: [firstUpdate.data],
    allowedCols: firstUpdate.allowedCols,
  });
  const [assignments] = getAssignments(({ escapedCol, escapedVal }) =>
    forcedColumns.has(escapedCol) ? escapedVal : `EXCLUDED.${escapedCol}`,
  );
  if (!assignments) throw new Error("Conflict update assignments are missing");
  const { where } = await prepareWhere(table, {
    select: undefined,
    filter: {},
    forcedFilter,
    filterFields,
    tableRule: tableRules,
    localParams,
    tableAlias: {
      raw: table.tableOrViewInfo.qualifiedNameParts.name,
      escaped: asName(table.tableOrViewInfo.qualifiedNameParts.name),
    },
  });
  return `${target} DO UPDATE SET ${assignments} ${where}`;
};
