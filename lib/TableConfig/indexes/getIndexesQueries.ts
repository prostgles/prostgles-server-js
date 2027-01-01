import { asName } from "prostgles-types";
import { md5 } from "prostgles-types/dist/md5";
import type { DBorTx } from "../../Prostgles";
import { asValue } from "../../PubSubManager/PubSubManagerUtils";
import { executeSqlWithRollback } from "../getFutureTableSchema";
import { getPGIndexes } from "../getPGIndexes";
import type { TableConfig, TableDefinition } from "../TableConfigTypes";
import { randomUUID } from "node:crypto";

/**
 * Keep Postgres indexes in sync with table configuration
 * Save index definition hash in comment to detect changes
 * If no comment exists, create index in a transaction to compare definitions and then update comment
 * This ensures we don't drop and recreate indexes unnecessarily (which might also bring foreign key constraints issues)
 */
export const getIndexesQueries = async (
  db: DBorTx,
  tableName: string,
  tableConf: TableConfig[string],
  reservedIndexes: TableDefinition["indexes"],
) => {
  const queries: string[] = [];
  if ("indexes" in tableConf && tableConf.indexes) {
    const currIndexes = await getPGIndexes(db, tableName);

    for (const [
      indexName,
      { columns, concurrently, replace, unique, using, where = "" },
    ] of Object.entries(tableConf.indexes)) {
      const getIndexDefinition = (targetTable: string, concurrent: boolean | undefined) =>
        [
          "CREATE",
          unique && "UNIQUE",
          "INDEX",
          concurrent && "CONCURRENTLY",
          `${asName(indexName)} ON ${asName(targetTable)}`,
          using && "USING " + using,
          `(${columns})`,
          where && `WHERE ${where}`,
        ]
          .filter((v) => v)
          .join(" ") + ";";
      const indexDefinition = getIndexDefinition(tableName, concurrently);
      const indexDefinitionHash = md5(indexDefinition) as string;
      const matchingIndex = currIndexes.find((idx) => idx.indexname === indexName);
      const indexExistsWithDifferentComment =
        matchingIndex && matchingIndex.description !== indexDefinitionHash;
      let indexExistsWithDifferentDefinition = indexExistsWithDifferentComment;
      const isReserved = reservedIndexes && Object.hasOwn(reservedIndexes, indexName);
      if (indexExistsWithDifferentComment && (!matchingIndex.description || isReserved)) {
        const futureIndexes = await executeSqlWithRollback(db, async (t) => {
          const temporaryTable = `prostgles_index_${randomUUID().replaceAll("-", "")}`;
          await t.none(
            `CREATE TEMP TABLE ${asName(temporaryTable)} (LIKE ${asName(tableName)} INCLUDING GENERATED)`,
          );
          await t.none(getIndexDefinition(temporaryTable, false));
          return getPGIndexes(t, temporaryTable);
        });
        indexExistsWithDifferentDefinition = !futureIndexes.some(
          (idx) =>
            idx.indexname === indexName &&
            matchingIndex.indexdef === idx.indexdef &&
            matchingIndex.unique === idx.unique,
        );
        if (isReserved && indexExistsWithDifferentDefinition) {
          throw new Error(
            `Index ${indexName} is reserved and has a different definition on ${tableName}`,
          );
        }
      }
      const indexShouldBeReplaced =
        replace ||
        (typeof replace !== "boolean" && tableConf.replaceUniqueIndexes) ||
        indexExistsWithDifferentDefinition;
      /* Index names are schema-wide. Only drop an index belonging to this table. */
      if (matchingIndex && indexShouldBeReplaced) {
        queries.push(`DROP INDEX IF EXISTS ${asName(indexName)};`);
      }

      if (!matchingIndex || indexShouldBeReplaced) {
        if (concurrently && "ctx" in db && db.ctx.isTX) {
          throw new Error(
            `Index ${indexName} requires CREATE INDEX CONCURRENTLY, which cannot run inside a migration transaction. Create it separately before starting the application.`,
          );
        }
        queries.push(indexDefinition);
        queries.push(`COMMENT ON INDEX ${asName(indexName)} IS ${asValue(indexDefinitionHash)};`);
      } else if (!matchingIndex.description) {
        queries.push(`COMMENT ON INDEX ${asName(indexName)} IS ${asValue(indexDefinitionHash)};`);
      }
    }
  }
  return queries;
};
