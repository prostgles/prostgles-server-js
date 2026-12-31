import type { AnyObject, DBSchemaTable, ValidatedColumnInfo } from "prostgles-types";
import { _PG_geometric, isDefined, isObject, omitKeys, postgresToTsType } from "prostgles-types";
import type { ParsedTableRule } from "../PublishParser/PublishParser";
import type { LocalParams } from "./DboBuilder";
import { getErrorAsObject, getSerializedClientErrorFromPGError } from "./DboBuilder";
import type { TableHandler } from "./TableHandler/TableHandler";
import type { ViewHandler } from "./ViewHandler/ViewHandler";
import { getRawInfo } from "./ViewHandler/getRawInfo";
import { isFileVersionTable } from "../StorageClient/fileVersionUtils";

export const isTableHandler = (v: any): v is TableHandler => "parseUpdateRules" in v;

type GetColumnsParams = { rule: "update"; filter: AnyObject };

export async function getColumns(
  this: ViewHandler,
  lang?: string,
  params?: GetColumnsParams,
  _param3?: undefined,
  tableRules?: ParsedTableRule,
  localParams?: LocalParams,
): Promise<ValidatedColumnInfo[]> {
  const start = Date.now();
  try {
    const columns =
      this.dboBuilder.prostgles.opts.modifyClientSchema ?
        (await getClientTableSchema(this, tableRules, localParams, lang, params)).columns
      : await getRawColumns.call(this, lang, params, tableRules, localParams);

    await this._log({
      command: "getColumns",
      localParams,
      data: { lang, params },
      duration: Date.now() - start,
    });
    return columns;
  } catch (e) {
    await this._log({
      command: "getColumns",
      localParams,
      data: { lang, params },
      duration: Date.now() - start,
      error: getErrorAsObject(e),
    });
    throw getSerializedClientErrorFromPGError(e, {
      type: "tableMethod",
      localParams,
      view: this,
      prostgles: this.dboBuilder.prostgles,
    });
  }
}

export const getClientTableSchema = async (
  table: ViewHandler,
  tableRules: ParsedTableRule | undefined,
  localParams: LocalParams | undefined,
  lang?: string,
  params?: GetColumnsParams,
): Promise<DBSchemaTable> => {
  const { opts, resolvedAuditConfig } = table.dboBuilder.prostgles;
  const schema = {
    name: table.name,
    ...getRawInfo.call(table, lang, tableRules, localParams),
    columns: await getRawColumns.call(table, lang, params, tableRules, localParams),
  } satisfies DBSchemaTable;
  if (!opts.modifyClientSchema) {
    return schema;
  }
  const modified = await opts.modifyClientSchema(
    schema,
    table.config,
    localParams?.isRemoteRequest?.clientInfo,
    resolvedAuditConfig,
  );
  return {
    ...modified,
    columns: clearIncompletePrimaryKey(modified.columns, table.primaryKey),
  };
};

/** Permission-filtered columns before client schema customisation. */
export async function getRawColumns(
  this: ViewHandler,
  lang?: string,
  params?: GetColumnsParams,
  tableRules?: ParsedTableRule,
  localParams?: LocalParams,
): Promise<ValidatedColumnInfo[]> {
  const rules = this.getValidatedRules(tableRules, localParams);

  let dynamicUpdateFields = rules.update?.fields ?? [];

  if (params && tableRules && isTableHandler(this)) {
    if (
      !isObject(params) ||
      !isObject(params.filter) ||
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      params.rule !== "update"
    ) {
      throw (
        "params must be { rule: 'update', filter: object } but received: " + JSON.stringify(params)
      );
    }

    if (!tableRules.update) {
      dynamicUpdateFields = [];
    } else {
      const { filter } = params;
      const updateRules = await this.parseUpdateRules(filter, undefined, tableRules, localParams);
      dynamicUpdateFields = updateRules.fields;
    }
  }

  const rawColumns: ValidatedColumnInfo[] = this.columns
    .filter((c) => {
      const { insert, select, update } = rules;

      return [insert, select, update]
        .filter(isDefined)
        .flatMap((rule) => rule.fields)
        .concat(dynamicUpdateFields)
        .includes(c.name);
    })
    .map((_c) => {
      const c = { ..._c };

      const label = capitalizeFirstLetter(c.name, " ");

      const select = !!c.privileges.SELECT;
      const insert = !!c.privileges.INSERT;
      const _delete = !!this.tableOrViewInfo.privileges.delete;
      const update = !!c.privileges.UPDATE;

      const prostgles = this.dboBuilder.prostgles;
      const fileConfig = getFileColumnInfo({
        colName: c.name,
        tableHandler: this,
      });

      const nonOrderableUD_Types: string[] = [..._PG_geometric, "xml"];

      const result: ValidatedColumnInfo = {
        ...omitKeys(c, ["privileges"]),
        label,
        tsDataType: postgresToTsType(c.udt_name),
        insert:
          insert &&
          !!rules.insert?.fields.includes(c.name) &&
          tableRules?.insert?.forcedData?.[c.name] === undefined &&
          c.is_updatable,
        select: select && !!rules.select?.fields.includes(c.name),
        orderBy:
          select &&
          !!rules.select?.orderByFields.includes(c.name) &&
          !nonOrderableUD_Types.includes(c.udt_name),
        filter: !!rules.select?.filterFields.includes(c.name),
        update:
          update &&
          tableRules?.update?.forcedData?.[c.name] === undefined &&
          c.is_updatable &&
          dynamicUpdateFields.includes(c.name),
        delete: _delete && !!rules.delete?.filterFields.includes(c.name),
        ...(prostgles.tableConfigurator?.getColInfo({
          table: this.name,
          col: c.name,
          lang,
        }) || {}),
        ...(fileConfig && { file: fileConfig }),
      };

      return result;
    })
    .filter((c) => c.select || c.update || c.delete || c.insert);

  return clearIncompletePrimaryKey(rawColumns, this.primaryKey);
}

/* Neither publish rules nor schema customisation can turn a partial key into a row identifier. */
const clearIncompletePrimaryKey = (
  columns: ValidatedColumnInfo[],
  primaryKey: readonly string[],
) => {
  const publishedKey = columns.filter((column) => column.is_pkey);
  if (
    publishedKey.length === primaryKey.length &&
    primaryKey.every((name) =>
      publishedKey.some((column) => column.name === name && column.select && column.filter),
    )
  ) {
    return columns;
  }
  return columns.map((column) => (column.is_pkey ? { ...column, is_pkey: false } : column));
};

const capitalizeFirstLetter = (string: string, nonAlphaNumericReplacement = " ") => {
  const str = string.replace(/[\W_]+/g, nonAlphaNumericReplacement);
  return str.charAt(0).toUpperCase() + str.slice(1);
};

const getFileColumnInfo = (args: {
  tableHandler: ViewHandler;
  colName: string;
}): ValidatedColumnInfo["file"] | undefined => {
  const fileTableConfig = args.tableHandler.dboBuilder.prostgles.opts.fileTable;
  if (!fileTableConfig) return undefined;
  const { colName, tableHandler } = args;
  const tableName = tableHandler.name;
  if (isFileVersionTable(fileTableConfig, tableName)) return undefined;
  const tableConfig = fileTableConfig.referencedTables?.[tableName];
  const isReferencingFileTable = tableHandler.columns.some(
    (c) =>
      c.name === colName &&
      c.references &&
      c.references.some(({ ftable }) => ftable === fileTableConfig.tableName),
  );
  const allowAllFiles = { acceptedContent: "*" } as const;
  if (isReferencingFileTable) {
    if (tableConfig && typeof tableConfig !== "string") {
      return tableConfig.referenceColumns[colName] ?? allowAllFiles;
    }
    return allowAllFiles;
  }
  return undefined;
};
