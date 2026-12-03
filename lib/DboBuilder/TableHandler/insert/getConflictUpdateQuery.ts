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
  useInsertDefaults,
  removeDisallowedFields,
}: {
  table: TableHandler;
  tableRules: ParsedTableRule | undefined;
  localParams: LocalParams | undefined;
  rows: InsertedRowWithInfo[];
  conflictColumns: string[];
  useInsertDefaults: boolean;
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
  /* Only globally writable columns can default, and beforeEach hooks see each row before SQL applies defaults. */
  const columnsAllowingDefaults = new Set(useInsertDefaults ? fields : []);
  for (const { commands, changedFields } of table.hooks?.beforeEach ?? []) {
    if (commands.insert || commands.update) {
      changedFields?.forEach((column) => columnsAllowingDefaults.delete(column));
    }
  }
  const assignmentValues = new Map<string, unknown>();
  let requiredColumns: string[] | undefined;
  for (const { row, columnsAddedFromBeforeHooks } of rows) {
    const { data, allowedCols } = prepareNewData({
      row: omitKeys(row, conflictColumns),
      forcedData,
      allowedFields: fields,
      tableRules,
      removeDisallowedFields,
      tableHandler: table,
      columnsAddedFromBeforeHooks,
    });
    const requiredForRow = allowedCols.filter((column) => !columnsAllowingDefaults.has(column));
    requiredColumns ??= requiredForRow;
    if (!isEqual(requiredForRow, requiredColumns)) {
      throw new Error(
        useInsertDefaults ?
          "useInsertDefault requires all rows to supply the same columns watched or granted by beforeEach hooks"
        : "All rows in an onConflict DoUpdate batch must update the same columns. " +
            'Set missingColumns: "useInsertDefault" in the onConflict object to use insert defaults for omitted columns supplied by other rows.',
      );
    }
    for (const column of allowedCols) assignmentValues.set(column, data[column]);
  }
  if (!requiredColumns) throw new Error("Empty insert. Provide data");
  const target = `ON CONFLICT (${conflictColumns.map(asName).join(", ")})`;
  if (!assignmentValues.size) return `${target} DO NOTHING`;
  const forcedColumns = new Set(Object.keys(forcedData ?? {}).map(asName));
  const { getAssignments } = table.dataValidator.parse({
    command: "update",
    rows: [Object.fromEntries(assignmentValues)],
    allowedCols: [...assignmentValues.keys()],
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
