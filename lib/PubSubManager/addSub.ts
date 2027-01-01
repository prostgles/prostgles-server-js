import { createHash } from "node:crypto";
import type { SubscribeParams, SubscriptionChannels } from "prostgles-types";
import type { VoidFunction } from "../SchemaWatch/SchemaWatch";
import { tout } from "./init/initPubSubManager";
import type {
  BasicCallback,
  PubSubManager,
  Subscription,
  SubscriptionParams,
} from "./PubSubManager";
import { parseCondition } from "./PubSubManagerUtils";
import type { AddTriggerParams } from "./addTrigger";

export type AddSubscriptionParams = SubscriptionParams &
  Pick<AddTriggerParams, "condition" | "tracked_columns"> & {
    requestedParams: SubscribeParams;
  };

type AddSubResult = SubscriptionChannels & {
  sendFirstData: VoidFunction | undefined;
};

/* Must return a channel for socket */
/* The distinct list of {table_name, condition} must have a corresponding trigger in the database */
export async function addSub(
  this: PubSubManager,
  subscriptionParams: Omit<AddSubscriptionParams, "channel_name" | "parentSubParams">,
): Promise<AddSubResult> {
  const {
    socket,
    onData,
    table_rules,
    filter = {},
    selectParams = {},
    requestedParams,
    condition = "",
    viewOptions,
    table_info,
    subscribeOptions,
    tracked_columns,
    localParams,
  } = subscriptionParams;
  const table_name = table_info.name;

  if (!socket && !onData) {
    throw "socket AND func missing";
  }
  if (socket && onData) {
    throw "addSub: cannot have socket AND func";
  }

  const serializedParams = `${JSON.stringify(filter)}.${JSON.stringify(requestedParams)}`;
  const channelParams =
    serializedParams.length > 64 ?
      createHash("sha256").update(serializedParams).digest("hex")
    : serializedParams;
  const channel_name = `${this.socketChannelPrefix}.${table_name}.${channelParams}.m.sub`;
  const triggers: AddTriggerParams[] = (viewOptions?.relatedTables ?? []).map((related) => ({
    table_name: related.tableName,
    condition: parseCondition(related.condition),
    tracked_columns: related.tracked_columns,
    view: viewOptions?.type === "view" ? viewOptions : undefined,
  }));
  if (!table_info.is_view) {
    triggers.push({ table_name, condition: parseCondition(condition), tracked_columns });
  }
  if (!triggers.length) {
    throw "PubSubManager: view parent_tables missing";
  }

  const newSub: Subscription = {
    pushRequestedVersion: 0,
    channel_name,
    filter,
    onData,
    selectParams: selectParams,
    lastPushed: 0,
    socket,
    subscribeOptions,
    table_info,
    is_ready: false,
    is_throttling: false,
    socket_id: socket?.id,
    table_rules,
    localParams,
    triggers,
  };

  const result: AddSubResult = {
    channelName: channel_name,
    channelNameReady: channel_name + ".ready",
    channelNameUnsubscribe: channel_name + ".unsubscribe",
    sendFirstData: undefined,
  };

  const [matchingSub] = this.getClientSubs(newSub);
  if (matchingSub) {
    if (!matchingSub.is_ready) {
      throw new Error("An identical subscription is still being registered");
    }
    console.error(
      `Trying to add a duplicate ${onData ? "local" : "socket"} sub for: ${channel_name}`,
    );
    return result;
  }

  /* Reserve the subscription while its triggers are registered, then attach socket listeners. */
  this.upsertSocket(socket);
  this.subs.push(newSub);
  try {
    for (const trigger of triggers) {
      await this.addTrigger(trigger, { socket });
    }
    newSub.is_ready = true;
  } catch (error) {
    this.subs = this.subs.filter((sub) => sub !== newSub);
    this.deleteOrphanedTriggers(new Set(newSub.triggers.map((trigger) => trigger.table_name)));
    throw error;
  }

  const { skipFirst, throttleOpts, throttle } = subscribeOptions;
  const sendFirstData = async () => {
    if (skipFirst) return;
    if (throttleOpts?.skipFirst && throttle) {
      await tout(throttle);
    }
    void this.pushSubData(newSub);
  };

  if (onData) {
    /**
     * Must ensure sub will start sending data after all triggers are set up.
     * Socket clients are not affected as they need to confirm they are ready to receive data
     */
    result.sendFirstData = sendFirstData;
  } else if (socket) {
    const removeListeners = () => {
      socket.removeAllListeners(channel_name);
      socket.removeAllListeners(result.channelNameReady);
      socket.removeAllListeners(result.channelNameUnsubscribe);
    };
    removeListeners();

    socket.once(result.channelNameReady, sendFirstData);
    socket.once(result.channelNameUnsubscribe, (_data: any, cb: BasicCallback) => {
      const res = "ok";
      this.removeSubscription(channel_name, { type: "ws", socket });
      void this._log({
        type: "syncOrSub",
        command: "unsubscribe",
        channel_name,
        socketId: socket.id,
        duration: 0,
        triggers: this._triggers,
        connectedSocketIds: this.connectedSocketIds,
        sid: socket.id,
        tableName: table_name,
      });
      removeListeners();
      cb(null, { res });
    });
  }

  return result;
}
