import type { FieldFilter } from "prostgles-types";
import { getKeys, includes, isObject } from "prostgles-types";
import { QueryAccessError } from "../QueryAccessError";

/**
 * Filter string array
 * @param {FieldFilter} fieldParams - { col1: 0, col2: 0 } | { col1: true, col2: true } | "*" | ["key1", "key2"] | []
 * @param {boolean} allowEmpty - allow empty select. defaults to true
 */
export const parseFieldFilter = <AllowedKeys extends string[]>(
  fieldParams: FieldFilter<Record<AllowedKeys[number] | string, 1>> = "*",
  allowEmpty = true,
  allowedColumns: AllowedKeys,
  knownColumns?: ReadonlySet<string>,
): AllowedKeys | [""] => {
  let colNames: string[] = [];
  const initialParams = JSON.stringify(fieldParams);

  if (fieldParams) {
    /* 
        "field1, field2, field4" | "*"
    */
    if (typeof fieldParams === "string") {
      fieldParams = fieldParams.split(",").map((k) => k.trim());
    }

    /* string[] */
    if (Array.isArray(fieldParams)) {
      if (fieldParams.find((f) => typeof (f as unknown) !== "string")) {
        throw (
          " Invalid field filter array.\nExpecting array of strings. \n Received ->  " +
          initialParams
        );
      }

      /* 
        ["*"] 
      */
      if (fieldParams[0] === "*") {
        return allowedColumns.slice(0) as typeof allowedColumns;

        /* 
          [""] 
        */
      } else if (fieldParams[0] === "") {
        if (allowEmpty) {
          return [""];
        } else {
          throw "Empty value not allowed";
        }
        /* 
          ["field1", "field2", "field3"] 
        */
      } else {
        colNames = fieldParams.slice(0);
      }

      /*
        { field1: true, field2: true } = only field1 and field2
        { field1: false, field2: false } = all fields except field1 and field2
      */
    } else if (isObject(fieldParams)) {
      if (!getKeys(fieldParams as Record<string, any>).length) {
        return [] as unknown as typeof allowedColumns;
      }

      const keys = getKeys(
        fieldParams as {
          [key: string]: boolean | 0 | 1;
        },
      ) as AllowedKeys;
      if (keys[0] === "") {
        if (allowEmpty) {
          return [""];
        } else {
          throw "Empty value not allowed";
        }
      }

      validate(keys);

      keys.forEach((key) => {
        const allowedVals = [true, false, 0, 1];
        if (
          !includes(
            allowedVals,
            //@ts-ignore
            fieldParams[key],
          )
        )
          throw `Invalid field selection value for: { ${key}: ${(fieldParams as any)[key]} }. \n Allowed values: ${allowedVals.join(" OR ")}`;
      });

      const allowed = keys.filter((key) => (fieldParams as any)[key]),
        disallowed = keys.filter((key) => !(fieldParams as any)[key]);

      if (disallowed.length) {
        return allowedColumns.filter((col) => !disallowed.includes(col)) as typeof allowedColumns;
      } else {
        return [...allowed] as AllowedKeys | [""];
      }
    } else {
      throw (
        " Unrecognised field filter.\nExpecting any of:   string | string[] | { [field]: boolean } \n Received ->  " +
        initialParams
      );
    }

    validate(colNames);
  }
  return colNames as AllowedKeys | [""];

  function validate(cols: string[]) {
    const invalidColumns = cols.filter((col) => !allowedColumns.includes(col));
    if (invalidColumns.length) {
      const message = "\nUnrecognised or illegal fields: " + invalidColumns.join(", ");
      if (knownColumns && invalidColumns.every((column) => knownColumns.has(column))) {
        throw new QueryAccessError(message);
      }
      throw message;
    }
  }
};
