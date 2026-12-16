import { getObjectEntries, isObject } from "prostgles-types";
import { isAuditTable } from "../Audit/getAuditTableConfig";
import type { TableHandler } from "../DboBuilder/TableHandler/TableHandler";
import type { ViewHandler } from "../DboBuilder/ViewHandler/ViewHandler";
import type { PublishParser, TableRequest } from "./PublishParser";
import type { ParsedPublishTable } from "./publishTypesAndUtils";
import { TABLE_RULE_NO_LIMITS } from "./publishTypesAndUtils";
import { mergeSelectRules } from "./mergeSelectRules";
import { applyTableConfigPublishRestrictions } from "./applyTableConfigPublishRestrictions";

export async function getParsedPublishTable(
  this: PublishParser,
  {
    tableName,
    clientReq,
    clientInfo,
    resolvedPublishObject,
    isInferred,
  }: Omit<TableRequest, "scope"> & {
    isInferred: boolean;
  },
): Promise<ParsedPublishTable | undefined> {
  if (!tableName) {
    throw new Error("tableName is missing in getTableRules");
  }

  const publish =
    resolvedPublishObject ??
    (clientReq && (await this.getPublishObjectForUser(clientReq, clientInfo)));

  if (!publish || !Object.hasOwn(publish, tableName)) {
    return undefined;
  }
  const rawTableRule = publish[tableName];
  if (!rawTableRule || (isObject(rawTableRule) && Object.values(rawTableRule).every((v) => !v))) {
    return undefined;
  }
  const readOnlyTableType =
    isAuditTable(this.prostgles, tableName) ? "Audit"
    : this.prostgles.opts.jobs && tableName === this.prostgles.jobs.tableName ? "Jobs"
    : undefined;
  if (
    readOnlyTableType &&
    isObject(rawTableRule) &&
    Object.entries(rawTableRule).some(([command, rule]) => command !== "select" && rule)
  ) {
    throw new Error(`${readOnlyTableType} table ${tableName} only supports select publish rules`);
  }

  /* Get view or table specific rules */
  const tableHandler = this.dbo[tableName] as TableHandler | ViewHandler | undefined;
  if (!tableHandler) {
    throw {
      stack: ["getTableRules()"],
      message: `${tableName} could not be found in dbo`,
    };
  }

  const restrictions = tableHandler.config?.publishRestrictions;
  if (!isInferred && isObject(rawTableRule)) {
    for (const [command, allowed] of getObjectEntries(restrictions ?? {})) {
      if (allowed === false && rawTableRule[command]) {
        throw new Error(
          `publish.${tableName}.${command} is disabled by tableConfig.${tableName}.publishRestrictions`,
        );
      }
    }
  }

  const is_view = tableHandler.isView;

  /**
   * Allow subscribing to a view if it has primary key columns from other tables
   */
  const canSubscribe = !is_view || tableHandler.columns.some((c) => c.references);

  const isStarOrTrue = (value: any): value is "*" | true => value === "*" || value === true;
  const { privileges } = tableHandler.tableOrViewInfo;
  const tableRulesObject =
    isStarOrTrue(rawTableRule) ?
      {
        select: privileges.select ? TABLE_RULE_NO_LIMITS.select : undefined,
        insert: privileges.insert ? TABLE_RULE_NO_LIMITS.insert : undefined,
        update: privileges.update ? TABLE_RULE_NO_LIMITS.update : undefined,
        delete: privileges.delete ? TABLE_RULE_NO_LIMITS.delete : undefined,
      }
    : rawTableRule;

  const selectRule =
    !tableRulesObject.select ? undefined
    : isStarOrTrue(tableRulesObject.select) ? TABLE_RULE_NO_LIMITS.select
    : Array.isArray(tableRulesObject.select) ?
      mergeSelectRules(tableHandler, tableRulesObject.select)
    : tableRulesObject.select;
  const insertRule =
    !tableRulesObject.insert ? undefined
    : isStarOrTrue(tableRulesObject.insert) ? TABLE_RULE_NO_LIMITS.insert
    : tableRulesObject.insert;
  const updateRule =
    !tableRulesObject.update ? undefined
    : isStarOrTrue(tableRulesObject.update) ? TABLE_RULE_NO_LIMITS.update
    : tableRulesObject.update;
  const deleteRule =
    !tableRulesObject.delete ? undefined
    : isStarOrTrue(tableRulesObject.delete) ? TABLE_RULE_NO_LIMITS.delete
    : tableRulesObject.delete;

  const parsedTableRule: ParsedPublishTable = {
    select: selectRule && {
      ...selectRule,
      disableMethods:
        canSubscribe ?
          selectRule.disableMethods
        : {
            ...selectRule.disableMethods,
            subscribe: 1,
          },
      subscribeThrottle: selectRule.subscribeThrottle ?? 0,
    },
    insert: insertRule,
    update: updateRule,
    delete: deleteRule,
  };
  if (!Object.values(parsedTableRule).some(Boolean)) return;

  const cannotBatchUpdate =
    !parsedTableRule.update ||
    parsedTableRule.update.checkFilter ||
    parsedTableRule.update.postValidate;

  if (cannotBatchUpdate && parsedTableRule.update) {
    parsedTableRule.update.disableMethods = {
      updateBatch: 1,
    };
  }
  getObjectEntries(parsedTableRule).forEach(([publishCommand, publishValue]) => {
    if (!publishValue || restrictions?.[publishCommand] === false) {
      return;
    }

    const pgUserIsAllowedThisCommand = tableHandler.tableOrViewInfo.privileges[publishCommand];
    if (!pgUserIsAllowedThisCommand) {
      throw `Current postgres user is not allowed ${publishCommand} on table ${tableName}`;
    }
  });

  return applyTableConfigPublishRestrictions(tableHandler, parsedTableRule, !isInferred);
}
