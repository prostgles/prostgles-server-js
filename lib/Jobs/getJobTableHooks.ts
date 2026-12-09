import { pickKeys, type AnyObject } from "prostgles-types";
import type { TableHandlers } from "../DboBuilder/DboBuilder";
import { getJobHook } from "../ExecutionContext";
import type { Prostgles } from "../Prostgles";
import type { AfterEachTsTrigger } from "../PublishParser/publishTypesAndUtils";
import type { TableHooks } from "../TableHooks/TableHooks";
import { enqueueJob } from "./enqueueJob";
import type { JobRecord } from "./JobTypes";
import { getJobPrimaryKeyNames, matchesJobTriggerCondition } from "./jobUtils";

export const getJobTableHooks = (
  prostgles: Prostgles,
  tableHooks: TableHooks<void, any> | undefined,
) => {
  if (!prostgles.opts.jobs) return tableHooks;
  const mergedHooks: TableHooks<void, any> = { ...tableHooks };
  // Prepend in reverse order so job hooks retain their alphabetical execution order.
  const definitions = Object.entries(prostgles.opts.jobs.definitions).sort(
    ([firstName], [secondName]) => secondName.localeCompare(firstName),
  );
  for (const [name, { trigger }] of definitions) {
    if (trigger.type !== "row" || !trigger.on.length) continue;
    const hook = {
      ...getJobHook(name),
      commands: Object.fromEntries(trigger.on.map((command) => [command, 1 as const])),
      changedFields: trigger.columns,
      validate: async ({ row, dbx, localParams }) => {
        if (localParams?.skipJobTriggers) return;
        const table = dbx[trigger.table];
        if (!table) {
          throw new Error(`Job source table not found: ${trigger.table}`);
        }
        const transaction = table.getTransaction(localParams);
        if (!transaction) {
          throw new Error("Job hooks require a transaction");
        }
        const primaryKeyNames = getJobPrimaryKeyNames(table);
        const targetRowPkey = pickKeys(row, primaryKeyNames) as JobRecord["target_row_pkey"];
        if (!(await matchesJobTriggerCondition(table, targetRowPkey, trigger.when))) {
          return;
        }
        const { targetRow } = await enqueueJob(
          prostgles,
          { t: transaction.t, dbx },
          name,
          targetRowPkey,
          {
            userId: prostgles.getExecution()?.user?.id,
          },
        ).catch((error: unknown) => {
          // A caught enqueue error must not commit the originating row without its job.
          table.dboBuilder.failTransaction(transaction.t, error);
          throw error;
        });
        if (targetRow) {
          Object.assign(row, targetRow);
        }
      },
    } satisfies AfterEachTsTrigger<AnyObject, TableHandlers, any> & { hookKey: string };
    const hooks = mergedHooks[trigger.table];
    mergedHooks[trigger.table] = {
      ...hooks,
      afterEach: [hook, ...(hooks?.afterEach ?? [])],
    };
  }
  return mergedHooks;
};
