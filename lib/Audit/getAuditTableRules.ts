import { as } from "pg-promise";
import { asName, fromEntries, getKeys, isDefined, isEmpty, isObject } from "prostgles-types";
import type { AuthClientRequest, AuthResultWithSID } from "../Auth/AuthTypes";
import type { Filter, LocalParams } from "../DboBuilder/DboBuilder";
import type { ViewHandler } from "../DboBuilder/ViewHandler/ViewHandler";
import { withTableExpression } from "../DboBuilder/QueryBuilder/getQuerySource";
import type { PublishParser } from "../PublishParser/PublishParser";
import type {
  ParsedPublishTable,
  PublishObject,
  SelectRule,
} from "../PublishParser/publishTypesAndUtils";
import { AUDIT_TABLE_COLUMN_NAMES, type AuditTableRow } from "./AuditTable";
import type { ResolvedAuditConfig } from "./AuditTypes";
import { prepareWhere } from "../DboBuilder/ViewHandler/prepareWhere";
import { getSelectRules, hasSelectRules } from "../PublishParser/mergeSelectRules";

const AUDIT_JOIN_COLUMNS = {
  old_id: "prostgles_audit_join_old_id",
  new_id: "prostgles_audit_join_new_id",
};

export const getAuditTableRules = async function (
  this: PublishParser,
  audit: ResolvedAuditConfig,
  auditTablePublishRules: ParsedPublishTable | undefined,
  clientReq: AuthClientRequest | undefined,
  clientInfo: AuthResultWithSID | undefined,
  scope: LocalParams["scope"] | undefined,
  resolvedPublishObject: PublishObject | undefined,
): Promise<ParsedPublishTable | undefined> {
  if (auditTablePublishRules?.select) {
    return auditTablePublishRules;
  }
  if (resolvedPublishObject && Object.hasOwn(resolvedPublishObject, audit.tableName)) {
    return auditTablePublishRules;
  }

  const auditedTableEntries = Object.entries(audit.tables).filter(
    ([tableName]) => canSelect(resolvedPublishObject?.[tableName]) || this.dbo[tableName]?.is_media,
  );

  const auditTableHandler = this.dbo[audit.tableName];
  if (!auditTableHandler) throw new Error(`Audit table not found: ${audit.tableName}`);

  const auditedTableRules = (
    await Promise.all(
      auditedTableEntries.map(async ([tableName, { idColumns, excludeColumns }]) => {
        const tableHandler = this.dbo[tableName];
        if (!tableHandler) return;

        const rules = await this.getTableRules({
          tableName,
          clientReq,
          clientInfo,
          scope,
          resolvedPublishObject,
        });

        if (!rules?.select) {
          return;
        }

        const hasMaskedFields = hasSelectRules(rules.select);
        const sourceRule =
          hasMaskedFields ? { ...rules.select, fields: "*" as const } : rules.select;
        const selectRules = await Promise.all(
          getSelectRules(sourceRule, tableHandler).map(async (rule) => ({
            condition: await getSourceAuditCondition(
              tableHandler,
              rule.forcedFilter,
              excludeColumns,
            ),
            overrides: getAuditRowColumnOverrides(
              tableHandler.parseFieldFilter(rule.fields),
              idColumns,
            ),
          })),
        );
        const [firstSelectRule] = selectRules;
        if (!firstSelectRule) return;
        const tableColumnOverrides =
          selectRules.length === 1 ?
            firstSelectRule.overrides
          : fromEntries(
              getKeys(firstSelectRule.overrides).map((column) => [
                column,
                selectRules
                  .map(
                    ({ condition, overrides }) =>
                      `(CASE WHEN ${condition} THEN ${overrides[column]} ELSE '{}'::jsonb END)`,
                  )
                  .join(" || "),
              ]),
            );
        const scopeCondition =
          hasMaskedFields && rules.select.forcedFilter ?
            await getSourceAuditCondition(
              tableHandler,
              rules.select.forcedFilter,
              excludeColumns,
              tableColumnOverrides,
            )
          : "TRUE";
        const allowedFields = tableHandler.parseFieldFilter(rules.select.fields);
        const hiddenFields =
          hasMaskedFields ?
            tableHandler.column_names.filter((field) => !allowedFields.includes(field))
          : [];
        return {
          handler: tableHandler,
          sourceCondition: getSourceTableCondition(tableHandler),
          additionalForcedCondition: `(${selectRules.map(({ condition }) => `(${condition})`).join(" OR ")}) AND (${scopeCondition})`,
          tableColumnOverrides: fromEntries(
            Object.entries(tableColumnOverrides).map(([column, expression]) => [
              column,
              hiddenFields.length ?
                `(${expression}) - ARRAY[${hiddenFields.map((field) => as.text(field)).join(", ")}]::text[]`
              : expression,
            ]),
          ),
        };
      }),
    )
  ).filter(isDefined);

  if (!auditedTableRules.length) {
    return auditTablePublishRules;
  }

  const validateRequest = (filter: Filter) => {
    const { schema_name, table_name } = getExactStringFilters(
      filter,
      [AUDIT_TABLE_COLUMN_NAMES.schema_name, AUDIT_TABLE_COLUMN_NAMES.table_name],
      this.prostgles.keywords.$and,
    );
    const matchingRules = auditedTableRules.filter(({ handler: { tableOrViewInfo } }) => {
      const sourceName = tableOrViewInfo.qualifiedNameParts;
      return (
        (table_name === undefined || sourceName.name === table_name) &&
        (schema_name === undefined || sourceName.schema === schema_name)
      );
    });
    const firstRule = matchingRules[0];
    const columnOverrides =
      !firstRule ? undefined
      : matchingRules.length === 1 ? firstRule.tableColumnOverrides
      : fromEntries(
          getKeys(firstRule.tableColumnOverrides).map((columnName) => [
            columnName,
            `CASE ${matchingRules
              .map(
                ({ sourceCondition, tableColumnOverrides }) =>
                  `WHEN ${sourceCondition} THEN ${tableColumnOverrides[columnName]}`,
              )
              .join(" ")} END`,
          ]),
        );
    const condition =
      matchingRules
        .map(({ additionalForcedCondition }) => `(${additionalForcedCondition})`)
        .join(" OR ") || "FALSE";
    // One scan lets ORDER BY/LIMIT use the audit index before projecting snapshots.
    const expression = getTableExpression(auditTableHandler, columnOverrides, condition);
    return {
      expression,
      joinColumns: AUDIT_JOIN_COLUMNS,
      unmaskedColumns: [
        ...auditTableHandler.column_names.filter((column) => !columnOverrides?.[column]),
        ...Object.values(AUDIT_JOIN_COLUMNS),
      ],
    };
  };

  const select: SelectRule = withTableExpression(
    {
      fields: "*",
      filterFields: "*",
      orderByFields: "*",
      disableMethods: { subscribe: 1, sync: 1 },
    },
    (request) => validateRequest(request.filter),
  );

  return { ...auditTablePublishRules, select };
};

const getAuditRowColumnOverrides = (allowedColumns: string[], idColumns: readonly string[]) => {
  type SnapshotColumn =
    | typeof AUDIT_TABLE_COLUMN_NAMES.old_id
    | typeof AUDIT_TABLE_COLUMN_NAMES.new_id
    | typeof AUDIT_TABLE_COLUMN_NAMES.old_row
    | typeof AUDIT_TABLE_COLUMN_NAMES.new_row;
  const getSnapshotExpression = (snapshotColumn: SnapshotColumn, columns: string[]) => {
    const snapshot = asName(snapshotColumn);
    /* Extract the allowed fields in one pass so large snapshots are decompressed only once. */
    const fields = [...new Set(columns)].map((column) => `${asName(column)} jsonb`);
    const projection =
      fields.length ?
        `(
          SELECT to_jsonb(visible.*)
          FROM jsonb_to_record(${snapshot}) AS visible(${fields.join(", ")})
        )`
      : `'{}'::jsonb`;
    return `CASE WHEN ${snapshot} IS NOT NULL THEN ${projection} END`;
  };

  return {
    [AUDIT_TABLE_COLUMN_NAMES.old_id]: getSnapshotExpression(
      AUDIT_TABLE_COLUMN_NAMES.old_id,
      idColumns.filter((columnName) => allowedColumns.includes(columnName)),
    ),
    [AUDIT_TABLE_COLUMN_NAMES.new_id]: getSnapshotExpression(
      AUDIT_TABLE_COLUMN_NAMES.new_id,
      idColumns.filter((columnName) => allowedColumns.includes(columnName)),
    ),
    [AUDIT_TABLE_COLUMN_NAMES.old_row]: getSnapshotExpression(
      AUDIT_TABLE_COLUMN_NAMES.old_row,
      allowedColumns,
    ),
    [AUDIT_TABLE_COLUMN_NAMES.new_row]: getSnapshotExpression(
      AUDIT_TABLE_COLUMN_NAMES.new_row,
      allowedColumns,
    ),
  };
};

const getSourceAuditCondition = async (
  sourceHandler: ViewHandler,
  forcedFilter: Filter | undefined,
  excludedColumns: readonly string[],
  snapshots?: Record<string, string>,
) => {
  const auditColumn = (columnName: keyof AuditTableRow) => asName(columnName);
  const sourceCondition = getSourceTableCondition(sourceHandler);
  if (!forcedFilter || isEmpty(forcedFilter)) {
    return sourceCondition;
  }

  const getSnapshotCondition = async (
    snapshotColumn:
      typeof AUDIT_TABLE_COLUMN_NAMES.old_row | typeof AUDIT_TABLE_COLUMN_NAMES.new_row,
  ) => {
    const alias = `prostgles_audit_${snapshotColumn}`;
    const snapshot = snapshots?.[snapshotColumn] ?? auditColumn(snapshotColumn);
    const { condition } = await prepareWhere(sourceHandler, {
      filter: forcedFilter,
      select: undefined,
      filterFields: sourceHandler.column_names.filter(
        (columnName) => !excludedColumns.includes(columnName),
      ),
      addWhere: false,
      tableAlias: { raw: alias, escaped: asName(alias) },
      localParams: undefined,
      tableRule: undefined,
    });
    if (!condition) return "TRUE";

    const record = `NULL::${sourceHandler.escapedName}`;
    return `(
      ${snapshot} IS NULL OR EXISTS (
        SELECT 1
        FROM jsonb_populate_record(${record}, ${snapshot}) AS ${asName(alias)}
        WHERE ${condition}
      )
    )`;
  };

  const [oldRowCondition, newRowCondition] = await Promise.all([
    getSnapshotCondition(AUDIT_TABLE_COLUMN_NAMES.old_row),
    getSnapshotCondition(AUDIT_TABLE_COLUMN_NAMES.new_row),
  ]);
  /** Prevent updates that cross a forcedFilter boundary from exposing either snapshot. */
  return `(${sourceCondition}) AND ${oldRowCondition} AND ${newRowCondition}`;
};

const getSourceTableCondition = (sourceHandler: ViewHandler) => {
  const { schema, name } = sourceHandler.tableOrViewInfo.qualifiedNameParts;
  return [
    `${asName(AUDIT_TABLE_COLUMN_NAMES.schema_name)} = ${as.text(schema)}`,
    `${asName(AUDIT_TABLE_COLUMN_NAMES.table_name)} = ${as.text(name)}`,
  ].join(" AND ");
};

const canSelect = (rule: PublishObject[string] | undefined) => {
  return rule === "*" || rule === true || (isObject(rule) && Boolean(rule.select));
};

const getExactStringFilters = <Key extends keyof AuditTableRow>(
  filter: Filter,
  fieldNames: Key[],
  andKey: string,
): Partial<Record<Key, string>> => {
  if (!isObject(filter)) return {};
  const filterRecord = filter as Record<string, unknown>;
  const result = fromEntries(
    fieldNames
      .map((fieldName) => {
        const value = filterRecord[fieldName];
        if (typeof value === "string") return [fieldName, value] as const;
        if (!isObject(value)) return;

        const entries = Object.entries(value);
        const [operator, exactValue] = entries[0] ?? [];
        if (
          entries.length === 1 &&
          operator &&
          ["=", "$eq"].includes(operator) &&
          typeof exactValue === "string"
        ) {
          return [fieldName, exactValue] as const;
        }
      })
      .filter(isDefined),
  ) as Partial<Record<Key, string>>;

  const andFilters = filterRecord[andKey];
  if (!Array.isArray(andFilters)) return result;

  for (const andFilter of andFilters) {
    const nestedValues = getExactStringFilters(andFilter as Filter, fieldNames, andKey);
    for (const fieldName of fieldNames) {
      const nestedValue = nestedValues[fieldName];
      if (!nestedValue) continue;
      const existingValue = result[fieldName];
      if (existingValue && existingValue !== nestedValue) {
        throw new Error(`Conflicting exact ${fieldName} filters`);
      }
      result[fieldName] = nestedValue;
    }
  }
  return result;
};

const getTableExpression = (
  auditTableHandler: ViewHandler,
  columnOverrides: Record<string, string> | undefined,
  additionalCondition: string | undefined,
) => {
  const overrides = columnOverrides && !isEmpty(columnOverrides) ? columnOverrides : undefined;

  const invalidColumns = Object.keys(overrides ?? {}).filter(
    (columnName) => !auditTableHandler.column_names.includes(columnName),
  );
  if (invalidColumns.length) {
    throw new Error(`Invalid table column overrides: ${invalidColumns.join(", ")}`);
  }

  const columns =
    overrides ?
      auditTableHandler.column_names.map((columnName) => {
        const override = overrides[columnName];
        return override ? `${override} AS ${asName(columnName)}` : asName(columnName);
      })
    : ["*"];
  columns.push(
    ...Object.entries(AUDIT_JOIN_COLUMNS).map(
      ([column, alias]) => `${asName(column)} AS ${asName(alias)}`,
    ),
  );
  const where = additionalCondition ? ` WHERE ${additionalCondition}` : "";
  return `(SELECT ${columns.join(", ")} FROM ${auditTableHandler.escapedName}${where})`;
};
