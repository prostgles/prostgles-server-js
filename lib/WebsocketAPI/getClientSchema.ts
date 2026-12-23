import { isObject, omitKeys, tryCatchV2, type ClientSchema } from "prostgles-types";
import { version } from "../../package.json";
import type { AuthClientRequest } from "../Auth/AuthTypes";
import type { Prostgles } from "../Prostgles";
import type { PermissionScope, PublishParser } from "../PublishParser/PublishParser";
import { clientCanRunSqlRequest } from "../runClientRequest";
import { getJobControlBinding } from "../Jobs/getJobControlBinding";
import { getClientJoins } from "../DboBuilder/joins/getClientJoins";

export async function getClientSchema(
  this: Prostgles,
  clientReq: AuthClientRequest,
  scope: PermissionScope | undefined,
) {
  this.checkNotDestroyed();
  const result = await tryCatchV2(async () => {
    const clientInfo =
      clientReq.socket ?
        { type: "socket" as const, ...clientReq }
      : { type: "http" as const, ...clientReq };

    const userData = await this.authHandler.getSidAndUserFromRequest(clientInfo);
    if (userData === "new-session-redirect") {
      throw "new-session-redirect";
    }
    const { publishParser } = this;
    const { dboBuilder } = this;
    let fullSchema: Awaited<ReturnType<PublishParser["getSchemaFromPublish"]>> | undefined;
    let publishValidationError;

    try {
      if (!publishParser) throw "publishParser undefined";
      fullSchema = await publishParser.getSchemaFromPublish(
        {
          ...clientInfo,
          userData,
        },
        scope,
      );
    } catch (e) {
      publishValidationError = e;
      console.error(`\nProstgles Publish validation failed (after socket connected):\n    ->`, e);
    }
    const rawSQL =
      (!scope || !!scope.allowSql) && (await clientCanRunSqlRequest.call(this, clientInfo)).allowed;

    const tablesWithSelectRules = new Set(
      fullSchema?.tables.filter((t) => t.publishInfo.select).map((t) => t.name) ?? [],
    );
    const { tables: rawTables = [] } = fullSchema ?? {};
    const { tableSchemaErrors = {} } = fullSchema ?? {};
    const { modifyClientSchema, modifyClientFunctionSchema } = this.opts;
    const tables = await (() => {
      if (!modifyClientSchema) return rawTables;
      const resolvedAuditConfig = this.resolvedAuditConfig;
      return Promise.all(
        rawTables.map(async (table) =>
          modifyClientSchema(
            table,
            dboBuilder.dboMap.get(table.name)?.config,
            userData,
            resolvedAuditConfig,
          ),
        ),
      );
    })();

    const joins = getClientJoins(dboBuilder, tablesWithSelectRules);
    const joinTables2: string[][] = [];
    if (dboBuilder.joins.length || dboBuilder.computedJoins.length) {
      const _joinTables2 = dboBuilder
        .getAllJoinPaths()
        .filter((jp) => [jp.t1, jp.t2].every((t) => tablesWithSelectRules.has(t)))
        .map((jp) => [jp.t1, jp.t2].sort())
        .concat(joins.map((join) => [...join.tables].sort()));
      _joinTables2.map((jt) => {
        if (!joinTables2.some(([left, right]) => left === jt[0] && right === jt[1])) {
          joinTables2.push(jt);
        }
      });
    }

    const { methods } = (await publishParser?.getAllowedFunctions(clientInfo, userData)) ?? {};

    const methodSchema: ClientSchema["methods"] =
      !methods ?
        []
      : Array.from(methods.entries())
          .map(([name, method]) => {
            return {
              name,
              ...omitKeys(method, ["run", "jobControl"]),
              ...(method.jobControl && {
                jobControl: getJobControlBinding(this.opts.jobs, method),
              }),
            };
          })
          .sort((a, b) => {
            const aName = isObject(a) ? a.name : a;
            const bName = isObject(b) ? b.name : b;
            return aName.localeCompare(bName);
          });
    const methodsWithMetadata =
      modifyClientFunctionSchema ?
        await Promise.all(
          methodSchema.map((method) => modifyClientFunctionSchema(method, userData)),
        )
      : methodSchema;

    const authInfo = await this.authHandler.getClientAuth(clientReq);
    if (authInfo === "new-session-redirect") {
      throw "new-session-redirect";
    }

    const clientSchema: ClientSchema = {
      methods: methodsWithMetadata,
      tableSchema: tables,
      rawSQL,
      joinTables: joinTables2,
      joins,
      tableSchemaErrors,
      auth: authInfo.auth,
      version,
      err: publishValidationError ? "Server Error: User publish validation failed." : undefined,
    };

    return {
      publishValidationError,
      clientSchema,
      userData,
    };
  });
  const sid = this.authHandler.getSIDNoError(clientReq);
  await this.opts.onLog?.({
    type: "connect.getClientSchema",
    duration: result.duration,
    sid,
    socketId: clientReq.socket?.id,
    error: result.error || result.data?.publishValidationError,
  });
  if (result.hasError) throw result.error;
  return result.data.clientSchema;
}
