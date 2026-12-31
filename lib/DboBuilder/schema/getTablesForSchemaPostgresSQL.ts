import { asName, tryCatchV2 } from "prostgles-types";
import type { DBorTx } from "../../Prostgles";
import type { ProstglesInitOptions } from "../../ProstglesTypes";
import { executeSqlWithRollback } from "../../TableConfig/getFutureTableSchema";
import type { TableSchema, TableSchemaColumn } from "../DboBuilderTypes";
import { getFkeys } from "../getFkeys";
import { getDbTypes } from "../runSql/runSqlUtils";
import { getMaterialViews } from "./getMaterialViews";
import { getViewReferenceColumns } from "./getViewReferenceColumns";

export const getSchemaFilter = (schema: ProstglesInitOptions["schemaFilter"] = { public: 1 }) => {
  const schemaNames = Object.keys(schema);
  const isInclusive = Object.values(schema).every((v) => v);
  if (!schemaNames.length) {
    throw "Must specify at least one schema";
  }

  return {
    sql: ` ${isInclusive ? "" : "NOT "}IN (\${schemaNames:csv})`,
    schemaNames,
  };
};

// TODO: Add a onSocketConnect timeout for this query.
//  Reason: this query gets blocked by prostgles.app_triggers from PubSubManager.addTrigger in some cases (pg_dump locks that table)
export async function getTablesForSchemaPostgresSQL(
  { db }: { db: DBorTx },
  {
    schemaFilter,
    ddlWithRollback,
  }: { schemaFilter: ProstglesInitOptions["schemaFilter"]; ddlWithRollback?: string },
) {
  const { sql, schemaNames } = getSchemaFilter(schemaFilter);

  return executeSqlWithRollback(db, async (t) => {
    if (ddlWithRollback) {
      await t.any(ddlWithRollback);
    }

    /**
     * Multiple queries to reduce load on low power machines
     */
    const {
      data: { fkeys },
      duration: fkeysResponseDuration,
    } = await getFkeys(t, { sql, schemaNames });

    const uniqueColsReq = await tryCatchV2(() => {
      return t.any<{
        table_oid: number;
        indisprimary: boolean;
        column_names: string[];
      }>(`
        SELECT ix.indrelid AS table_oid, ix.indisprimary,
          array_agg(a.attname ORDER BY k.ordinality)::text[] AS column_names
        FROM pg_index ix
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_class i ON i.oid = ix.indexrelid
        CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY k(attnum, ordinality)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        /* indclass has one entry per key column on PostgreSQL 10 and later. */
        WHERE t.relkind IN ('r', 'p') AND k.ordinality <= cardinality(ix.indclass)
          AND ix.indisunique AND ix.indisvalid AND ix.indpred IS NULL AND ix.indexprs IS NULL
        GROUP BY ix.indrelid, i.relname, ix.indisprimary
        ORDER BY ix.indrelid, i.relname
      `);
    });

    if (uniqueColsReq.error) {
      throw uniqueColsReq.error;
    }

    const badFkey = fkeys.find((r) => r.fcols.find((fc) => typeof (fc as unknown) !== "string"));
    if (badFkey) {
      throw `Invalid table column schema. Null or empty fcols for ${JSON.stringify(fkeys)}`;
    }

    const getTVColumns = await tryCatchV2(async () => {
      type CatalogColumn = Omit<TableSchemaColumn, "is_pkey">;
      const columnsWithNullProps = await t.manyOrNone<CatalogColumn & { table_oid: number }>(
        `
          SELECT
            table_oid
              , ccc.column_name as name ,
              ccc.data_type, 
              ccc.udt_name, 
              ccc.element_type,
              ccc.element_udt_name,
              col_description(table_oid, ordinal_position) as comment,
              ccc.ordinal_position, 
              ccc.is_nullable = 'YES' as is_nullable,
              ccc.is_updatable,
              ccc.is_generated,
              ccc.has_default,
              ccc.character_maximum_length, 
              ccc.numeric_precision, 
              ccc.numeric_scale,
              ccc.column_default
              , COALESCE(ccc.privileges, '[]'::JSON) as privileges
          FROM (
            SELECT  c.table_schema, c.table_name, c.column_name, c.data_type, c.udt_name
            , e.data_type as element_type
            , e.udt_name as element_udt_name
            , format('%I.%I', c.table_schema, c.table_name)::regclass::oid as table_oid
            --, fc.references
            , c.ordinal_position
            , COALESCE(c.column_default IS NOT NULL OR c.identity_generation = 'ALWAYS', false) as has_default
            , c.column_default
            , c.character_maximum_length
            , c.numeric_precision
            , c.numeric_scale
            , c.is_nullable
            , CASE WHEN c.is_generated = 'ALWAYS' THEN true ELSE false END as is_generated
              /* generated always and view columns cannot be updated */
            , COALESCE(c.is_updatable, 'YES') = 'YES' AND COALESCE(c.is_generated, '') != 'ALWAYS' AND COALESCE(c.identity_generation, '') != 'ALWAYS' as is_updatable
            , cp.privileges
            FROM information_schema.columns c    
            LEFT JOIN information_schema.element_types  e  
                ON ((c.table_catalog, c.table_schema, c.table_name, 'TABLE', c.dtd_identifier)  
                = (e.object_catalog, e.object_schema, e.object_name, e.object_type, e.collection_type_identifier)
            )
            LEFT JOIN (
              SELECT table_schema, table_name, column_name
                , (json_object_agg(privilege_type, true)) as privileges
                FROM information_schema.column_privileges cpp
                WHERE table_schema ${sql}
                GROUP BY table_schema, table_name, column_name
              ) cp
              ON c.table_schema = cp.table_schema AND c.table_name = cp.table_name AND c.column_name = cp.column_name
          ) ccc
          WHERE table_schema ${sql}
          ORDER BY table_oid, ordinal_position
      `,
        { schemaNames },
      );

      const columnsByTableOid: Record<number, CatalogColumn[]> = {};
      for (const { table_oid, ...col } of columnsWithNullProps) {
        (["character_maximum_length", "numeric_precision", "numeric_scale"] as const).forEach(
          (key) => {
            if (col[key] === null || col[key] === undefined) {
              delete col[key];
            }
          },
        );
        columnsByTableOid[table_oid] ??= [];
        columnsByTableOid[table_oid].push(col);
      }
      return columnsByTableOid;
    });
    const columnsByTableOid = getTVColumns.data;
    if (!columnsByTableOid) {
      throw getTVColumns.error ?? "No columns";
    }

    const getViewParentTables = await tryCatchV2(async () => {
      const parent_tables = await t.manyOrNone<{ oid: number; table_names: string[] }>(`
        SELECT cl_r.oid, cl_r.relname as view_name, array_agg(DISTINCT cl_d.relname) AS table_names 
        FROM pg_rewrite AS r 
        JOIN pg_class AS cl_r ON r.ev_class = cl_r.oid 
        JOIN pg_depend AS d ON r.oid = d.objid 
        JOIN pg_class AS cl_d ON d.refobjid = cl_d.oid 
        WHERE cl_d.relkind IN ('r','v') 
        AND cl_d.relname <> cl_r.relname 
        GROUP BY cl_r.oid, cl_r.relname
      `);
      return { parent_tables };
    });
    const getTablesAndViews = await tryCatchV2(async () => {
      const query = `
        SELECT  
          jsonb_build_object(
            'insert', TRUE,
            'select', TRUE,
            'update', TRUE,
            'delete', EXISTS (
              SELECT 1 
              FROM information_schema.role_table_grants rg
              WHERE rg.table_name = t.table_name
              AND rg.privilege_type = 'DELETE'
            )
          ) as privileges
          , t.table_schema as schema
          , t.table_name as name
          , CASE WHEN current_schema() = t.table_schema 
              THEN format('%I', t.table_name) 
              ELSE format('%I.%I', t.table_schema, t.table_name) 
            END as escaped_identifier
          , t.oid
          , t.is_view 
          , CASE WHEN is_view THEN pg_get_viewdef(oid, true) END as view_definition 
          , obj_description(t.oid::regclass) as comment
        FROM ( 
          SELECT table_name
          , table_schema
          , table_type = 'VIEW' as is_view
          , format('%I.%I', table_schema, table_name)::REGCLASS::oid as oid
          FROM information_schema.tables 
          WHERE table_schema ${sql}
        ) t
        --GROUP BY t.table_schema, t.table_name, t.is_view, t.view_definition, t.oid
        ORDER BY schema, name
        `;
      const tablesAndViews: TableSchema[] = (
        await t.any<Omit<TableSchema, "columns" | "parent_tables">>(query, { schemaNames })
      ).map((table) => {
        const visibleColumns = columnsByTableOid[table.oid] ?? [];
        const indexes = uniqueColsReq.data?.filter((index) => index.table_oid === table.oid) ?? [];
        const primaryKey = indexes.find((index) => index.indisprimary)?.column_names ?? [];
        /* Column grants can hide part of a composite key from information_schema. */
        const hasFullKey = primaryKey.every((name) => visibleColumns.some((c) => c.name === name));
        const columns = visibleColumns.map((column) => ({
          ...column,
          is_pkey: hasFullKey && primaryKey.includes(column.name),
        }));
        const uniqueColumnGroups = indexes.map((index) => index.column_names);

        const parent_tables =
          getViewParentTables.data?.parent_tables.find((vr) => vr.oid === table.oid)?.table_names ??
          [];
        const qualifiedNameParts = {
          schema: table.schema,
          name: table.name,
        };
        return { ...table, qualifiedNameParts, columns, parent_tables, uniqueColumnGroups };
      });
      return { tablesAndViews };
    });
    if (!getTablesAndViews.data) {
      throw getTablesAndViews.error ?? "No tablesAndViews";
    }

    const getMaterialViewsReq = await tryCatchV2(async () => {
      const materialViews = await getMaterialViews(t, schemaFilter);
      return { materialViews };
    });
    if (!getMaterialViewsReq.data) {
      throw getMaterialViewsReq.error ?? "No materialViews";
    }

    const getHyperTablesReq = await tryCatchV2(async () => {
      const hyperTables = await getHyperTables(t);
      return { hyperTables };
    });
    if (getHyperTablesReq.error) {
      console.error(getHyperTablesReq.error);
    }

    const tableSchemaList = getTablesAndViews.data.tablesAndViews
      .concat(getMaterialViewsReq.data.materialViews)
      .map((table) => ({
        ...table,
        name: table.escaped_identifier,
        uniqueColumnGroups: table.uniqueColumnGroups ?? [],
      }));
    let viewDbTypes: Awaited<ReturnType<typeof getDbTypes>> | undefined;
    const getViewDbTypes: typeof getDbTypes = async (transaction) =>
      (viewDbTypes ??= await getDbTypes(transaction));
    /* Each view probe must finish its savepoint before the next one begins. */
    for (const table of tableSchemaList) {
      /** This is used to prevent bug of table schema not sent */
      const allowAllIfNoColumns = !table.columns.length ? true : undefined;
      table.privileges.select =
        allowAllIfNoColumns ?? table.columns.some((c) => c.privileges.SELECT);
      table.privileges.insert =
        allowAllIfNoColumns ?? table.columns.some((c) => c.privileges.INSERT);
      table.privileges.update =
        allowAllIfNoColumns ?? table.columns.some((c) => c.privileges.UPDATE);
      table.columns = table.columns.map((c) => {
        const refs = fkeys.filter((fc) => fc.oid === table.oid && fc.cols.includes(c.name));
        if (refs.length)
          c.references = refs.map((_ref) => {
            const ref = { ..._ref };
            /* @ts-ignore */
            delete ref.oid;
            return ref;
          });
        return c;
      });

      /** Get view reference cols (based on parent table) */
      const viewReferenceColumns = await getViewReferenceColumns(
        table,
        tableSchemaList,
        t,
        getViewDbTypes,
      );

      table.columns = table.columns.map((col) => {
        if (!col.has_default) {
          delete col.column_default;
        } else if (
          col.is_pkey ||
          col.udt_name === "uuid" ||
          `${col.column_default}`.startsWith("nextval(")
        ) {
          col.column_default = null;
        }

        const viewFCol = viewReferenceColumns?.find((fc) => fc.name === col.name);
        if (viewFCol) {
          col.references = viewFCol.references;
        }

        return col;
      });
      table.isHyperTable = getHyperTablesReq.data?.hyperTables?.includes(table.name);
    }

    const res = {
      result: tableSchemaList,
      durations: {
        matv: getMaterialViewsReq.duration,
        columns: getTVColumns.duration,
        tablesAndViews: getTablesAndViews.duration,
        fkeys: fkeysResponseDuration,
        getHyperTbls: getHyperTablesReq.duration,
        viewParentTbls: getViewParentTables.duration,
      },
    };

    return res;
  });
}

/**
 * Used to check for Timescale Bug
 */
const getHyperTables = async (db: DBorTx): Promise<string[] | undefined> => {
  const schema = "_timescaledb_catalog";
  const res: {
    exists: boolean;
  } | null = await db.oneOrNone(
    "SELECT EXISTS( \
      SELECT * \
      FROM information_schema.tables \
      WHERE 1 = 1 \
          AND table_schema = ${schema} \
          AND table_name = 'hypertable' \
    );",
    { schema },
  );
  if (res?.exists) {
    const tables: { table_name: string }[] = await db.any(
      "SELECT table_name FROM " + asName(schema) + ".hypertable;",
    );
    return tables.map((t) => t.table_name);
  }
  return undefined;
};
