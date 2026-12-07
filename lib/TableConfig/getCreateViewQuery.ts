import { randomUUID } from "node:crypto";
import { asName } from "prostgles-types";
import type { DBorTx } from "../Prostgles";
import { EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID } from "../PubSubManager/PubSubManagerUtils";
import { executeSqlWithRollback } from "./getFutureTableSchema";

export const getCreateViewQuery = async (db: DBorTx, name: string, query: string) => {
  const { identifier, schema, oid } = await db.one<{
    identifier: string | null;
    schema: string | null;
    oid: number | null;
  }>(
    `WITH target AS (
      SELECT parts[cardinality(parts)]::name AS view_name,
        CASE cardinality(parts) WHEN 1 THEN current_schema() WHEN 2 THEN parts[1]::name END AS schema_name
      FROM parse_ident($1) AS parts
    )
    SELECT CASE WHEN schema_name = current_schema() THEN quote_ident(view_name)
                WHEN schema_name IS NOT NULL THEN format('%I.%I', schema_name, view_name) END AS identifier,
      n.nspname AS schema, c.oid
    FROM target
    LEFT JOIN pg_namespace n ON n.nspname = schema_name
    LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = view_name AND c.relkind = 'v'`,
    [name],
  );
  if (identifier !== name) {
    throw new Error(`View config key must match its schema identifier: ${identifier ?? name}`);
  }
  let preservedOptions: string | null = null;
  if (schema && oid) {
    /* Compare PostgreSQL's normalized queries without taking an exclusive lock on the live view. */
    const comparison = await executeSqlWithRollback(db, async (transaction) => {
      const inspectionView = `${asName(schema)}.${asName(`prostgles_view_${randomUUID()}`)}`;
      await transaction.none(
        `/* ${EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID} */ CREATE VIEW ${inspectionView} AS\n${query}`,
      );
      return transaction.one<{ unchanged: boolean; preserved_options: string | null }>(
        `SELECT pg_get_viewdef(live.oid) = pg_get_viewdef(desired.oid)
              AND coalesce(live.reloptions, '{}') @> coalesce(desired.reloptions, '{}') AS unchanged,
           (SELECT string_agg(format('%I = %L', option_name, option_value), ', ')
            FROM pg_options_to_table(live.reloptions)
            WHERE option_name NOT IN (SELECT option_name FROM pg_options_to_table(desired.reloptions))
           ) AS preserved_options
         FROM pg_class live, pg_class desired
         WHERE live.oid = $1 AND desired.oid = $2::regclass`,
        [oid, inspectionView],
      );
    });
    if (comparison.unchanged) return;
    preservedOptions = comparison.preserved_options;
  }
  /* CREATE OR REPLACE resets omitted view options, including security_invoker. */
  const withOptions = preservedOptions ? ` WITH (${preservedOptions})` : "";
  return `CREATE OR REPLACE VIEW ${identifier}${withOptions} AS\n${query}`;
};
