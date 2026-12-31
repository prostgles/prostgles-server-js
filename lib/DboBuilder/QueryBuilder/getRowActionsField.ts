import { getRowActions, isDefined, ROW_ACTIONS_COLUMN, type RowAction } from "prostgles-types";
import type { ParsedTableRule } from "../../PublishParser/PublishParser";
import type { Filter, LocalParams, PGIdentifier } from "../DboBuilderTypes";
import { QueryAccessError } from "../QueryAccessError";
import type { ViewHandler } from "../ViewHandler/ViewHandler";
import { prepareWhere } from "../ViewHandler/prepareWhere";
import type { FieldSpec } from "./Functions/Functions";
import { getCaseExpression } from "./parseCaseExpression";
import { replaceContextPlaceholders } from "../../PublishParser/getPublishedObjectFromResult";
import { hasSelectRules } from "../../PublishParser/mergeSelectRules";
import { getJobActionFilter } from "../../Jobs/getJobActionFilter";

export const getRowActionsField = async (
  table: ViewHandler,
  tableRule: ParsedTableRule | undefined,
  localParams: LocalParams | undefined,
  tableAlias: PGIdentifier,
  filterFields: string[],
): Promise<FieldSpec> => {
  const { clientReq, scope } = localParams ?? {};
  const { publishParser } = table.dboBuilder.prostgles;
  const { methods, publishParams } =
    (clientReq && (await publishParser?.getAllowedFunctions(clientReq, undefined))) ?? {};
  const actionTable = {
    name: table.name,
    columns:
      methods?.size ?
        await table.getColumns(undefined, undefined, undefined, tableRule, localParams)
      : [],
  };
  const canLookupRow = actionTable.columns.some((column) => column.is_pkey);
  const getLookupFilter = ({ methodName, lookup }: RowAction) => {
    if (
      (lookup.type === "RowLookup" && !canLookupRow) ||
      (lookup.type === "ValueLookup" && !filterFields.includes(lookup.column))
    ) {
      return;
    }
    const job = methods?.get(methodName)?.jobControl;
    let filter = replaceContextPlaceholders(lookup.filter ?? {}, publishParams, "runtime");
    /* A masked key is SQL NULL, even when JSON null is a valid key. */
    if (lookup.type === "RowLookup" && hasSelectRules(tableRule?.select)) {
      const visibleKey = Object.fromEntries(table.primaryKey.map((name) => [name, { $ne: null }]));
      filter = { $and: [filter, visibleKey] };
    }
    if (job && lookup.type === "ValueLookup") {
      const runFilter = getJobActionFilter(job, filterFields);
      if (!runFilter) {
        return;
      }
      filter = { $and: [filter, runFilter] };
    }
    return filter;
  };
  const prepareLookup = (filter: Filter) =>
    prepareWhere(table, {
      filter,
      select: undefined,
      tableRule,
      localParams,
      tableAlias,
      filterFields,
    }).catch((error: unknown) => {
      if (error instanceof QueryAccessError) {
        return;
      }
      throw error;
    });
  const expressions = (
    await Promise.all(
      Array.from(methods ?? [], async ([name, method]) => {
        if (scope && !scope.methods?.[name]) {
          return;
        }
        const rowActions = getRowActions({ [name]: method }, actionTable);
        /* All required lookups must match. Only optional lookups can be alternatives. */
        const required = rowActions.filter(({ lookup }) => !lookup.optional && !lookup.nullable);
        const filters = (required.length ? required : rowActions)
          .map(getLookupFilter)
          .filter(isDefined);
        if (filters.length < required.length) {
          return;
        }
        const branches = required.length > 1 ? [{ $and: filters }] : filters;
        const available = (await Promise.all(branches.map(prepareLookup)))
          .filter(isDefined)
          .map((preparedWhere) => ({ preparedWhere, result: name }));
        if (available.length) {
          return getCaseExpression(available);
        }
      }),
    )
  ).filter(isDefined);
  return {
    name: ROW_ACTIONS_COLUMN,
    type: "computed",
    getQuery: () =>
      expressions.length ?
        `array_remove(ARRAY[${expressions.map(({ query }) => query).join(", ")}]::text[], NULL)`
      : "ARRAY[]::text[]",
    dependencyFields: expressions.flatMap(({ dependencyFields }) => dependencyFields),
    dependencyExists: expressions.flatMap(({ dependencyExists }) => dependencyExists),
  };
};
