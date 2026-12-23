import {
  captureMutation,
  getMutationRowKeyQuery,
  type CapturedMutation,
} from "../../TableHooks/captureMutation";
import type { AnyObject, FieldFilter, InsertParams, UpdateParams } from "prostgles-types";
import { asName, isDefined } from "prostgles-types";
import type { InsertRule, UpdateRule } from "../../PublishParser/PublishParser";
import type { LocalParams } from "../DboBuilder";
import { rejectWithPGClientError } from "../DboBuilder";
import type { TableHandler } from "./TableHandler";
import { getSelectItemQuery } from "./TableHandler";
import { executeAfterHooksCheckAndPostValidation } from "./executeAfterHooksCheckAndPostValidation";
import { prepareWhere } from "../ViewHandler/prepareWhere";
import { MUTATION_METADATA } from "../../TableHooks/mutationMetadata";

type RunInsertUpdateQueryArgs = {
  tableHandler: TableHandler;
  queryWithRLS: string;
  localParams: LocalParams | undefined;
  fields: FieldFilter | undefined;
  returningFields: FieldFilter | undefined;
} & (
  | {
      command: "insert";
      params: InsertParams | undefined;
      rule: InsertRule | undefined;
      data: AnyObject | AnyObject[];
      isMultiInsert: boolean;
      nestedInsertsResultsObj?: undefined;
      isConflictUpdate: boolean;
      conflictUpdateRule: UpdateRule | undefined;
    }
  | {
      command: "update";
      nestedInsertsResultsObj: Record<string, any>;
      params: UpdateParams | undefined;
      rule: UpdateRule | undefined;
      data: AnyObject;
    }
);

export const runInsertUpdateQuery = async (args: RunInsertUpdateQueryArgs) => {
  const {
    tableHandler,
    queryWithRLS,
    rule,
    localParams,
    fields,
    returningFields,
    params,
    nestedInsertsResultsObj,
    data,
    command,
  } = args;
  const { name } = tableHandler;

  const returningSelectItems = await tableHandler.prepareReturning(
    params?.returning,
    tableHandler.parseFieldFilter(returningFields),
  );
  const getCheckCondition = async (checkFilter: InsertRule["checkFilter"]) => {
    if (!checkFilter) {
      return "FALSE";
    }
    const checkCond = await prepareWhere(tableHandler, {
      select: undefined,
      localParams: undefined,
      tableRule: undefined,
      filter: checkFilter,
      addWhere: false,
    });
    return `(${checkCond.where}) IS NOT TRUE`;
  };
  const checkCondition = await getCheckCondition(rule?.checkFilter);
  const conflictUpdateRule = args.command === "insert" ? args.conflictUpdateRule : undefined;
  const updateCheckCondition = await getCheckCondition(conflictUpdateRule?.checkFilter);
  const isUpsert = args.command === "insert" && args.isConflictUpdate;
  // Ordinary publish checks already have the affected rows and a known command.
  const needsCapture =
    tableHandler.shouldWrapInTx(
      { name: command, rule: isUpsert ? rule : undefined },
      localParams,
      [],
    ).hasAfterChecks ||
    (isUpsert &&
      tableHandler.shouldWrapInTx({ name: "update", rule: conflictUpdateRule }, localParams, [])
        .hasAfterChecks);
  const hasReturning = !!returningSelectItems.length;
  const RETURNING_ALIAS_PREFIX = "prostgles_returning_";
  if (
    [
      MUTATION_METADATA.checkCondition,
      MUTATION_METADATA.updateCheckCondition,
      MUTATION_METADATA.rowKey,
    ].some((key) => tableHandler.columnSet.has(key))
  )
    throw new Error(`Mutation metadata conflicts with a column on ${name}`);
  const returningSelectKeyRemap = new Map<string, string>();
  /* Captured mutations already supply complete rows to hooks and postValidate. */
  const needsFullRow = !needsCapture && !!rule?.postValidate;
  const query = `${queryWithRLS}
    RETURNING ${[
      needsFullRow && `${tableHandler.escapedName}.*`,
      ...(needsCapture ?
        [`${getMutationRowKeyQuery(tableHandler)} AS ${MUTATION_METADATA.rowKey}`]
      : []),
      getSelectItemQuery(
        returningSelectItems
          .map((item, index) => {
            if (item.type === "column" && asName(item.alias) === item.getQuery()) {
              if (!tableHandler.columnSet.has(item.alias)) {
                throw new Error(`Returning column ${item.alias} does not exist in table ${name}`);
              }
              returningSelectKeyRemap.set(item.alias, item.alias);
              return needsFullRow ? undefined : item;
            }
            const newAlias = RETURNING_ALIAS_PREFIX + index;
            if (tableHandler.columnSet.has(newAlias)) {
              throw new Error(
                `Internal Returning alias rewrite ${newAlias} collides with actual table column name. Please report this issue.`,
              );
            }
            returningSelectKeyRemap.set(newAlias, item.alias);

            return {
              ...item,
              alias: newAlias,
            };
          })
          .filter(isDefined),
      ),
      `${checkCondition} as ${MUTATION_METADATA.checkCondition}`,
      `${updateCheckCondition} as ${MUTATION_METADATA.updateCheckCondition}`,
    ].filter(Boolean)}
  `;

  const allowedFieldKeys = tableHandler.parseFieldFilter(fields);

  const queryType = "any";

  const tx = tableHandler.getTransaction(localParams)?.t;
  const { result, mutations } = await (
    needsCapture ?
      captureMutation<AnyObject>(tableHandler, localParams, query)
    : (tx ? tx[queryType](query) : tableHandler.db.tx((t) => t[queryType](query))).then(
        (result) => ({ result, mutations: [] as CapturedMutation[] }),
      )).catch((err: unknown) =>
    rejectWithPGClientError(err, {
      type: "tableMethod",
      localParams,
      view: tableHandler,
      allowedKeys: allowedFieldKeys,
      prostgles: tableHandler.dboBuilder.prostgles,
    }),
  );
  const mutationsByRow = new Map<string, CapturedMutation[]>();
  for (const mutation of mutations) {
    const matching = mutationsByRow.get(mutation.rowKey) ?? [];
    matching.push(mutation);
    mutationsByRow.set(mutation.rowKey, matching);
  }
  const batches = new Map<
    "insert" | "update",
    {
      rows: AnyObject[];
      changedFields: (string[] | null)[];
    }
  >();

  const rowCount = Number(result.length);
  const returningRows = hasReturning ? ([] as AnyObject[]) : undefined;

  const tableRows = result.map((row) => {
    const {
      [MUTATION_METADATA.checkCondition]: insertCheckFailed,
      [MUTATION_METADATA.updateCheckCondition]: updateCheckFailed,
      [MUTATION_METADATA.rowKey]: rowKey,
      ...tableRowWithReturning
    } = row as AnyObject;
    const mutation = needsCapture ? mutationsByRow.get(rowKey)?.shift() : undefined;
    if (needsCapture && !mutation) throw new Error(`Missing captured mutation for ${name}`);
    const actualCommand = mutation?.command ?? command;
    if (actualCommand === "delete") throw new Error("Unexpected delete in insert/update capture");
    if (
      actualCommand === "update" && args.command === "insert" ?
        updateCheckFailed
      : insertCheckFailed
    ) {
      throw new Error(`${actualCommand} ${name} records failed the check condition`);
    }
    if (returningRows) {
      const returningEntries: [string, unknown][] = [];
      for (const [newAlias, expectedAlias] of returningSelectKeyRemap.entries()) {
        returningEntries.push([expectedAlias, tableRowWithReturning[newAlias]]);
        if (newAlias.startsWith(RETURNING_ALIAS_PREFIX)) {
          delete tableRowWithReturning[newAlias];
        }
      }
      returningRows.push(Object.fromEntries(returningEntries));
    }

    const tableRow = mutation?.row ?? tableRowWithReturning;
    const batch = batches.get(actualCommand) ?? { rows: [], changedFields: [] };
    batch.rows.push(tableRow);
    batch.changedFields.push(mutation?.changedFields ?? null);
    batches.set(actualCommand, batch);
    return tableRow;
  });

  if (!batches.size && !isUpsert) {
    batches.set(command, { rows: [], changedFields: [] });
  }
  const rowsBeforeHooks = returningRows ? tableRows.map((row) => ({ ...row })) : undefined;
  for (const [actualCommand, { rows, changedFields }] of batches) {
    await executeAfterHooksCheckAndPostValidation({
      tableHandler,
      operation:
        actualCommand === "insert" ?
          { name: "insert", rule: args.command === "insert" ? args.rule : undefined }
        : { name: "update", rule: args.command === "update" ? args.rule : conflictUpdateRule },
      localParams,
      rows,
      data,
      changedFields,
    });
  }
  if (returningRows && rowsBeforeHooks) {
    const returningExpressions = returningSelectItems.filter((item) => item.type !== "column");
    const primaryKeyNames = tableHandler.columns
      .filter((column) => column.is_pkey)
      .map((column) => column.name);
    for (const [index, row] of tableRows.entries()) {
      const previousRow = rowsBeforeHooks[index];
      if (!previousRow) throw new Error("Row before hooks is missing");
      if (!Object.keys(previousRow).some((column) => row[column] !== previousRow[column])) continue;
      const returningRow = returningRows[index];
      if (!returningRow) throw new Error("Returning row is missing");
      for (const item of returningSelectItems) {
        if (item.type === "column") {
          if (!item.columnName) throw new Error("Returning column name is missing");
          returningRow[item.alias] = row[item.columnName];
        }
      }
      if (!returningExpressions.length || !primaryKeyNames.length) continue;
      const where = primaryKeyNames.map((key, i) => `${asName(key)} = $${i + 1}`).join(" AND ");
      if (!tx) throw new Error("Returning expressions after hooks require a transaction");
      const expressionValues = await tx.one<AnyObject>(
        `SELECT ${getSelectItemQuery(returningExpressions)} 
        FROM ${tableHandler.escapedName} WHERE ${where}`,
        primaryKeyNames.map((column) => row[column]),
      );
      Object.assign(returningRow, expressionValues);
    }
  }
  let returnMany = false;
  if (args.command === "update") {
    const { multi = true } = args.params || {};
    if (!multi && rowCount && rowCount > 1) {
      throw `More than 1 row modified: ${rowCount} rows affected`;
    }

    if (hasReturning) {
      returnMany = multi;
    }
  } else {
    returnMany = args.isMultiInsert;
  }

  if (!hasReturning) return undefined;

  const returningRowsWithNestedInserts = returningRows?.map((returningRow) => ({
    ...returningRow,
    ...nestedInsertsResultsObj,
  }));

  return returnMany ? returningRowsWithNestedInserts : returningRowsWithNestedInserts?.[0];
};
