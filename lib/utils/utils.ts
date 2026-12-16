import { isEqual } from "prostgles-types";

export { get } from "prostgles-types";
export const clone = <T extends any[] | Record<string, any>>(obj: T): T => {
  if (typeof structuredClone !== "undefined") {
    return structuredClone(obj);
  }

  return JSON.parse(JSON.stringify(obj)) as T;
};

export const sleep = function (ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

export const escapeTSNames = (str: string, capitalize = false) => {
  let res = str;
  res = (capitalize ? str[0]?.toUpperCase() : str[0]) + str.slice(1);
  if (canBeUsedAsIsInTypescript(res)) return res;
  return JSON.stringify(res);
};
const canBeUsedAsIsInTypescript = (str: string): boolean => {
  if (!str) return false;
  const isAlphaNumericOrUnderline = str.match(/^[a-z0-9_]+$/i);
  const startsWithCharOrUnderscore = str[0]?.match(/^[a-z_]+$/i);
  return Boolean(isAlphaNumericOrUnderline && startsWithCharOrUnderscore);
};

export const isArray = <T>(data: T): data is Extract<T, readonly unknown[]> => Array.isArray(data);

/* PostgreSQL identifiers can be any key, including __proto__ and constructor. */
export const createIdentifierMap = <Value>(): Record<string, Value> => {
  const entries = {};
  Object.setPrototypeOf(entries, null);
  return entries;
};

export const sortedArraysMatch = (a: string[], b: string[]): boolean => {
  return isEqual(a.toSorted(), b.toSorted());
};
