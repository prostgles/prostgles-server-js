import { log } from "../../PubSubManager/PubSubManagerUtils";
import type { DboBuilder, TableSchema } from "../DboBuilder";
import type { NewQuery } from "../QueryBuilder/QueryBuilder";
import type { ViewSubscriptionOptions } from "../../PubSubManager/PubSubManager";

export const getViewRelatedTableJoinCondition = async ({
  dboBuilder,
  viewDefinition,
  viewTables,
  viewNameEscaped,
  newQuery,
}: {
  dboBuilder: DboBuilder;
  viewDefinition: string;
  viewNameEscaped: string;
  newQuery: NewQuery;
  viewTables: Map<
    number,
    {
      table: TableSchema;
      columns: {
        tableColumnOID: number;
        viewColumnName: string;
        tableColumnName: string;
      }[];
    }
  >;
}) => {
  const db = dboBuilder.db;
  const { userTablesMap } = await dboBuilder.cacheDBTypes();
  const res = await Promise.all(
    Array.from(viewTables.entries()).map(async ([tableID, { table, columns }]) => {
      /** Exclude non comparable data types */
      const tableColumns = table.columns.map((tc) => {
        const viewColumnName = columns.find(
          (c) => c.tableColumnOID === tc.ordinal_position,
        )?.viewColumnName;
        return {
          ...tc,
          viewColumnName,
        };
      });
      const primaryKeyNames = userTablesMap.get(tableID)?.pkey_columns ?? [];
      const primaryKeyColumns = tableColumns.filter(
        (c) => c.viewColumnName && primaryKeyNames.includes(c.name),
      );
      const comparableColumns = tableColumns.filter(
        (c) => c.viewColumnName && !["json", "xml"].includes(c.udt_name),
      );
      const allPkeyColumnsInView =
        primaryKeyColumns.length && primaryKeyColumns.length === primaryKeyNames.length;

      const joinColumns = allPkeyColumnsInView ? primaryKeyColumns : comparableColumns;

      let condition = "TRUE";

      const tableName = table.name;
      if (joinColumns.length) {
        try {
          const { count } = await db.one<{ count: number }>(`
            WITH ${tableName} AS (
              SELECT * 
              FROM ${tableName}
              LIMIT 0
            )

            SELECT COUNT(*) as count
            FROM (
              ${viewDefinition}
            ) prostgles_view_ref_table_test
          `);

          const fullCondition = `
            EXISTS (
              SELECT 1
              FROM ${viewNameEscaped}
              WHERE ${joinColumns.map((c) => `${tableName}.${JSON.stringify(c.name)} = ${viewNameEscaped}.${JSON.stringify(c.viewColumnName)}`).join(" AND \n")}
              AND ${newQuery.whereOpts.condition || "TRUE"}
            )`;

          if (count.toString() === "0") {
            condition = fullCondition;
          }
        } catch (e) {
          log(
            `Could not not override subscribed view (${viewNameEscaped}) table (${tableName}). Will not check condition`,
            e,
          );
        }
      }

      return {
        tableOID: tableID,
        tableName: tableName,
        tableNameEscaped: tableName,
        condition,
        tracked_columns: undefined,
      } satisfies ViewSubscriptionOptions["relatedTables"][number] & { tableOID: number };
    }),
  );

  return res;
};
