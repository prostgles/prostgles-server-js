import { as } from "pg-promise";
import { asName, getKeys } from "prostgles-types";
import type { TableConfig } from "../TableConfig/TableConfigTypes";
import type { ResolvedAuditConfig } from "./AuditTypes";
import { getAuditProtection, getAuditWriterName } from "./getAuditTableConfig";
import type { AuditTableInsertRow } from "./AuditTable";
import { USER_SESSION_SETTING } from "../DboBuilder/sessionSettings";
import { AUDIT_EXECUTION_PREFIX } from "./withAuditQueryContext";
import { createIdentifierMap } from "../utils/utils";

/* PL/pgSQL allows 1024 INTO targets, one per row image for each excluded column. */
const auditRows = ["OLD", "NEW"];
const maxExcludedColumns = 1024 / auditRows.length;

export const getAuditTriggerConfig = (audit: ResolvedAuditConfig): TableConfig => {
  const result: TableConfig = createIdentifierMap();
  const insertExpressions = {
    schema_name: "TG_TABLE_SCHEMA",
    table_name: "TG_TABLE_NAME",
    operation: "TG_OP",
    old_id: "before_id",
    new_id: "after_id",
    old_row: "before_row",
    new_row: "after_row",
    actor: `nullif(current_setting(${as.text(USER_SESSION_SETTING)}, true), '')::jsonb`,
    execution_context: "execution_context",
    db_context: `jsonb_build_object(
      'transaction_id', pg_current_xact_id()::text,
      'transaction_started_at', transaction_timestamp(),
      'statement_started_at', statement_timestamp(),
      'current_role', current_role,
      'session_user', session_user,
      'application_name', current_setting('application_name')
    )`,
  } satisfies { [Column in keyof AuditTableInsertRow]: string };
  const columns = getKeys(insertExpressions);
  const insertColumns = columns.map(asName).join(", ");
  const insertValues = columns.map((column) => insertExpressions[column]).join(", ");

  for (const [name, options] of Object.entries(audit.tables)) {
    const { idColumns: ids, excludeColumns } = options;
    if (excludeColumns.length > maxExcludedColumns) {
      throw new Error(`Audit on ${name} can exclude at most ${maxExcludedColumns} columns`);
    }
    const functionName = getAuditWriterName(audit.tableName, name);
    result[name] = {
      triggers: {
        ...getAuditProtection(audit.tableName, ["truncate"]),
        [functionName]: {
          type: "after",
          actions: ["insert", "update", "delete"],
          forEach: "row",
          query: `DECLARE
            before_row jsonb; after_row jsonb; before_id jsonb; after_id jsonb;
            execution_comment text := split_part(current_query(), chr(10), -1);
            execution_context jsonb := CASE
              WHEN left(execution_comment, ${AUDIT_EXECUTION_PREFIX.length}) = ${as.text(AUDIT_EXECUTION_PREFIX)}
              THEN nullif(substr(execution_comment, ${AUDIT_EXECUTION_PREFIX.length + 1})::jsonb, 'null'::jsonb) END;
            ids text[] := ARRAY[${ids.map((c) => as.text(c)).join(", ")}]::text[];
            excluded text[] := ARRAY[${excludeColumns.map((c) => as.text(c)).join(", ")}]::text[];
          BEGIN
            ${getClearExcludedColumnsSQL(excludeColumns)}
            IF TG_OP <> 'INSERT' THEN
              before_row := to_jsonb(OLD) - excluded;
              SELECT jsonb_object_agg(k, before_row -> k) INTO before_id FROM unnest(ids) k;
            END IF;
            IF TG_OP <> 'DELETE' THEN
              after_row := to_jsonb(NEW) - excluded;
              SELECT jsonb_object_agg(k, after_row -> k) INTO after_id FROM unnest(ids) k;
            END IF;
            IF TG_OP = 'UPDATE' AND before_row IS NOT DISTINCT FROM after_row THEN RETURN NULL; END IF;
            INSERT INTO ${asName(audit.tableName)} (${insertColumns})
              VALUES (${insertValues});
            RETURN NULL;
          END;`,
        },
      },
    };
  }
  return result;
};

/* Clear excluded values before to_jsonb can try to convert them. */
const getClearExcludedColumnsSQL = (excludeColumns: readonly string[]) => {
  if (!excludeColumns.length) {
    return "";
  }
  const fields = excludeColumns.flatMap((column) => {
    const field = asName(column);
    return auditRows.map((row) => ({ target: `${row}.${field}`, typedNull: `($1).${field}` }));
  });
  const selectNulls = `SELECT ${fields.map(({ typedNull }) => typedNull).join(", ")}`;
  return `BEGIN
              ${fields.map(({ target }) => `${target} := NULL;`).join("\n              ")}
            EXCEPTION WHEN not_null_violation OR check_violation THEN
              /* A null row of the current table type supplies typed nulls for constrained domains. */
              EXECUTE ${as.text(selectNulls)}
                INTO ${fields.map(({ target }) => target).join(", ")}
                USING (SELECT NEW WHERE FALSE);
            END;`;
};
