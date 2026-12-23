import { pickKeys, type AnyObject } from "prostgles-types";
import { matchesFilterKey, parseFilterItem } from "../Filtering/Filtering";
import type { ParsedTableRule } from "../PublishParser/PublishParser";
import type { ExistsFilterConfig, LocalParams, PGIdentifier } from "./DboBuilder";
import { pgp } from "./DboBuilder";
import { QueryAccessError } from "./QueryAccessError";
import { FUNCTIONS } from "./QueryBuilder/Functions/Functions";
import { type SelectItemValidated } from "./QueryBuilder/QueryBuilder";
import type { ViewHandler } from "./ViewHandler/ViewHandler";
import { getExistsCondition } from "./ViewHandler/getExistsCondition";
import { getExistsFilters } from "./ViewHandler/getExistsFilters";
import { parseComplexFilter } from "./ViewHandler/parseComplexFilter";
import { isArray } from "../utils/utils";

const FILTER_FUNCS = FUNCTIONS.filter((f) => f.canBeUsedForFilter);

/**
 * parses a single filter
 * @example
 *  { fff: 2 } => "fff" = 2
 *  { fff: { $ilike: 'abc' } } => "fff" ilike 'abc'
 */
export async function getCondition(
  this: ViewHandler,
  params: {
    filter: AnyObject;
    select: SelectItemValidated[] | undefined;
    allowedColumnNames: string[];
    tableAlias?: PGIdentifier;
    localParams?: LocalParams;
    tableRules?: ParsedTableRule;
    isHaving?: boolean;
    joinColumns?: Record<string, string>;
    existsDepth?: number;
  },
): Promise<{ exists: ExistsFilterConfig[]; condition: string; columnsUsed: string[] }> {
  const {
    filter: rawFilter,
    select,
    allowedColumnNames,
    tableAlias,
    localParams,
    tableRules,
    isHaving,
  } = params;

  const filter = { ...rawFilter };

  const existsConfigs = await getExistsFilters(filter, this, localParams);
  const dependencyColumns = existsConfigs.flatMap((existsConfig) =>
    existsConfig.isJoined ?
      (existsConfig.parsedPath[0]?.on.flatMap((columnPair) => Object.keys(columnPair)) ?? [])
    : [],
  );

  const functionConditions: string[] = [];
  const funcFilter = FILTER_FUNCS.filter((f) => f.name in filter);

  funcFilter.map((f) => {
    const funcArgs = filter[f.name];
    if (!isArray(funcArgs)) {
      throw `A function filter must contain an array. E.g: { $funcFilterName: ["col1"] } \n but got: ${JSON.stringify(pickKeys(filter, [f.name]))} `;
    }
    const fields = this.parseFieldFilter(f.getFields(funcArgs), true, allowedColumnNames);

    const disallowedCols = fields.filter((fname) => !allowedColumnNames.includes(fname));
    if (disallowedCols.length) {
      throw `Invalid/disallowed columns found in function filter: ${disallowedCols}`;
    }
    dependencyColumns.push(...fields);
    functionConditions.push(
      f.getQuery({
        args: funcArgs,
        allColumns: this.columns,
        allowedFields: allowedColumnNames,
        tableAliasRaw: tableAlias?.raw,
      }),
    );
  });

  let existsCond = "";
  if (existsConfigs.length) {
    existsCond = (
      await Promise.all(
        existsConfigs.map(
          async (existsConfig) =>
            await getExistsCondition.bind(this)(
              existsConfig,
              tableAlias?.escaped,
              localParams,
              params.joinColumns,
              params.existsDepth ?? 0,
            ),
        ),
      )
    ).join(" AND ");
  }

  /* Computed field queries ($rowhash) */
  const p = this.getValidatedRules(tableRules, localParams);
  const computedFields = p.allColumns.filter((c) => c.type === "computed");
  const computedColConditions: string[] = [];
  Object.keys(filter).map((key) => {
    const compCol = computedFields.find((cf) => cf.name === key);
    if (compCol) {
      if (!p.select) throw new Error("Computed column filter requires p.select.fields");
      dependencyColumns.push(...p.select.fields);
      computedColConditions.push(
        compCol.getQuery({
          tableAliasRaw: tableAlias?.raw,
          allowedFields: p.select.fields,
          allColumns: this.columns,

          /* CTID not available in AFTER trigger */
          // ctidField: this.is_view? undefined : "ctid"

          ctidField: undefined,
        }) + ` = ${pgp.as.format("$1", [filter[key]])}`,
      );
      delete filter[key];
    }
  });

  let allowedSelect: SelectItemValidated[] = [];
  /* Select aliases take precedence over col names. This is to ensure filters work correctly even on computed cols*/
  if (select) {
    /* Allow filtering by selected fields/funcs */
    allowedSelect = select.filter((s) => {
      if (
        ["function", "computed", "column"].includes(s.type) ||
        (isHaving && s.type === "aggregation")
      ) {
        /** Selected computed cols are allowed for filtering without checking. Why not allow all?! */
        if (s.type !== "column" || allowedColumnNames.includes(s.alias)) {
          return true;
        }
      }
      return false;
    });
  }

  /* Add remaining allowed fields */
  const remainingNonSelectedColumns: SelectItemValidated[] = p.allColumns
    .filter(
      (c) => allowedColumnNames.includes(c.name) && !allowedSelect.find((s) => s.alias === c.name),
    )
    .map(
      (f) =>
        ({
          alias: f.name,
          ...(f.type === "column" ?
            {
              type: f.type,
              columnName: f.name,
            }
          : {
              type: f.type,
              columnName: undefined,
            }),
          fields: [f.name],
          getQuery: (tableAlias) =>
            f.getQuery({
              tableAliasRaw: tableAlias,
              allColumns: this.columns,
              allowedFields: allowedColumnNames,
            }),
          selected: false,
          column_udt_type:
            f.type === "column" ? this.columns.find((c) => c.name === f.name)?.udt_name : undefined,
        }) satisfies SelectItemValidated,
    );
  allowedSelect = allowedSelect.concat(remainingNonSelectedColumns);
  const complexFilters: string[] = [];
  const complexFilterKey = "$filter";
  if (complexFilterKey in filter) {
    const complexFilter = parseComplexFilter({
      filter,
      complexFilterKey,
      tableAliasRaw: tableAlias?.raw,
      allowedColumNames: allowedColumnNames,
      columns: this.columns,
    });
    complexFilters.push(complexFilter.condition);
    dependencyColumns.push(...complexFilter.columnsUsed);
  }

  /* Parse join filters
      { $joinFilter: { $ST_DWithin: [table.col, foreignTable.col, distance] } 
      will make an exists filter
  */

  const filterKeys = Object.keys(filter).filter(
    (k) =>
      k !== complexFilterKey &&
      !funcFilter.find((ek) => ek.name === k) &&
      !computedFields.find((cf) => cf.name === k) &&
      !existsConfigs.find((ek) => ek.existType === k),
  );

  const selectAliases = allowedSelect.map((s) => s.alias);
  const invalidColumns = filterKeys.filter(
    (key) => !selectAliases.some((alias) => matchesFilterKey({ key, alias })),
  );
  const [invalidColumn] = invalidColumns;

  if (invalidColumn) {
    const selectItem = select?.find((s) => s.alias === invalidColumn);
    let isComplexFilter = false;
    if (selectItem?.type === "aggregation") {
      if (!params.isHaving) {
        throw new Error(
          `Filtering by ${this.name}.${invalidColumn} is not allowed. Aggregations cannot be filtered. Use HAVING clause instead.`,
        );
      } else {
        isComplexFilter = true;
      }
    }

    if (!isComplexFilter) {
      const allowedCols = allowedSelect
        .map((s) => (s.type === "column" ? s.getQuery() : s.alias))
        .join(", ");
      const invalidFields =
        invalidColumns.length === 1 ?
          `${this.name}.${invalidColumn} is`
        : `${this.name} fields ${invalidColumns.join(", ")} are`;
      const errMessage = `${invalidFields} invalid/disallowed for filtering. Allowed columns: ${allowedCols}`;
      if (
        invalidColumns.every((key) =>
          this.column_names.some((alias) => matchesFilterKey({ key, alias })),
        )
      ) {
        throw new QueryAccessError(errMessage);
      }
      throw errMessage;
    }
  }

  /* TODO: Allow filter funcs */
  // see isComplexFilter above where they are allowed
  // const singleFuncs = FUNCTIONS.filter(f => f.singleColArg);

  const f = pickKeys(filter, filterKeys);
  const q = parseFilterItem({
    filter: f,
    tableAliasRaw: tableAlias?.raw,
    select: allowedSelect,
    allowedColumnNames:
      !tableRules ?
        this.column_names.slice(0)
      : this.parseFieldFilter(tableRules.select?.filterFields ?? tableRules.select?.fields),
  });

  let templates: string[] = q?.condition ? [q.condition] : [];

  if (existsCond) templates.push(existsCond);
  templates = templates.concat(functionConditions);
  templates = templates.concat(computedColConditions);
  templates = templates.concat(complexFilters);

  /*  sorted to ensure duplicate subscription channels are not created due to different condition order */
  return {
    columnsUsed: Array.from(new Set([...(q?.columnsUsed ?? []), ...dependencyColumns])),
    exists: existsConfigs,
    condition: templates.sort().join(" AND \n"),
  };
}
