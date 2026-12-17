import type { Prostgles } from "../Prostgles";
import type { RuntimeJobDefinition } from "./JobTypes";
import { parseCronSchedule } from "./cronSchedule";
import type { JobSchedule } from "./enqueueSchedules";
import { getJobParams } from "./getJobParams";

export const getJobDefinition = (jobs: Prostgles["opts"]["jobs"], name: string) => {
  const definition = jobs?.definitions[name] as RuntimeJobDefinition | undefined;
  if (!definition) throw new Error(`Unknown job: ${name}`);
  return definition;
};

export const getJobTableName = (jobs: Prostgles["opts"]["jobs"]) =>
  jobs?.tableName ?? "prostgles_jobs";

export const validateJobDefinitions = async (prostgles: Prostgles) => {
  const definitions = prostgles.opts.jobs?.definitions ?? {};
  const schedules: JobSchedule[] = [];
  validateAfterJobs(definitions);
  for (const [name, job] of Object.entries(definitions)) {
    const { trigger, runAs, concurrency, timeoutMs, retry } = job;
    const { maxAttempts, maxStalledCount, delayMs } = retry ?? {};
    if (
      !name ||
      name.includes("\0") ||
      (concurrency !== undefined && !isPositiveInteger(concurrency)) ||
      (maxAttempts !== undefined && !isPositiveInteger(maxAttempts)) ||
      (maxStalledCount !== undefined &&
        (!Number.isInteger(maxStalledCount) ||
          maxStalledCount < 0 ||
          maxStalledCount > maxInt32)) ||
      (delayMs !== undefined && (!Number.isFinite(delayMs) || delayMs < 0)) ||
      (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= maxInt32))
    ) {
      throw new Error(`Invalid job definition: ${name}`);
    }
    if (trigger.type === "row") {
      const table = prostgles.dboBuilder.tables.find((t) => t.name === trigger.table);
      if (
        !table ||
        table.is_view ||
        !table.columns.some((c) => c.is_pkey) ||
        trigger.columns?.some((column) => !table.columns.some((c) => c.name === column))
      ) {
        throw new Error(
          `Invalid row trigger for ${name}: expected a table with a primary key and valid columns`,
        );
      }
      if (
        trigger.jobIdColumn !== undefined &&
        !table.columns.some((c) => c.name === trigger.jobIdColumn && !c.is_pkey)
      ) {
        throw new Error(
          `Invalid jobIdColumn for ${name}: expected an existing non-primary-key column`,
        );
      }
      if (trigger.when) {
        const tableHandler = prostgles.dboBuilder.dboMap.get(table.name);
        if (!tableHandler) {
          throw new Error(`Job source table not found: ${table.name}`);
        }
        await tableHandler.find(trigger.when, { select: "", limit: 0 });
      }
    } else if (trigger.type === "schedule") {
      if (runAs === "user") {
        throw new Error(`Scheduled job ${name} cannot runAs user`);
      }
      schedules.push({
        name,
        getOccurrence: parseCronSchedule(trigger),
        lastOccurrence: undefined,
      });
    }
    await getJobParams(prostgles, job.params, {});
  }
  return schedules;
};

const maxInt32 = 2_147_483_647;
const isPositiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

const validateAfterJobs = (definitions: NonNullable<Prostgles["opts"]["jobs"]>["definitions"]) => {
  const checked = new Set<string>();
  const visiting = new Set<string>();
  const visit = (name: string) => {
    const trigger = definitions[name]?.trigger;
    if (trigger?.type !== "row" || !trigger.afterJobs?.length || checked.has(name)) return;
    if (visiting.has(name)) throw new Error(`afterJobs cycle at job ${name}`);
    visiting.add(name);
    for (const parentName of trigger.afterJobs) {
      const parent = definitions[parentName]?.trigger;
      if (parent?.type !== "row" || parent.table !== trigger.table) {
        throw new Error(
          `Job ${name}: afterJobs requires a row job on ${trigger.table}, got ${parentName}`,
        );
      }
      visit(parentName);
    }
    visiting.delete(name);
    checked.add(name);
  };
  Object.keys(definitions).forEach(visit);
};
