import type { DB } from "../Prostgles";
import { deleteApp } from "./deleteOrphanedTriggers";

/* Run outside writers so disabling the last trigger never upgrades a writer's table lock. */
export const deleteDisconnectedApps = async (db: DB) => {
  const disconnectedApps = await db
    .any<{ id: string; xmin: string }>(
      `
    SELECT id, xmin FROM prostgles.apps a
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_stat_activity s WHERE s.application_name = a.application_name
    )
  `,
    )
    .catch((error) => {
      console.error("Failed to check disconnected apps", error);
      return [];
    });
  for (const { id, xmin } of disconnectedApps) {
    try {
      await deleteApp({ db, appId: id, disconnectedVersion: xmin });
    } catch (error) {
      console.error("Failed to clean up disconnected app", id, error);
    }
  }
};
