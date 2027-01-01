import { isObject } from "prostgles-types";
import type { DB } from "../Prostgles";
import type { PubSubManager } from "./PubSubManager";
import { EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID } from "./PubSubManagerUtils";

export async function deleteOrphanedTriggers(this: PubSubManager, tableNames: string[]) {
  const activeListeners = this.getActiveListeners();
  for (const tableName of tableNames) {
    const activeConditions = activeListeners
      .filter((listener) => listener.table_name === tableName)
      .map((listener) => listener.condition);
    try {
      await deleteTableTriggers({ db: this.db, appId: this.appId, tableName, activeConditions });
    } catch (error) {
      if (isObject(error) && error.code === LOCK_NOT_AVAILABLE) {
        this.deleteOrphanedTriggers(new Set([tableName]));
      } else {
        console.error("Error deleting orphaned triggers", tableName, error);
      }
    }
  }
  await this.refreshTriggers().catch((error) => console.error("Error refreshing triggers", error));
}

type App = { db: DB; appId: string; disconnectedVersion?: string };

export const deleteApp = async (app: App) => {
  const { db, appId, disconnectedVersion } = app;
  const tables = await db.any<{ table_name: string }>(
    `${SET_CLEANUP_LOCK_TIMEOUT}
     SELECT DISTINCT table_name FROM prostgles.app_triggers WHERE app_id = $1`,
    [appId],
  );
  const errors: unknown[] = [];
  for (const { table_name: tableName } of tables) {
    try {
      await deleteTableTriggers({ ...app, tableName, activeConditions: [] });
    } catch (error) {
      errors.push(error);
    }
  }
  /* Disconnected app cleanup needs the app row to retry failed trigger deletions. */
  if (errors.length) {
    throw new AggregateError(errors, `Failed to clean up subscriptions for app ${appId}`);
  }
  await db.none(
    `${SET_CLEANUP_LOCK_TIMEOUT}
     DELETE FROM prostgles.apps WHERE id = $1 AND ($2::xid IS NULL OR xmin = $2::xid)`,
    [appId, disconnectedVersion],
  );
};

const LOCK_NOT_AVAILABLE = "55P03";
/* Each batch runs in one implicit transaction. Keep stricter connection timeouts. */
const maxCleanupLockTimeout = "1s";
const SET_CLEANUP_LOCK_TIMEOUT = `
  SELECT set_config('lock_timeout', '${maxCleanupLockTimeout}', true)
  WHERE current_setting('lock_timeout')::interval NOT BETWEEN interval '1ms' AND interval '${maxCleanupLockTimeout}';
`;

/* Disabling triggers locks the table. Commit each deletion before locking another table. */
const deleteTableTriggers = ({
  db,
  appId,
  disconnectedVersion,
  tableName,
  activeConditions,
}: App & {
  tableName: string;
  activeConditions: string[];
}) =>
  db.none(
    `
    /* ${EXCLUDE_QUERY_FROM_SCHEMA_WATCH_ID} */
    ${SET_CLEANUP_LOCK_TIMEOUT}
    DELETE FROM prostgles.app_triggers
    WHERE app_id = $1 AND table_name = $2 AND condition <> ALL($3::text[])
    /* A reconnect updates the app row. Lock only the version seen by the orphan check. */
    AND ($4::xid IS NULL OR EXISTS (
      SELECT 1 FROM prostgles.apps WHERE id = $1 AND xmin = $4::xid FOR NO KEY UPDATE
    ))
    `,
    [appId, tableName, activeConditions, disconnectedVersion],
  );
