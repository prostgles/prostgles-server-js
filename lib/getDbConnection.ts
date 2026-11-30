import pgPromise from "pg-promise";
import type { ProstglesInitOptions } from "./ProstglesTypes";
import type { DB, PGP } from "./initProstgles";
import type pg from "pg-promise/typescript/pg-subset";
import { TypeOverrides, type QueryArrayConfig, type QueryConfig, type Submittable } from "pg";
import { isObject } from "prostgles-types";

export type PgQueryInput =
  string | QueryConfig<unknown[]> | QueryArrayConfig<unknown[]> | Submittable;

type GetDbConnectionArgs = Pick<
  ProstglesInitOptions,
  "DEBUG_MODE" | "onQuery" | "dbConnection" | "onNotice" | "onConnectionError"
> & { withQueryContext: (query: PgQueryInput) => PgQueryInput };
export const getDbConnection = function ({
  dbConnection,
  onQuery,
  onConnectionError,
  DEBUG_MODE,
  onNotice,
  withQueryContext,
}: GetDbConnectionArgs): { db: DB; pgp: PGP } {
  const onQueryOrError:
    undefined | ((error: any, ctx: pgPromise.IEventContext<pg.IClient>) => void) =
    !onQuery && !DEBUG_MODE ?
      undefined
    : (error, ctx) => {
        if (onQuery) {
          onQuery(error, ctx);
        } else if (DEBUG_MODE) {
          if (error) {
            console.error(error, ctx);
          } else {
            console.log(ctx);
          }
        }
      };

  const pgp: PGP = pgPromise({
    ...(onQueryOrError && {
      query: (ctx) => onQueryOrError(undefined, ctx),
    }),
    error: (err: Error, ctx) => {
      /* Trailing query context must not move end-of-input errors beyond the original SQL. */
      const query: unknown = ctx.query;
      const queryText: unknown =
        typeof query === "string" ? query
        : isObject(query) ? query.text
        : undefined;
      if (typeof queryText === "string" && "position" in err && typeof err.position === "string") {
        const endPosition = [...queryText].length + 1;
        if (+err.position > endPosition) err.position = String(endPosition);
      }
      if (ctx.cn) {
        onConnectionError?.(err, ctx);
      }
      onQueryOrError?.(err, ctx);
    },
    connect: ({ client, useCount }) => {
      const isFresh = !useCount;
      if (isFresh) {
        client.query = new Proxy(client.query.bind(client), {
          apply: (query, queryClient: unknown, args: [PgQueryInput, ...unknown[]]) => {
            const [queryConfig, ...queryArgs] = args;
            return Reflect.apply(query, queryClient, [withQueryContext(queryConfig), ...queryArgs]);
          },
        });
      }
      if (!onNotice && !DEBUG_MODE) return;
      if (isFresh && !client.listeners("notice").length) {
        client.on("notice", function (msg) {
          if (onNotice) {
            onNotice(msg, msg?.message);
          } else if (DEBUG_MODE) {
            console.log("notice: %j", msg?.message);
          }
        });
      }
      if (isFresh && !client.listeners("error").length) {
        client.on("error", function (msg) {
          if (onNotice) {
            onNotice(msg, msg?.message);
          } else {
            console.log("error: %j", msg?.message);
          }
        });
      }
    },
  });
  // pgp.pg.defaults.max = 70;

  // /* Casts count/sum/max to bigint. Needs rework to remove casting "+count" and other issues; */
  // pgp.pg.types.setTypeParser(20, BigInt);

  /**
   * Prevent timestamp casting to ensure we don't lose the microseconds.
   * This is needed to ensure the filters work as expected for a given row
   * 
  register(1114, parseTimestamp) // timestamp without time zone
  register(1184, parseTimestampTz) // timestamp with time zone
   */
  // pgp.pg.types.setTypeParser(1114, v => v); // timestamp without time zone
  // pgp.pg.types.setTypeParser(1184, v => v); // timestamp with time zone
  // pgp.pg.types.setTypeParser(1182, v => v); // date
  pgp.pg.types.setTypeParser(pgp.pg.types.builtins.TIMESTAMP, (v) => v); // timestamp without time zone
  pgp.pg.types.setTypeParser(pgp.pg.types.builtins.TIMESTAMPTZ, (v) => v); // timestamp with time zone
  pgp.pg.types.setTypeParser(pgp.pg.types.builtins.DATE, (v) => v); // date

  const connection =
    typeof dbConnection === "string" ? { connectionString: dbConnection } : dbConnection;
  const db = pgp({ ...connection, types: connection.types ?? getArrayTypeParsers(pgp) });
  Object.assign(db.$pool, {
    query: () => {
      throw new Error("db.$pool.query() is not supported. Use db.query() instead.");
    },
  });

  return {
    db,
    pgp,
  };
};

/* Preserve PostgreSQL's date/time and decimal strings. pg exposes only scalar OIDs by name. */
const getArrayTypeParsers = (pgp: PGP) => {
  const textArrayOid: number = 1009;
  const arrayOids = { date: 1182, timestamp: 1115, timestamptz: 1185, numeric: 1231 };
  const parseTextArray: (value: string) => unknown = pgp.pg.types.getTypeParser(textArrayOid);
  const types = new TypeOverrides();
  for (const oid of Object.values(arrayOids)) {
    types.setTypeParser(oid, parseTextArray);
  }
  return types;
};
