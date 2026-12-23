import { getObjectEntries, includes, SQL_COMMAND_TABLE_METHODS, type JSONB } from "prostgles-types";
import { getClientRequestIPsInfo } from "../Auth/AuthHandler";
import type { AuthClientRequest, AuthResultWithSID, SessionUser } from "../Auth/AuthTypes";
import { getAuditTableRules } from "../Audit/getAuditTableRules";
import type { DBHandlerServer } from "../DBSchemaBuilder/DBSchemaBuilder";
import type { TableSchema } from "../DboBuilder/DboBuilderTypes";
import { QueryAccessError } from "../DboBuilder/QueryAccessError";
import type { DB, DBHandlerServerInternal, Prostgles } from "../Prostgles";
import { getClientHandlers } from "../WebsocketAPI/getClientHandlers";
import { applyScopeToTableRules } from "./applyScopeToTableRules";
import { applyTableConfigPublishRestrictions } from "./applyTableConfigPublishRestrictions";
import type {
  RestrictedFunctionContext,
  ServerFunctionDefinition,
  UnrestrictedFunctionContext,
} from "./defineServerFunction";
import { getFileTableRules } from "./getFileTableRules";
import { getFileDerivedTableRules } from "./getFileDerivedTableRules";
import { getFileDerivedTables, type FileDerivedTable } from "./getFileDerivedTables";
import { getPublishedObjectFromResult } from "./getPublishedObjectFromResult";
import { getSchemaFromPublish } from "./getSchemaFromPublish";
import { getParsedPublishTable } from "./getParsedPublishTable";
import type {
  DboTable,
  DboTableCommand,
  ParsedTableRule,
  Publish,
  PublishParams,
} from "./publishTypesAndUtils";
import {
  isPublishProfiles,
  parsePublishTableRule,
  type PermissionScope,
  type PublishObject,
} from "./publishTypesAndUtils";
import { validatePublishProfiles } from "./validatePublishProfiles";
import { randomUUID } from "node:crypto";
import { createExecutionContext } from "../ExecutionContext";
import { getFunctionRelatedRecords } from "./getFunctionRelatedRecords";

export class PublishParser {
  parsedPublish: ReturnType<typeof getParsedPublish>;
  publishRawSQL?: any;
  dbo: DBHandlerServerInternal;
  /** Schema generation must use the same metadata snapshot as these handlers. */
  readonly tablesOrViews: TableSchema[];
  readonly fileDerivedTables: FileDerivedTable[];
  db: DB;
  prostgles: Prostgles;

  constructor(prostgles: Prostgles) {
    this.prostgles = prostgles;
    const { publish } = prostgles.opts;

    // eslint-disable-next-line @typescript-eslint/unbound-method
    this.publishRawSQL = prostgles.opts.publishRawSQL;
    const { dbo, db } = prostgles;
    if (!dbo || !db) {
      throw "INTERNAL ERROR: dbo and/or db missing";
    }
    this.dbo = dbo;
    this.db = db;
    this.tablesOrViews = prostgles.dboBuilder.tablesOrViews ?? [];
    this.fileDerivedTables = getFileDerivedTables(prostgles);
    this.parsedPublish = getParsedPublish(publish, this);
  }

  async getPublishParams(
    clientReq: AuthClientRequest,
    clientInfo: AuthResultWithSID | undefined,
  ): Promise<PublishParams> {
    this.prostgles.checkNotDestroyed();
    const sessionUser =
      clientInfo ?? (await this.prostgles.authHandler.getSidAndUserFromRequest(clientReq));
    if (sessionUser === "new-session-redirect") {
      throw "new-session-redirect";
    }
    this.prostgles.checkNotDestroyed();
    return {
      ...sessionUser,
      dbo: this.dbo as DBHandlerServer,
      db: this.db,
      sql: this.prostgles.dboBuilder.sql,
      clientReq,
      clientInfo: getClientRequestIPsInfo(clientReq),
      tables: this.prostgles.dboBuilder.tables,
      getClientDBHandlers: (scope: PermissionScope | undefined) =>
        getClientHandlers(this.prostgles, clientReq, scope),
    };
  }

  async getAllowedFunctions(clientReq: AuthClientRequest, userData: AuthResultWithSID | undefined) {
    const publishParams = await this.getPublishParams(clientReq, userData);
    const functionGroups = this.prostgles.opts.functions;
    if (!functionGroups || !publishParams.user) {
      return;
    }
    const { findUser } = this.prostgles.opts.auth ?? {};
    if (!findUser) {
      throw new Error(
        "findUser function is missing in auth config. It is required for functions to work.",
      );
    }
    const user = publishParams.user;
    const userId = user.id;
    if (!userId || typeof userId !== "string") {
      throw "User ID is missing or invalid";
    }
    const allowedFunctionsMap = new Map<string, PublishedFunction>();

    for (const group of Object.values(functionGroups)) {
      const matchingUser = await findUser(
        {
          $and: [group.userFilter, { id: userId }],
        },
        publishParams.dbo,
      );
      if (!matchingUser) continue;

      for (const [name, method] of Object.entries(group.functions)) {
        const existingMethod = allowedFunctionsMap.get(name);
        if (existingMethod) {
          throw `Duplicate function name detected: ${name}. Function names must be unique across all groups.`;
        }

        const runWithContext: PublishedFunction["run"] = async (args, inputFields) => {
          this.prostgles.checkNotDestroyed();
          const ctx = await (async () => {
            if (method.unrestrictedDbAccess) {
              const unrestrictedCtx: UnrestrictedFunctionContext<void, SessionUser, unknown> = {
                ...publishParams,
                user,
                context: this.prostgles.context,
                jobs: this.prostgles.jobs.api,
              };
              return unrestrictedCtx;
            }
            const { clientDb, withClientDbTx } = await publishParams.getClientDBHandlers(undefined);
            const { clientInfo, clientReq, tables } = publishParams;
            const restrictedCtx: RestrictedFunctionContext<void, SessionUser, unknown> = {
              dbo: clientDb,
              withClientDbTx,
              user,
              clientInfo,
              clientReq,
              tables,
              context: this.prostgles.context,
              jobs: this.prostgles.jobs.api,
            };
            return restrictedCtx;
          })();

          this.prostgles.checkNotDestroyed();
          const parent = createExecutionContext(this.prostgles.getExecution(), user);
          const relatedRecords = getFunctionRelatedRecords(inputFields, args);
          return this.prostgles
            .runFunctionExecution(
              {
                ...parent,
                user,
                clientReq,
                invocations: [
                  ...parent.invocations,
                  {
                    type: "function",
                    id: randomUUID(),
                    functionName: name,
                    runAs: method.unrestrictedDbAccess ? null : user.id,
                    relatedRecords,
                  },
                ],
              },
              () => method.run(args, ctx),
            )
            .catch(async (error: unknown) => {
              await this.prostgles.logExecutionError("function", name, error);
              throw error;
            });
        };
        allowedFunctionsMap.set(name, { ...method, run: runWithContext });
      }
    }
    return { methods: allowedFunctionsMap, publishParams };
  }

  /**
   * Parses the first level of publish. (If false then nothing if * then all tables and views)
   */
  async getPublishObjectForUser(
    clientReq: AuthClientRequest,
    clientInfo: AuthResultWithSID | undefined,
  ): Promise<PublishObject | undefined> {
    const publishParams = await this.getPublishParams(clientReq, clientInfo);

    const parsedPublish = await applyParamsIfFunc(this.parsedPublish, publishParams);

    const publishResult = (() => {
      if (!isPublishProfiles(parsedPublish)) {
        return parsedPublish;
      }

      const { user } = publishParams;
      if (!user) return;
      return parsedPublish.find(({ userTypes }) => userTypes.includes(user.type))?.publish;
    })();

    if (!publishResult) return;

    return getPublishedObjectFromResult(publishResult, this, publishParams);
  }

  async getValidatedRequestRuleWusr(
    { tableName, command, clientReq }: DboTableCommand,
    scope: PermissionScope | undefined,
  ): Promise<ParsedTableRule> {
    const clientInfo =
      clientReq && (await this.prostgles.authHandler.getSidAndUserFromRequest(clientReq));
    if (clientInfo === "new-session-redirect") {
      throw "new-session-redirect";
    }
    const rules = await this.getParsedTableRule({ tableName, clientReq, scope, clientInfo });
    this.validateRequestRule({ tableName, command, clientReq }, rules, scope);
    return rules;
  }

  async getParsedTableRule({
    tableName,
    clientReq,
    clientInfo,
    scope,
  }: Omit<TableRequest, "resolvedPublishObject">): Promise<ParsedTableRule> {
    if (!tableName) throw "tableName missing";

    /* Must be local request -> allow everything */
    if (!clientReq) {
      return {
        select: { fields: "*", filterFields: "*", orderByFields: "*" },
        insert: { returningFields: "*", fields: "*" },
        update: { fields: "*", returningFields: "*", filterFields: "*" },
        delete: { returningFields: "*", filterFields: "*" },
      };
    }

    /* Must be from socket. Must have a publish */
    if (!this.parsedPublish) throw "publish is missing";

    const tableErrors = clientReq.socket?.prostgles?.get(this.prostgles.appId)?.tableSchemaErrors[
      tableName
    ];
    /* Get any publish errors for socket */
    Object.values(tableErrors ?? {}).forEach((errorInfo) => {
      throw errorInfo.error;
    });

    const tableRule = await this.getTableRules({
      tableName,
      clientReq,
      clientInfo,
      scope,
      resolvedPublishObject: undefined,
    });

    if (!tableRule) {
      throw new QueryAccessError("Invalid or disallowed table: " + tableName);
    }
    return tableRule;
  }

  validateRequestRule(
    { tableName, command }: DboTableCommand,
    tableRule: ParsedTableRule,
    scope: PermissionScope | undefined,
  ) {
    if (!command || !tableName) {
      throw "command OR tableName are missing";
    }

    const [rule] =
      getObjectEntries(SQL_COMMAND_TABLE_METHODS).find(([_, methods]) =>
        includes(methods, command),
      ) ?? [];
    if (!rule) {
      throw "Invalid command: " + command;
    }

    if (
      (command === "sync" || command === "subscribe" || command === "subscribeOne") &&
      tableRule.select?.disableMethods?.[command === "sync" ? "sync" : "subscribe"]
    ) {
      throw new Error(`Invalid or disallowed command: ${tableName}.${command}`);
    }

    if (scope) {
      if (scope.allowSql) {
        // Allow all commands
      } else {
        const tableScope = scope.tables;
        const tableScopeCommands = tableScope?.[tableName];
        const methodAllowedInScope =
          tableScopeCommands &&
          (rule === "schema" ?
            getObjectEntries(tableScopeCommands).some(([_, value]) => {
              return value;
            })
          : tableScopeCommands[rule]);
        if (!methodAllowedInScope) {
          throw new QueryAccessError(
            `Invalid or disallowed command: ${tableName}.${command}. The PermissionsScope does not allow this command.`,
          );
        }
      }
    }

    if (command === "upsert") {
      if (!tableRule.update || !tableRule.insert) {
        throw {
          stack: ["getValidatedRequestRule()"],
          message: `Invalid or disallowed command: upsert`,
        };
      }
    }

    const isAllowed =
      rule === "schema" ? getObjectEntries(tableRule).some(([_, value]) => value) : tableRule[rule];
    if (!isAllowed) {
      throw new QueryAccessError(`Invalid or disallowed command: ${tableName}.${command}`);
    }
  }

  async getTableRules({
    resolvedPublishObject: overriddenPublish,
    scope,
    clientInfo,
    clientReq,
    tableName,
  }: TableRequest): Promise<ParsedTableRule | undefined> {
    const tableHandler = this.dbo[tableName];
    if (!tableHandler) {
      throw "INTERNAL ERROR: table handler not found for " + tableName;
    }
    const audit = this.prostgles.resolvedAuditConfig;
    const isAuditTable = audit?.tableName === tableName;
    const derivedTable = this.fileDerivedTables.find((table) => table.tableName === tableName);
    const resolvedPublishObject =
      overriddenPublish ??
      ((isAuditTable || derivedTable || tableHandler.is_media) && clientReq ?
        await this.getPublishObjectForUser(clientReq, clientInfo)
      : undefined);
    const publishRulesExcludingInferredTables = await this.getParsedPublishTable({
      clientReq,
      tableName,
      clientInfo,
      resolvedPublishObject,
      isInferred: false,
    });
    let tableRules = publishRulesExcludingInferredTables;
    if (audit && isAuditTable) {
      tableRules = await getAuditTableRules.bind(this)(
        audit,
        publishRulesExcludingInferredTables,
        clientReq,
        clientInfo,
        scope,
        resolvedPublishObject,
      );
    } else if (derivedTable) {
      tableRules = await getFileDerivedTableRules.bind(this)(
        derivedTable,
        publishRulesExcludingInferredTables,
        clientReq,
        clientInfo,
        scope,
        resolvedPublishObject,
      );
    } else if (tableHandler.is_media) {
      const { rules: fileTableRules } = await getFileTableRules.bind(this)(
        tableName,
        publishRulesExcludingInferredTables,
        clientReq,
        clientInfo,
        scope,
        resolvedPublishObject,
      );
      tableRules = fileTableRules;
    }

    const parsedTableRules = applyTableConfigPublishRestrictions(
      tableHandler,
      parsePublishTableRule(tableRules),
    );

    return applyScopeToTableRules(tableName, tableHandler, parsedTableRules, scope);
  }

  getParsedPublishTable = getParsedPublishTable.bind(this);

  /* Prepares schema for client. Only allowed views and commands will be present */
  getSchemaFromPublish = getSchemaFromPublish.bind(this);
}

const getParsedPublish = (publish: Publish | undefined, parser: PublishParser) => {
  if (!publish) return;
  return (
    isPublishProfiles(publish) ? validatePublishProfiles(publish)
    : typeof publish === "function" ? publish
    : getPublishedObjectFromResult(publish, parser, undefined)
  );
};

export type TableRequest = DboTable & {
  clientInfo: AuthResultWithSID | undefined;
  scope: PermissionScope | undefined;
  resolvedPublishObject: PublishObject | undefined;
};

export * from "./publishTypesAndUtils";

type FunctionWithArguments = (...args: any) => any;
function applyParamsIfFunc<T>(
  maybeFunc: T,
  ...params: any
): T extends FunctionWithArguments ? ReturnType<T> : T {
  if (
    maybeFunc !== null &&
    maybeFunc !== undefined &&
    //@ts-ignore
    (typeof maybeFunc === "function" || typeof maybeFunc.then === "function")
  ) {
    return (maybeFunc as FunctionWithArguments)(...params);
  }

  //@ts-ignore
  return maybeFunc;
}

type PublishedFunction = Omit<ServerFunctionDefinition, "run"> & {
  run: (
    args: Record<string, unknown> | undefined,
    validatedFields: JSONB.ObjectType["type"] | undefined,
  ) => Promise<unknown>;
};
