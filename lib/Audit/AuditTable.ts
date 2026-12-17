import type { SchemaConfigAudit } from "./AuditTypes";

export const isAuditTable = (audit: SchemaConfigAudit | undefined, tableName: string) =>
  audit?.tableName === tableName || audit?.invocationsTableName === tableName;

export {
  AUDIT_TABLE_COLUMN_DEFINITIONS,
  AUDIT_TABLE_COLUMN_NAMES,
  AUDIT_TABLE_COLUMNS,
  INVOCATION_AUDIT_TABLE_COLUMN_DEFINITIONS,
  type InvocationAuditInsertRow,
  type InvocationAuditRow,
  type AuditTableInsertRow,
  type AuditTableRow,
} from "prostgles-types";
