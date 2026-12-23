import { as } from "pg-promise";
import type { AnyObject, CaseSelect } from "prostgles-types";
import type { WhereOptions } from "../ViewHandler/prepareWhere";

export const parseCaseExpression = async (
  expression: CaseSelect,
  parseFilter: (filter: AnyObject) => Promise<WhereOptions>,
) => {
  const branches = await Promise.all(
    expression.$case.map(async ([filter, result]) => {
      const preparedWhere = await parseFilter(filter);
      if (!preparedWhere.condition) {
        throw "CASE conditions cannot be empty";
      }
      return { preparedWhere, result };
    }),
  );
  return getCaseExpression(branches, expression);
};

export const getCaseExpression = (
  branches: { preparedWhere: WhereOptions; result: unknown }[],
  expression: Pick<CaseSelect, "$else"> = {},
) => {
  const clauses = branches.map(
    ({ preparedWhere, result }) =>
      `WHEN ${preparedWhere.condition || "TRUE"} THEN ${as.format("$1", [result])}`,
  );
  return {
    query: `CASE ${clauses.join(" ")}${
      Object.hasOwn(expression, "$else") ? ` ELSE ${as.format("$1", [expression.$else])}` : ""
    } END`,
    dependencyFields: branches.flatMap(({ preparedWhere }) => preparedWhere.columnsUsed),
    dependencyExists: branches.flatMap(({ preparedWhere }) => preparedWhere.exists),
  };
};
