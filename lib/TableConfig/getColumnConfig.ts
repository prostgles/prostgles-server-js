import type { ColumnConfig, TableConfig } from "./TableConfigTypes";

export const getColumnConfig = (
  config: TableConfig,
  tableName: string,
  colName: string,
): ColumnConfig | undefined => {
  const table = Object.hasOwn(config, tableName) ? config[tableName] : undefined;
  const columns = table && "columns" in table ? table.columns : undefined;
  return columns && Object.hasOwn(columns, colName) ? columns[colName] : undefined;
};
