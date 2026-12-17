import { md5 } from "prostgles-types/dist/md5";
import type { Prostgles } from "../Prostgles";
import type {
  BaseTableDefinition,
  TableConfig,
  TableDefinition,
} from "../TableConfig/TableConfigTypes";

import {
  AUDIT_TABLE_COLUMN_DEFINITIONS,
  AUDIT_TABLE_COLUMN_NAMES,
  INVOCATION_AUDIT_TABLE_COLUMN_DEFINITIONS,
} from "./AuditTable";
import { getAuditJoins } from "./getAuditJoins";
import { getAuditJobIdSQL, getAuditRunIdSQL } from "./getAuditJobIdSQL";
import {
  AUDIT_HISTORY_PROTECTION_PREFIX,
  AUDIT_TRUNCATE_PROTECTION_PREFIX,
  AUDIT_WRITER_PREFIX,
} from "../TableConfig/managedTriggerNames";

/** Adds audit definitions to the same config used for file tables and application tables. */
export const getAuditTableConfig = (
  prgl: Prostgles,
  tableConfig: TableConfig | undefined,
): TableConfig | undefined => {
  const { audit } = prgl.opts;
  if (!audit) {
    return tableConfig;
  }

  const { tableName, invocationsTableName } = audit;
  if (!tableName || invocationsTableName === "") {
    throw new Error("Audit table names cannot be empty");
  }
  if (invocationsTableName === tableName) {
    throw new Error("Audit and invocation tables must be different");
  }
  for (const name of [tableName, invocationsTableName]) {
    if (name && tableConfig && Object.hasOwn(tableConfig, name)) {
      throw new Error(`Audit table "${name}" cannot also be defined in tableConfig`);
    }
  }

  const { created_at, execution_context } = AUDIT_TABLE_COLUMN_NAMES;
  const newestFirst = `${created_at} DESC NULLS LAST`;
  const tableHash = md5(tableName);
  const invocationIndexPrefix =
    invocationsTableName && `prostgles_invocation_${md5(invocationsTableName)}`;
  return {
    [tableName]: {
      getJoins: (tables) => getAuditJoins(prgl, tables),
      ...getHistoryProtection(tableName),
      columns: AUDIT_TABLE_COLUMN_DEFINITIONS,
      indexes: {
        [`prostgles_audit_time_${tableHash}`]: { columns: newestFirst },
        ...(invocationsTableName && {
          [`prostgles_audit_run_${tableHash}`]: {
            columns: getAuditRunIdSQL(execution_context),
          },
        }),
        ...(prgl.opts.jobs && {
          [`prostgles_audit_job_time_${tableHash}`]: {
            columns: `${getAuditJobIdSQL(execution_context)}, ${newestFirst}`,
          },
        }),
        [`prostgles_audit_source_${tableHash}`]: { columns: "schema_name, table_name, id" },
        [`prostgles_audit_old_id_${tableHash}`]: {
          columns: "schema_name, table_name, old_id",
        },
        [`prostgles_audit_new_id_${tableHash}`]: {
          columns: "schema_name, table_name, new_id",
        },
      },
    },
    ...(invocationsTableName && {
      [invocationsTableName]: {
        ...getHistoryProtection(invocationsTableName),
        columns: INVOCATION_AUDIT_TABLE_COLUMN_DEFINITIONS,
        indexes: {
          [`${invocationIndexPrefix}_run`]: {
            unique: true,
            columns: "run_id, invocation_id, (event = 'started')",
          },
          [`${invocationIndexPrefix}_job`]: {
            columns: "job_id, id",
            where: "job_id IS NOT NULL",
          },
        },
      },
    }),
    ...tableConfig,
  };
};

const getHistoryProtection = (tableName: string): BaseTableDefinition => ({
  allowMultiHopJoins: false,
  publishRestrictions: { insert: false, update: false, delete: false },
  triggers: getAuditProtection(tableName, ["update", "delete", "truncate"]),
});

export function getAuditProtection(
  tableName: string,
  actions: NonNullable<TableDefinition["triggers"]>[string]["actions"],
): NonNullable<TableDefinition["triggers"]> {
  return {
    [(actions.includes("update") ?
      AUDIT_HISTORY_PROTECTION_PREFIX
    : AUDIT_TRUNCATE_PROTECTION_PREFIX) + md5(tableName)]: {
      type: "before",
      actions,
      forEach: "statement",
      query:
        "BEGIN RAISE EXCEPTION 'Audit protection: % is not allowed on %.%', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME; END;",
    },
  };
}

export const getAuditWriterName = (auditTable: string, sourceTable: string) =>
  AUDIT_WRITER_PREFIX + md5(JSON.stringify([auditTable, sourceTable]));
