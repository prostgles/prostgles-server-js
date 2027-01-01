import { isDefined, isObject } from "prostgles-types";
import { PostgresNotifListenManager } from "../../PostgresNotifListenManager";
import { getWatchSchemaTagList } from "../../SchemaWatch/getWatchSchemaTagList";
import { type PubSubManager } from "../PubSubManager";
import { getPubSubManagerInitQuery } from "./getPubSubManagerInitQuery";
import { NOTIF_CHANNEL } from "../PubSubManagerUtils";
import { startDataNotificationPolling } from "../startDataNotificationPolling";

export const tout = (ms: number) => new Promise((res) => setTimeout(res, ms));

export async function initPubSubManager(this: PubSubManager): Promise<PubSubManager | undefined> {
  if (!this.getIsDestroyed()) return undefined;

  const initQuery = await getPubSubManagerInitQuery.bind(this.dboBuilder)();

  /**
   * High database activity might cause deadlocks.
   * Must retry
   */
  let didDeadlock = false;
  let tries = 3;
  let error: any;
  while (isDefined(initQuery) && tries > 0) {
    try {
      /** Try to reduce race condition deadlocks due to multiple clients connecting at the same time */
      await tout(Math.random());

      await this.db.tx((t) => t.any(initQuery));
      error = undefined;
      tries = 0;
    } catch (e: any) {
      if (!didDeadlock && isObject(e) && e.code === "40P01") {
        didDeadlock = true;
        tries = 5;
        console.error("Deadlock detected. Retrying...");
      }
      error = e;
      tries--;
    }
  }
  if (error) {
    throw error;
  }

  if (!this.getIsDestroyed()) return;

  await registerApp(this);
  this.postgresNotifListenManager = new PostgresNotifListenManager(
    this.db,
    this.notifListener,
    NOTIF_CHANNEL.getFull(this.appId),
  );

  await this.initialiseEventTriggers();
  this.stopDataNotificationPolling = startDataNotificationPolling(this);

  return this;
}

export const registerApp = async (manager: PubSubManager) => {
  const { appId, appCheckFrequencyMS, dboBuilder } = manager;
  const { opts, schemaWatch } = dboBuilder.prostgles;
  const tags =
    schemaWatch?.type.watchType !== "NONE" ? getWatchSchemaTagList(opts.watchSchema) : null;
  /* Updating the row on reconnect invalidates any pending cleanup of its previous xmin. */
  const app = await manager.db.one<{ application_name: string }>(
    `INSERT INTO prostgles.apps (id, check_frequency_ms, watching_schema_tag_names, application_name)
     VALUES ($1, $2, $3, current_setting('application_name'))
     ON CONFLICT (id) DO UPDATE SET application_name = EXCLUDED.application_name
     RETURNING application_name`,
    [appId, appCheckFrequencyMS, tags],
  );
  manager.appInfoWasInserted = true;
  if (!app.application_name.includes(appId)) {
    throw new Error(`App record with application_name containing appId (${appId}) not found`);
  }
};
