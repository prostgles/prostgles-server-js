import { getRowActions, isDefined, ROW_ACTIONS_COLUMN, type RowAction } from "prostgles-types";
import type { ParsedTableRule } from "../../PublishParser/PublishParser";
import type { LocalParams, PGIdentifier } from "../DboBuilderTypes";
import { QueryAccessError } from "../QueryAccessError";
import type { ViewHandler } from "../ViewHandler/ViewHandler";
import { prepareWhere } from "../ViewHandler/prepareWhere";
import type { FieldSpec } from "./Functions/Functions";
import { getCaseExpression } from "./parseCaseExpression";
import { replaceContextPlaceholders } from "../../PublishParser/getPublishedObjectFromResult";
import { getJobActionFilter } from "../../Jobs/getJobActionFilter";

export const getRowActionsField = async (
  table: ViewHandler,
  tableRule: ParsedTableRule | undefined,
  localParams: LocalParams | undefined,
  tableAlias: PGIdentifier,
  allowedFields: { select: string[]; filter: string[] },
): Promise<FieldSpec> => {
  const { clientReq, scope } = localParams ?? {};
  const { publishParser } = table.dboBuilder.prostgles;
  const { methods, publishParams } =
    (clientReq && (await publishParser?.getAllowedFunctions(clientReq, undefined))) ?? {};
  const actionTable = {
    name: table.name,
    columns: allowedFields.select.map((name) => ({ name, select: true })),
  };
  const prepareLookup = async ({ methodName, lookup }: RowAction) => {
    /* ValueLookup validation also filters by the supplied value. */
    if (lookup.type === "ValueLookup" && !allowedFields.filter.includes(lookup.column)) {
      return { lookup, preparedWhere: undefined };
    }
    const job = methods?.get(methodName)?.jobControl;
    let filter = replaceContextPlaceholders(lookup.filter ?? {}, publishParams, "runtime");
    if (job && lookup.type === "ValueLookup") {
      const runFilter = getJobActionFilter(job, allowedFields.filter);
      if (!runFilter) {
        return { lookup, preparedWhere: undefined };
      }
      filter = { $and: [filter, runFilter] };
    }
    const preparedWhere = await prepareWhere(table, {
      filter,
      select: undefined,
      tableRule,
      localParams,
      tableAlias,
      filterFields: allowedFields.filter,
    }).catch((error: unknown) => {
      if (error instanceof QueryAccessError) {
        return;
      }
      throw error;
    });
    return { lookup, preparedWhere };
  };
  const expressions = (
    await Promise.all(
      Array.from(methods ?? [], async ([name, method]) => {
        if (scope && !scope.methods?.[name]) {
          return;
        }
        const rowActions = getRowActions({ [name]: method }, actionTable);
        const branches = await Promise.all(rowActions.map(prepareLookup));
        /* An inaccessible required input makes the entire function unusable. */
        if (
          branches.some(
            ({ preparedWhere, lookup }) => !preparedWhere && !lookup.optional && !lookup.nullable,
          )
        ) {
          return;
        }
        const available = branches.flatMap(({ preparedWhere }) =>
          preparedWhere ? [{ preparedWhere, result: name }] : [],
        );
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
