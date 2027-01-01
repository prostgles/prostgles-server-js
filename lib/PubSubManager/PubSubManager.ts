/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Stefan L. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type {
  DBHandlerServerInternal,
  DboBuilder,
  LocalParams,
  ClientSocketWithCachedData,
} from "../DboBuilder/DboBuilder";
import type { PostgresNotifListenManager } from "../PostgresNotifListenManager";
import type { DB } from "../Prostgles";
import { addSync } from "./addSync";
import { addTrigger, type AddTriggerParams } from "./addTrigger";
import { deleteApp, deleteOrphanedTriggers } from "./deleteOrphanedTriggers";
import { initPubSubManager, registerApp } from "./init/initPubSubManager";
import { initialiseEventTriggers } from "./initialiseEventTriggers";
import { refreshTriggers } from "./refreshTriggers";

import type {
  AnyObject,
  EqualityFilter,
  FieldFilter,
  ReplicationProtocol,
  SelectParams,
  TableSchema,
} from "prostgles-types";
import { CHANNELS, getSerialisableError, type SubscribeOptions } from "prostgles-types";

import { find, pickKeys } from "prostgles-types";
import type { OnData } from "../DboBuilder/ViewHandler/subscribe";
import { matchesLocalFuncs } from "../DboBuilder/ViewHandler/subscribe";
import type { EventTypes } from "../Logging";
import type { ParsedTableRule } from "../PublishParser/PublishParser";
import { syncData } from "./SyncReplication/syncData";
import { addSub } from "./addSub";
import { notifListener } from "./notifListener";
import { log } from "./PubSubManagerUtils";
import { pushSubData } from "./pushSubData";
import type { SyncTableInfo, WAL } from "prostgles-types/dist/WAL";

export type BasicCallback = (err?: any, res?: any) => void;

export type SyncParams = AddTriggerParams & {
  socket_id: string;
  sid: string | undefined;
  channel_name: string;
  table_rules: ParsedTableRule;
  synced_field: string;
  id_fields: string[];
  batch_size: number;
  filter: EqualityFilter<AnyObject>;
  params: {
    select: FieldFilter;
  };
  wal?: WAL;
  throttle?: number;
  lr?: AnyObject;
  is_syncing: boolean;
  syncQueue?: Promise<void>;
  handlers: ReturnType<(typeof ReplicationProtocol)["getServerHandlers"]>;
  localParams: LocalParams;
};

export type AddSyncParams = SyncTableInfo & {
  socket: ClientSocketWithCachedData;
  table_info: TableSchema;
  table_rules: ParsedTableRule;
  allow_delete?: boolean;
  filter: object;
  params: {
    select: FieldFilter;
  };
  rawSelect: FieldFilter;
  initialData: {
    data: AnyObject[];
    isSynced: boolean;
  };
  condition: string;
  throttle?: number;
  localParams: LocalParams;
};

export type ViewSubscriptionOptions = (
  | {
      type: "view";
      viewName: string;
      definition: string;
    }
  | {
      type: "table";
      viewName?: undefined;
      definition?: undefined;
    }
) & {
  relatedTables: (Pick<AddTriggerParams, "condition" | "tracked_columns"> & {
    tableName: string;
    tableNameEscaped: string;
  })[];
};

export type SubscriptionParams = {
  socket_id?: string;
  channel_name: string;

  /**
   * If this is a view then all related tables will be added triggers
   * */
  viewOptions?: ViewSubscriptionOptions;
  parentSubParams: Omit<SubscriptionParams, "parentSubParams"> | undefined;

  table_info: TableSchema;

  /* Used as input */
  table_rules?: ParsedTableRule;
  filter: object;
  selectParams: SelectParams;
  subscribeOptions: SubscribeOptions;

  onData?: OnData;
  socket: ClientSocketWithCachedData | undefined;
  localParams?: LocalParams;

  lastPushed: number;
  /**
   * Prevent out of order pushes
   */
  pushRequestedVersion: number;
  isPushing?: boolean;
  reRun?: boolean;
  is_throttling?: any;
  is_ready?: boolean;
};

export type Subscription = Pick<
  SubscriptionParams,
  | "selectParams"
  | "subscribeOptions"
  | "is_throttling"
  | "lastPushed"
  | "pushRequestedVersion"
  | "isPushing"
  | "reRun"
  | "channel_name"
  | "is_ready"
  | "onData"
  | "socket"
  | "socket_id"
  | "table_info"
  | "filter"
  | "table_rules"
  | "localParams"
> & {
  triggers: AddTriggerParams[];
};

export type TableTriggerInfo = {
  table_condition_id: number;
  condition: string;
  hash: string;
  columnInfo: {
    join_condition: string;
    tracked_columns: Record<string, number>;
  } | null;
};

export type PubSubManagerTriggers = Map<string, Map<number, TableTriggerInfo>>;

/**
 * Used to facilitate table subscribe and sync
 */
export class PubSubManager {
  public static create = async (dboBuilder: DboBuilder) => {
    const instance = new PubSubManager(dboBuilder);
    try {
      return await initPubSubManager.call(instance);
    } catch (error) {
      await instance.destroy().catch((cleanupError) => {
        console.error("Failed to clean up PubSubManager", cleanupError);
      });
      throw error;
    }
  };

  appInfoWasInserted = false;
  get appId() {
    return this.dboBuilder.prostgles.appId;
  }
  get db(): DB {
    return this.dboBuilder.db;
  }
  get dbo(): DBHandlerServerInternal {
    return this.dboBuilder.dbo;
  }

  dboBuilder: DboBuilder;

  /**
   * Triggers used for sync/sub that reflect prostgles.app_triggers.
   * Updated through refreshTriggers()
   */
  _triggers: PubSubManagerTriggers = new Map();
  sockets: Map<string, ClientSocketWithCachedData> = new Map();

  subs: Subscription[] = [];
  syncs: SyncParams[] = [];
  readonly socketChannelPrefix = CHANNELS._preffix;
  postgresNotifListenManager?: PostgresNotifListenManager;

  private constructor(dboBuilder: DboBuilder) {
    this.dboBuilder = dboBuilder;

    void this._log({
      type: "syncOrSub",
      command: "postgresNotifListenManager.create",
      duration: 0,
      connectedSocketIds: this.connectedSocketIds,
      triggers: this._triggers,
    });
    log("Created PubSubManager");
  }
  appCheckFrequencyMS = 10 * 1000;
  stopDataNotificationPolling: (() => Promise<void>) | undefined;

  destroyed = false;
  destroy = async () => {
    this.destroyed = true;
    clearTimeout(this.deletingOrphanedTriggers?.timeout);
    this.deletingOrphanedTriggers = undefined;
    await this.stopDataNotificationPolling?.();
    await this.triggerCleanup;
    await Promise.allSettled(this.pendingTriggerRegistrations);
    await this.postgresNotifListenManager?.destroy();
    if (this.appInfoWasInserted) {
      /* Schema setup can reject deferred application queries. */
      await deleteApp({ db: this.dboBuilder.prostgles.dbForSchema ?? this.db, appId: this.appId });
    }
    await this._log({
      type: "syncOrSub",
      command: "postgresNotifListenManager.destroy",
      duration: 0,
      connectedSocketIds: this.connectedSocketIds,
      triggers: this._triggers,
    });
  };

  getIsDestroyed = () => {
    if (this.destroyed) {
      console.trace("Could not start destroyed instance");
      return false;
    }
    return true;
  };

  initialiseEventTriggers = initialiseEventTriggers.bind(this);

  getClientSubs({
    channel_name,
    onData,
    socket_id,
  }: Pick<Subscription, "onData" | "socket_id" | "channel_name">): Subscription[] {
    return this.subs.filter((s) => {
      return (
        s.channel_name === channel_name &&
        (matchesLocalFuncs(onData, s.onData) || (socket_id && s.socket_id === socket_id))
      );
    });
  }

  getTriggerSubs(table_name: string, condition: string): Subscription[] {
    const subs = this.subs.filter((s) => find(s.triggers, { table_name, condition }));
    return subs;
  }

  removeSubscription = (
    channelName: string,
    subInfo: { type: "local"; onData: OnData } | { type: "ws"; socket: ClientSocketWithCachedData },
  ) => {
    const matchingSubIdx = this.subs.findIndex(
      (s) =>
        s.channel_name === channelName &&
        (subInfo.type === "local" ?
          subInfo.onData === s.onData
        : subInfo.socket.id === s.socket?.id),
    );
    const matchingSub = this.subs[matchingSubIdx];
    if (matchingSub) {
      this.subs.splice(matchingSubIdx, 1);
      // These are tables to recheck, not a snapshot of which triggers can be deleted.
      this.deleteOrphanedTriggers(
        new Set(matchingSub.triggers.map((trigger) => trigger.table_name)),
      );
    } else {
      console.error("Could not unsubscribe. Subscription might not have initialised yet", {
        channelName,
      });
    }
  };

  getSyncs(table_name: string, condition: string) {
    return this.syncs.filter(
      (s: SyncParams) => s.table_name === table_name && s.condition === condition,
    );
  }

  notifListener = notifListener.bind(this);

  getTriggerInfo = (tableName: string) => {
    const tableTriggers = this._triggers.get(tableName);
    if (!tableTriggers) return undefined;
    const tableTriggerConditions = Array.from(tableTriggers.values()).map((triggerInfo, idx) => ({
      // idx,
      ...triggerInfo,
      subs: this.getTriggerSubs(tableName, triggerInfo.condition),
      syncs: this.getSyncs(tableName, triggerInfo.condition),
    }));
    return tableTriggerConditions;
  };
  getSubData = async (sub: Subscription) => {
    const {
      table_info,
      filter,
      selectParams: params,
      table_rules,
      localParams,
      socket,
      onData,
    } = sub; //, subOne = false
    const { name: table_name } = table_info;
    const tableHandler = this.dboBuilder.dboMap.get(table_name);
    if (!onData && !socket) {
      throw new Error("Subscription must have either localFuncs or socket");
    }
    if (!tableHandler?.find) {
      throw new Error(`this.dbo.${table_name}.find undefined`);
    }

    try {
      const data = (await tableHandler.find(
        filter,
        params,
        undefined,
        table_rules,
        localParams,
      )) as AnyObject[];
      return { data };
    } catch (err) {
      return { err: getSerialisableError(err) || "Unknown error fetching subscription data" };
    }
  };

  pushSubData = pushSubData.bind(this);

  upsertSocket(socket: ClientSocketWithCachedData | undefined) {
    if (socket && !this.sockets.get(socket.id)) {
      this.sockets.set(socket.id, socket);
      socket.on("disconnect", () => {
        this.subs = this.subs.filter((s) => {
          return !(s.socket && s.socket.id === socket.id);
        });

        this.syncs = this.syncs.filter((s) => {
          return !(s.socket_id && s.socket_id === socket.id);
        });

        this.sockets.delete(socket.id);

        void this._log({
          type: "sync",
          command: "upsertSocket.disconnect",
          tableName: "",
          channelName: "*",
          duration: 0,
          sid: this.dboBuilder.prostgles.authHandler.getSIDNoError({ socket }),
          socketId: socket.id,
          connectedSocketIds: this.connectedSocketIds,
          remainingSubs: JSON.stringify(
            this.subs.map((s) => ({
              tableName: s.table_info.name,
              triggers: s.triggers,
            })),
          ),
          remainingSyncs: JSON.stringify(
            this.syncs.map((s) => pickKeys(s, ["table_name", "condition"])),
          ),
          syncParams: {} as SyncParams,
        });

        return "ok";
      });
    }
  }

  get connectedSocketIds() {
    return this.dboBuilder.prostgles.connectedSockets.map((s) => s.id);
  }
  _log = (params: EventTypes.Sync | EventTypes.SyncOrSub) => {
    return this.dboBuilder.prostgles.opts.onLog?.({
      ...params,
      connectedSocketIds: this.connectedSocketIds,
    });
  };

  syncTimeout?: ReturnType<typeof setTimeout>;
  syncData = syncData.bind(this);

  addSync = (...args: Parameters<typeof addSync>) =>
    this.registerTriggers(() => addSync.apply(this, args));

  addSub = (...args: Parameters<typeof addSub>) =>
    this.registerTriggers(() => addSub.apply(this, args));

  getActiveListeners = (): AddTriggerParams[] => [
    ...this.syncs,
    ...this.subs.flatMap((sub) => sub.triggers),
  ];

  restoreRegistrations = async () => {
    /* A peer may have removed all or part of our registrations while PostgreSQL was unreachable. */
    await registerApp(this);
    await this.initialiseEventTriggers();
    await Promise.allSettled(this.pendingTriggerRegistrations);
    await this.registerTriggers(async () => {
      for (const trigger of this.getActiveListeners()) {
        await this.addTrigger(trigger, { socket: undefined, refresh: false });
      }
      await this.refreshTriggers();
    });
  };

  /**
   * Sync triggers with database
   *  */
  private triggerRefresh: Promise<void> = Promise.resolve();
  refreshTriggers = () => {
    // Apply database snapshots in order, including after a previous refresh failed.
    const refresh = () => refreshTriggers.call(this);
    this.triggerRefresh = this.triggerRefresh.then(refresh, refresh);
    return this.triggerRefresh;
  };

  /** Throttle trigger deletes */
  private triggerCleanup: Promise<void> = Promise.resolve();
  private pendingTriggerRegistrations = new Set<Promise<unknown>>();
  deletingOrphanedTriggers:
    | {
        tableNames: Set<string>;
        timeout: NodeJS.Timeout;
      }
    | undefined;
  deleteOrphanedTriggers = (latestTableNames: Set<string>) => {
    if (this.destroyed) {
      return;
    }
    this.deletingOrphanedTriggers ??= {
      tableNames: latestTableNames,
      timeout: setTimeout(() => {
        const pendingDeletion = this.deletingOrphanedTriggers;
        if (!pendingDeletion) return;
        const tableNames = pendingDeletion.tableNames;
        this.deletingOrphanedTriggers = undefined;
        // Finish existing registrations before cleanup; new ones wait for this cleanup.
        this.triggerCleanup = Promise.allSettled([
          this.triggerCleanup,
          ...this.pendingTriggerRegistrations,
        ]).then(() => deleteOrphanedTriggers.call(this, Array.from(tableNames)));
      }, 1000),
    };

    latestTableNames.forEach((latestTableName) => {
      this.deletingOrphanedTriggers?.tableNames.add(latestTableName);
    });
  };

  private registerTriggers = <T>(register: () => Promise<T>): Promise<T> => {
    if (this.destroyed) {
      return Promise.reject(new Error("PubSubManager is destroyed"));
    }
    const result = this.triggerCleanup.then(register);
    this.pendingTriggerRegistrations.add(result);
    const settled = () => {
      this.pendingTriggerRegistrations.delete(result);
    };
    void result.then(settled, settled);
    return result;
  };

  addingTrigger: any;
  addTriggerPool?: Record<string, string[]> = undefined;
  addTrigger = addTrigger.bind(this);
}
