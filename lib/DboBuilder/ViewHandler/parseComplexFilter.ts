import type { AnyObject } from "prostgles-types";
import { CompareInFilterKeys, isObject, includes, TextFilterKeys } from "prostgles-types";
import { FILTER_OPERANDS, FILTER_OPERAND_TO_SQL_OPERAND } from "../../Filtering/Filtering";
import { FUNCTIONS } from "../QueryBuilder/Functions/Functions";
import { parseFunctionObject } from "../QueryBuilder/QueryBuilder";
import type { TableSchemaColumn } from "../DboBuilderTypes";
import { QueryAccessError } from "../QueryAccessError";
import { asValue } from "../../PubSubManager/PubSubManagerUtils";
import { parseFunction } from "../QueryBuilder/Functions/parseFunction";
import { asNameAlias } from "../../utils/asNameAlias";
import { parseFilterRightValue } from "../../Filtering/parseFilterRightValue";
import { getInFilterCondition } from "../../Filtering/getInFilterCondition";

const allowedComparators = FILTER_OPERANDS; //[">", "<", "=", "<=", ">=", "<>", "!="]
type Args = {
  filter: Record<string, unknown>;
  complexFilterKey: string;
  tableAliasRaw: string | undefined;
  allowedColumNames: string[];
  columns: TableSchemaColumn[];
};

/* Parse complex filters
  { 
    $filter: [
      { $func: [...] }, 
      "=", 
      value | { $func: [..] }
    ] 
  } 
*/
export const parseComplexFilter = ({
  filter,
  complexFilterKey,
  tableAliasRaw,
  allowedColumNames,
  columns,
}: Args) => {
  const columnsUsed: string[] = [];

  /**
   * { $funcName: [arg1, arg2] }
   * { $column: "column_name" }
   */
  const getFuncQuery = (funcData: Record<string, unknown>) => {
    if (isObject(funcData) && "$column" in funcData) {
      const column = funcData["$column"];
      if (typeof column !== "string") {
        throw `expecting: \n  { $column: "column_name" } received:\n ${JSON.stringify(funcData)}`;
      }
      const schemaColumn = columns.find(({ name }) => name === column);
      if (!allowedColumNames.includes(column)) {
        const message = `Disallowed or Invalid column ${column}. Allowed columns: ${allowedColumNames}`;
        if (schemaColumn) {
          throw new QueryAccessError(message);
        }
        throw message;
      }
      if (!schemaColumn) {
        throw new Error(`Missing schema metadata for filter column "${column}"`);
      }
      columnsUsed.push(column);
      return {
        query: asNameAlias(column, tableAliasRaw),
        columnType: schemaColumn.udt_name,
      };
    }
    const { funcName, args } = parseFunctionObject(funcData);
    const funcDef = parseFunction({
      computedFields: [],
      func: funcName,
      args,
      functions: FUNCTIONS,
      allowedFields: allowedColumNames,
      columns,
    });
    const fields = funcDef.getFields(args);
    columnsUsed.push(...(fields === "*" ? allowedColumNames : fields));
    const query = funcDef.getQuery({
      args,
      tableAliasRaw,
      allColumns: columns,
      allowedFields: allowedColumNames,
    });
    return { query, columnType: funcDef.returnType };
  };

  const complexFilter = filter[complexFilterKey];
  if (!Array.isArray(complexFilter)) {
    throw `Invalid $filter. Must contain an array of at least element but got: ${JSON.stringify(complexFilter)} `;
  }
  const [leftFilter, comparator, rightFilterOrValue] = complexFilter;

  const { query: leftVal, columnType } = getFuncQuery(leftFilter);
  let result = leftVal;
  if (comparator) {
    if (typeof comparator !== "string" || !allowedComparators.includes(comparator as any)) {
      throw `Invalid $filter. comparator ${JSON.stringify(comparator)} is not valid. Expecting one of: ${allowedComparators}`;
    }
    if (rightFilterOrValue === undefined) {
      throw "Invalid $filter. Expecting a value or function after the comparator";
    }
    if (includes(CompareInFilterKeys, comparator) && !isObject(rightFilterOrValue)) {
      return {
        condition: getInFilterCondition(leftVal, columnType, comparator, rightFilterOrValue),
        columnsUsed: Array.from(new Set(columnsUsed)),
      };
    }
    const maybeValidComparator = comparator as keyof typeof FILTER_OPERAND_TO_SQL_OPERAND;
    let sqlOperand = FILTER_OPERAND_TO_SQL_OPERAND[maybeValidComparator];
    if (!sqlOperand) {
      throw `Invalid $filter. comparator ${comparator} is not valid. Expecting one of: ${allowedComparators}`;
    }
    if (rightFilterOrValue === null && sqlOperand === "=") sqlOperand = "IS";
    if (rightFilterOrValue === null && sqlOperand === "<>") sqlOperand = "IS NOT";

    let rightVal =
      isObject(rightFilterOrValue) ?
        getFuncQuery(rightFilterOrValue).query
      : parseFilterRightValue(rightFilterOrValue, {
          selectItem: undefined,
        });
    if (maybeValidComparator === "$between" || maybeValidComparator === "$notBetween") {
      if (!Array.isArray(rightVal) || rightVal.length !== 2) {
        throw "Between filter expects an array of two values";
      }
      rightVal = asValue(rightVal[0]) + " AND " + asValue(rightVal[1]);
    }
    if (leftVal === rightVal) {
      throw (
        "Invalid $filter. Cannot compare two identical function signatures: " +
        JSON.stringify(leftFilter)
      );
    }

    if (includes(TextFilterKeys, comparator)) {
      result = `(${leftVal})::TEXT`;
      rightVal = `(${rightVal})::TEXT`;
    }
    result += ` ${sqlOperand} ${rightVal}`;
  }

  return {
    condition: result,
    columnsUsed: Array.from(new Set(columnsUsed)),
  };
};
