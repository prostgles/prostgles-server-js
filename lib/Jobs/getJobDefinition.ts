import type { Prostgles } from "../Prostgles";
import type { RuntimeJobDefinition } from "./JobTypes";
import type { TableSchema } from "../DboBuilder/DboBuilderTypes";
import { parseCronSchedule } from "./cronSchedule";
import { getJobParams } from "./getJobParams";

export const getJobDefinition = (jobs: Prostgles["opts"]["jobs"], name: string) => {
  const definition = jobs?.definitions[name] as RuntimeJobDefinition | undefined;
  if (!definition) throw new Error(`Unknown job: ${name}`);
  return definition;
};

export const getJobTableName = (jobs: Prostgles["opts"]["jobs"]) =>
  jobs?.tableName ?? "prostgles_jobs";

export const validateJobDefinitions = async (prostgles: Prostgles, tables: TableSchema[]) => {
  const definitions = prostgles.opts.jobs?.definitions ?? {};
  validateAfterJobs(definitions);
  for (const [name, job] of Object.entries(definitions)) {
    const { trigger, retry } = job;
    const NULL_CHAR_PG_WILL_REJECT = "\0";
    if (
      !name ||
      name.includes(NULL_CHAR_PG_WILL_REJECT) ||
      typeof job.run !== "function" ||
      (job.runAs !== undefined && !["system", "user"].includes(job.runAs)) ||
      (job.onConflict !== undefined && !["queue", "replace", "skip"].includes(job.onConflict)) ||
      (job.concurrency !== undefined &&
        (!Number.isSafeInteger(job.concurrency) || job.concurrency < 1)) ||
      (job.timeoutMs !== undefined &&
        (!Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0 || job.timeoutMs > 2_147_483_647)) ||
      (retry &&
        (!Number.isSafeInteger(retry.maxAttempts) ||
          retry.maxAttempts < 1 ||
          (retry.maxStalledCount !== undefined &&
            (!Number.isSafeInteger(retry.maxStalledCount) ||
              retry.maxStalledCount < 0 ||
              retry.maxStalledCount > 2_147_483_647)) ||
          !Number.isFinite(retry.delayMs ?? 1000) ||
          (retry.delayMs ?? 1000) < 0 ||
          (retry.backoff !== undefined && !["fixed", "exponential"].includes(retry.backoff))))
    ) {
      throw new Error(`Invalid job definition: ${name}`);
    }
    if (trigger.type === "row") {
      const table = tables.find((t) => t.name === trigger.table);
      if (
        !table ||
        table.is_view ||
        !table.columns.some((c) => c.is_pkey) ||
        trigger.on.some((command) => !["insert", "update"].includes(command)) ||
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
        if (!tableHandler) throw new Error(`Job source table not found: ${table.name}`);
        await tableHandler.find(trigger.when, { select: "", limit: 0 });
      }
    } else if (trigger.type === "schedule") {
      if (job.runAs === "user") throw new Error(`Scheduled job ${name} cannot runAs user`);
      parseCronSchedule(trigger);
      /* Validate untyped JavaScript configurations too. */
      /* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition */
    } else if (trigger.type !== "manual") {
      throw new Error(`Invalid job trigger: ${name}`);
    }
    await getJobParams(prostgles, job.params, {});
  }
};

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
