import type { CompareInFilterKeys } from "prostgles-types";
import { parseFilterRightValue } from "./parseFilterRightValue";

export const getInFilterCondition = (
  leftQuery: string,
  columnType: string | undefined,
  operand: (typeof CompareInFilterKeys)[number],
  values: unknown,
) => {
  if (values !== null && !Array.isArray(values)) {
    throw new Error("In filter expects an array");
  }
  const isIn = operand === "$in";
  if (!values?.length) {
    return isIn ? " FALSE " : " TRUE ";
  }

  const literals = values
    .filter((value) => value !== null)
    .map((value) => parseFilterRightValue(value, { columnType }));
  const conditions: string[] = [];
  if (literals.length) {
    const left = columnType === "json" ? `(${leftQuery})::jsonb` : leftQuery;
    conditions.push(`${left} IN (${literals.join(", ")})`);
  }
  if (values.includes(null)) {
    conditions.push(`${leftQuery} IS NULL`);
  }
  const condition = conditions.join(" OR ");
  if (!isIn) {
    return `NOT (${condition})`;
  }
  return conditions.length > 1 ? `(${condition})` : condition;
};
