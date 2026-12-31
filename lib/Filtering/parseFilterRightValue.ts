import { asValue, pgp } from "../PubSubManager/PubSubManagerUtils";

type FilterValueFormat = "csv" | "array" | { columnType: string | undefined };

export const parseFilterRightValue = (value: unknown, format: FilterValueFormat) => {
  if (format === "csv" || format === "array") {
    if (!Array.isArray(value)) {
      throw new Error("This type of filter/column expects an Array of items");
    }
    return pgp.as.format(format === "csv" ? "($1:csv)" : " ARRAY[$1:csv]", [value]);
  }

  const { columnType } = format;
  if (columnType === "json" || columnType === "jsonb") {
    return value === null ? "'null'" : pgp.as.json(value);
  }
  if (columnType?.startsWith("_") && Array.isArray(value)) {
    return pgp.as.format("$1::$2:name", [value, columnType]);
  }
  return asValue(value);
};
