import { isDefined } from "prostgles-types";
import type { DBorTx } from "../../Prostgles";
import { getDbTypes, getDetailedFieldInfo } from "../runSql/runSqlUtils";
import type { TableSchema, TableSchemaColumn } from "../DboBuilderTypes";

export const getViewReferenceColumns = async (
  table: TableSchema,
  tableSchemaList: TableSchema[],
  db: DBorTx,
  getViewDbTypes = getDbTypes,
) => {
  const viewReferenceColumns: Pick<TableSchemaColumn, "name" | "references">[] = [];
  if (!table.is_view || !table.view_definition) {
    return undefined;
  }
  try {
    const view_definition =
      table.view_definition.endsWith(";") ?
        table.view_definition.slice(0, -1)
      : table.view_definition;
    const { viewFieldsWithInfo, userTablesMap } = await db.tx(async (transaction) => {
      const { fields } = await transaction.result(
        `SELECT * FROM \n ( ${view_definition} \n) t LIMIT 0`,
      );
      const dbTypes = await getViewDbTypes(transaction);
      return {
        viewFieldsWithInfo: getDetailedFieldInfo(dbTypes, fields),
        userTablesMap: dbTypes.userTablesMap,
      };
    });
    const viewTables = tableSchemaList.filter((r) =>
      viewFieldsWithInfo.some((f) => f.tableID === r.oid),
    );
    viewTables.forEach((viewTable) => {
      const viewTableColumnsUsed = viewFieldsWithInfo
        .map(({ columnName, ...col }) => {
          if (!columnName || col.tableID !== viewTable.oid) return;
          return {
            ...col,
            columnName,
          };
        })
        .filter(isDefined);
      const primaryKeyColumns = userTablesMap.get(viewTable.oid)?.pkey_columns ?? [];
      const viewTableColumnsUsedPKeys = viewTableColumnsUsed.filter(({ columnName }) =>
        primaryKeyColumns.includes(columnName),
      );

      const addReferences = (referenceCols: typeof viewTableColumnsUsedPKeys) => {
        /* Repeated source columns may come from different aliases of a self-join.
         * PostgreSQL field metadata cannot identify which alias each column belongs to. */
        const sourceColumnNames = referenceCols.map(({ columnName }) => columnName);
        if (new Set(sourceColumnNames).size !== sourceColumnNames.length) return;
        const reference: { ftable: string; fcols: string[]; cols: string[] } = {
          ftable: viewTable.name,
          cols: [],
          fcols: [],
        };
        referenceCols.forEach(({ name: viewColumnName, columnName: tableColumnName }) => {
          reference.cols.push(viewColumnName);
          reference.fcols.push(tableColumnName);
        });
        reference.cols.forEach((colName) => {
          viewReferenceColumns.push({
            name: colName,
            references: [reference],
          });
        });
      };
      const canTransferPKeys =
        primaryKeyColumns.length &&
        primaryKeyColumns.every((name) =>
          viewTableColumnsUsedPKeys.some((field) => field.columnName === name),
        );
      if (canTransferPKeys) {
        addReferences(viewTableColumnsUsedPKeys);
      } else {
        const comparableColumns = viewTableColumnsUsed.filter(
          (ff) => !["json", "jsonb", "xml"].includes(ff.udt_name),
        );
        addReferences(comparableColumns);
      }
    });
  } catch (err) {
    console.error(err);
  }

  return viewReferenceColumns;
};
