import type { AnyObject, FieldFilter } from "prostgles-types/dist";
import { asName, getKeys, isEmpty, isObject, pickKeys } from "prostgles-types/dist";
import { asValue } from "../../PubSubManager/PubSubManagerUtils";
import type { TableSchemaColumn } from "../DboBuilder";
import { pgp } from "../DboBuilder";
import { parseFunctionObject } from "../QueryBuilder/QueryBuilder";
import { validateKeys } from "../ViewHandler/ViewHandler";
import type { TableHandler, ValidatedParams } from "./TableHandler";

type RowFieldDataPlain = {
  type: "plain";
  column: TableSchemaColumn;
  fieldValue: any;
};

type RowFieldDataFunction = {
  type: "function";
  column: TableSchemaColumn;
  funcName: string;
  args: any[];
};
type RowFieldData = RowFieldDataPlain | RowFieldDataFunction;

type ParsedRowFieldData = {
  escapedCol: string;
  escapedVal: string;
};

type ParseDataArgs = {
  rows: AnyObject[];
  allowedCols: string[];
  command: "update" | "insert";
};

export class DataValidator {
  rowFieldData?: RowFieldData[][];
  parsedRowFieldData?: ParsedRowFieldData[][];
  tableHandler: TableHandler;
  constructor(tableHandler: TableHandler) {
    this.tableHandler = tableHandler;
  }

  parse = (args: ParseDataArgs) => {
    const { command } = args;
    const { rowFieldData, validatedRows } = getValidatedRowFieldData(args, this.tableHandler);
    const parsedRowFieldData = getParsedRowFieldData(rowFieldData, args);
    if (command === "update") {
      if (rowFieldData.some((rowParts) => rowParts.length === 0)) {
        throw "Empty row. No data provided for update";
      }
    }

    return {
      validatedRows,
      parsedRowFieldData,
      getAssignments: (getValue?: (field: ParsedRowFieldData) => string) =>
        parsedRowFieldData.map((row) => getUpdateAssignments(row, getValue)),
      getQuery: () => getQuery(command, parsedRowFieldData, this.tableHandler.escapedName),
    };
  };
}

const getQuery = (
  type: "insert" | "update",
  parsedRowFieldData: ParsedRowFieldData[][],
  escapedTableName: string,
): string => {
  if (type === "insert") {
    const uniqueColumns = Array.from(
      new Set(parsedRowFieldData.flatMap((row) => row.map((r) => r.escapedCol))),
    );
    if (!uniqueColumns.length && parsedRowFieldData.length > 1) {
      return `INSERT INTO ${escapedTableName} SELECT FROM pg_catalog.generate_series(1, ${parsedRowFieldData.length}) `;
    }
    const values = parsedRowFieldData
      .map(
        (row) =>
          `(${uniqueColumns.map((colName) => row.find((r) => r.escapedCol === colName)?.escapedVal ?? "DEFAULT")})`,
      )
      .join(",\n");
    const whatToInsert =
      !uniqueColumns.length ? "DEFAULT VALUES" : `(${uniqueColumns}) VALUES ${values}`;
    return `INSERT INTO ${escapedTableName} ${whatToInsert} `;
  } else {
    const query =
      parsedRowFieldData
        .map((rowParts) => {
          return `UPDATE ${escapedTableName} SET ` + getUpdateAssignments(rowParts);
        })
        .join(";\n") + " ";

    return query;
  }
};

const getUpdateAssignments = (
  rowParts: ParsedRowFieldData[],
  getValue: (field: ParsedRowFieldData) => string = ({ escapedVal }) => escapedVal,
) => rowParts.map((field) => `${field.escapedCol} = ${getValue(field)}`).join(",\n");

type PrepareFieldValuesArgs = {
  row: AnyObject | undefined;
  forcedData: AnyObject | undefined;
  allowedCols: FieldFilter | undefined;
  columnsAddedFromBeforeHooks: string[];
  removeDisallowedFields?: boolean;
  tableHandler: TableHandler;
};
/**
 * Apply forcedData, remove disallowed columns, validate against allowed columns:
 * @example ({ item_id: 1 }, { user_id: 32 }) => { item_id: 1, user_id: 32 }
 * OR
 * ({ a: 1 }, { b: 32 }, ["c", "d"]) => throw "a field is not allowed"
 * @param {Object} obj - initial data
 * @param {Object} forcedData - set/override property
 * @param {string[]} allowed_cols - allowed columns (excluding forcedData) from table rules
 */
const getValidatedRow = ({
  row = {},
  forcedData = {},
  allowedCols,
  removeDisallowedFields = false,
  tableHandler,
  columnsAddedFromBeforeHooks,
}: PrepareFieldValuesArgs): AnyObject => {
  const column_names = tableHandler.column_names.slice(0);
  if (!column_names.length) {
    throw "column_names is empty. Cannot validate row";
  }
  const allowedColumns = tableHandler.parseFieldFilter(allowedCols, false);
  const validatedAllowedColumns = [...new Set([...allowedColumns, ...columnsAddedFromBeforeHooks])];

  let finalRow = { ...row };
  if (removeDisallowedFields && !isEmpty(finalRow)) {
    finalRow = pickKeys(finalRow, validatedAllowedColumns);
  }

  /* If has keys check against allowed_cols */
  validateKeys(finalRow, validatedAllowedColumns);

  /** Apply forcedData */
  if (!isEmpty(forcedData)) {
    finalRow = { ...finalRow, ...forcedData };
  }

  /** Validate forcedData */
  validateKeys(finalRow, column_names.slice(0));
  return finalRow;
};

/** Apply forced data and validate values using the table handler's schema configuration. */
export const prepareNewData = ({
  row,
  forcedData,
  allowedFields,
  removeDisallowedFields = false,
  tableHandler,
  columnsAddedFromBeforeHooks,
}: ValidatedParams) => {
  const tableConfig = tableHandler.config;
  const synced_field = tableConfig?.syncConfig?.synced_field;

  /* Update synced_field if sync is on and missing */
  if (synced_field && (!Object.hasOwn(row, synced_field) || !row[synced_field])) {
    row = { ...row, [synced_field]: Date.now() };
  }

  const data = getValidatedRow({
    tableHandler,
    row,
    forcedData,
    allowedCols: allowedFields,
    removeDisallowedFields,
    columnsAddedFromBeforeHooks,
  });
  const dataKeys = getKeys(data);
  const columnConfigs = tableConfig?.columns;

  dataKeys.forEach((col) => {
    const colConfig = columnConfigs?.[col];
    if (!isObject(colConfig)) return;
    const { min, max } = colConfig.info ?? {};
    const value = data[col];
    if (min !== undefined && value !== undefined && value < min) {
      throw `${col} must be greater than ${min}`;
    }
    if (max !== undefined && value !== undefined && value > max) {
      throw `${col} must be less than ${max}`;
    }
    if ("isText" in colConfig && value) {
      if (colConfig.lowerCased) {
        data[col] = data[col].toString().toLowerCase();
      }
      if (colConfig.trimmed) {
        data[col] = data[col].toString().trim();
      }
    }
  });

  const allowedCols = tableHandler.columns
    .filter((c) => dataKeys.includes(c.name))
    .map((c) => c.name);
  return { data, allowedCols };
};

/**
 * Ensures:
 *  - allowedCols are valid and checked against data
 *  - update is not empty
 *  - no duplicate column names ( could update with $func and plain value for same column )
 */
const getValidatedRowFieldData = (
  { allowedCols, rows, command }: ParseDataArgs,
  tableHandler: TableHandler,
) => {
  if (!allowedCols.length && command === "update") {
    throw "allowedColumns cannot be empty";
  }
  const validatedData = rows.map((nonValidatedRow) => {
    const row = pickKeys(nonValidatedRow, allowedCols);

    const getColumn = (fieldName: string) => {
      if (!allowedCols.includes(fieldName)) {
        throw `Unexpected/Disallowed column name: ${fieldName}`;
      }
      const column = tableHandler.columns.find((c) => c.name === fieldName);
      if (!column) {
        throw `Invalid column: ${fieldName}`;
      }
      return column;
    };

    const rowPartValues = Object.entries(row).map(([fieldName, fieldValue]) => {
      const column = getColumn(fieldName);
      if (tableHandler.allowColumnFunctions && isObject(fieldValue)) {
        const [firstKey, ...remainingKeys] = Object.keys(fieldValue);
        const func =
          firstKey && !remainingKeys.length ?
            conversionFunctions.some((f) => `$${f.name}` === firstKey)
          : undefined;
        if (func) {
          const { funcName, args } = parseFunctionObject(fieldValue);
          return {
            type: "function",
            column,
            funcName,
            args,
          } satisfies RowFieldData;
        }
      }
      return {
        type: "plain",
        column,
        fieldValue,
      } satisfies RowFieldData;
    });

    return { row, rowFieldData: rowPartValues };
  });

  return {
    validatedRows: validatedData.map((data) => data.row),
    rowFieldData: validatedData.map((data) => data.rowFieldData),
  };
};

const getParsedRowFieldDataFunction = (rowPart: RowFieldDataFunction, args: ParseDataArgs) => {
  const func = conversionFunctions.find((f) => `$${f.name}` === rowPart.funcName);
  if (!func) {
    throw `Unknown function: ${rowPart.funcName}. Expecting one of: ${conversionFunctions.map((f) => f.name).join(", ")}`;
  }
  if (func.onlyAllowedFor && func.onlyAllowedFor !== args.command) {
    throw `Function ${rowPart.funcName} is only allowed for ${func.onlyAllowedFor} but not ${args.command}`;
  }
  return func.getQuery(rowPart);
};

const getParsedRowFieldData = (rowFieldData: RowFieldData[][], args: ParseDataArgs) => {
  const parsedRowFieldData = rowFieldData.map((rowParts) => {
    return rowParts.map((rowPart) => {
      let escapedVal: string;
      if (rowPart.type === "function") {
        escapedVal = getParsedRowFieldDataFunction(rowPart, args);
      } else {
        /** Convert ArrayBuffer to node Buffer */
        if (rowPart.column.udt_name === "bytea" && rowPart.fieldValue instanceof ArrayBuffer) {
          escapedVal = pgp.as.format("$1", [Buffer.from(rowPart.fieldValue)]);
        } else {
          /** Prevent pg-promise formatting jsonb */
          const colIsJSON = ["json", "jsonb"].includes(rowPart.column.data_type);
          escapedVal = pgp.as.format(colIsJSON ? "$1:json" : "$1", [rowPart.fieldValue]);
        }
      }

      /**
       * Cast to type to avoid array errors (they do not cast automatically)
       */
      escapedVal += `::${rowPart.column.udt_name}`;

      return {
        escapedCol: asName(rowPart.column.name),
        escapedVal,
      };
    });
  });

  return parsedRowFieldData;
};

type ConversionFunction = {
  name: string;
  description?: string;
  onlyAllowedFor?: "insert" | "update";
  getQuery: (fieldPart: RowFieldDataFunction) => string;
};

const conversionFunctions: ConversionFunction[] = [
  ...[
    "ST_GeomFromText",
    "ST_Point",
    "ST_MakePoint",
    "ST_MakePointM",
    "ST_PointFromText",
    "ST_GeomFromEWKT",
    "ST_GeomFromGeoJSON",
  ].map(
    (name) =>
      ({
        name,
        getQuery: ({ args }) => {
          const argList = args.map((arg) => asValue(arg)).join(", ");
          return `${name}(${argList})`;
        },
      }) satisfies ConversionFunction,
  ),
  {
    name: "to_timestamp",
    getQuery: ({ args }) => `to_timestamp(${asValue(args[0])}::BIGINT/1000.0)::timestamp`,
  },
  {
    name: "merge",
    description:
      "Merge the provided jsonb objects into the existing column value, ensuring that a null source value will be coalesced with provided values",
    onlyAllowedFor: "update",
    getQuery: ({ args, column }) => {
      if (!args.length) throw "merge function requires at least one argument";
      const argVals = args.map((arg) => asValue(arg));
      const mergedArgs = argVals.join(" || ");
      return `COALESCE(${asName(column.name)}, ${argVals.join(", ")}) || ${mergedArgs}`;
    },
  },
];
