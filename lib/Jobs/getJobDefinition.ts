import { isEqual, jobsTableIdColumn, type CommonSelect } from "prostgles-types";
import type { Prostgles } from "../Prostgles";
import type { JobsOptions, RowTrigger, RuntimeJobDefinition } from "./JobTypes";
import { parseCronSchedule } from "./cronSchedule";
import type { JobSchedule } from "./enqueueSchedules";
import { getJobParams } from "./getJobParams";
import { NULL_CHARACTER } from "./jobUtils";

export const getJobDefinition = (jobs: Prostgles["opts"]["jobs"], name: string) => {
  const definition = jobs?.definitions[name] as RuntimeJobDefinition | undefined;
  if (!definition) throw new Error(`Unknown job: ${name}`);
  return definition;
};

export const getJobTableName = (jobs: Pick<JobsOptions, "tableName"> | undefined) =>
  jobs?.tableName ?? "prostgles_jobs";

export type DependentJobs = {
  table: string;
  childJobs: string[];
  afterTreeJobs: string[];
};

export const validateJobDefinitions = async (prostgles: Prostgles) => {
  const definitions = prostgles.opts.jobs?.definitions ?? {};
  const schedules: JobSchedule[] = [];
  const dependents = getDependentsByParent(definitions);
  for (const [name, job] of Object.entries(definitions)) {
    const { runAs, concurrency, timeoutMs, retry } = job;
    const { maxAttempts, maxStalledCount, delayMs } = retry ?? {};
    if (
      !name ||
      name.includes(NULL_CHARACTER) ||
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
    if (job.type === "row") {
      const { table } = resolveRowTrigger(prostgles, name, job);
      if (job.jobIdColumn !== undefined) {
        const column = table.columns.find((c) => c.name === job.jobIdColumn && !c.is_pkey);
        const jobsTable = prostgles.jobs.tableName;
        const referencesJobId = column?.references?.some(
          ({ ftable, cols, fcols }) =>
            ftable === jobsTable && cols.length === 1 && fcols[0] === jobsTableIdColumn,
        );
        if (!referencesJobId) {
          throw new Error(
            `Invalid jobIdColumn for ${name}: ${job.table}.${job.jobIdColumn} must be a non-primary-key column with a foreign key to ${jobsTable}.${jobsTableIdColumn}`,
          );
        }
      }
      if (job.when) {
        await table.find(job.when, { select: "", limit: 0 });
      }
    } else if (job.type === "schedule") {
      if (runAs === "user") {
        throw new Error(`Scheduled job ${name} cannot runAs user`);
      }
      schedules.push({
        name,
        getOccurrence: parseCronSchedule(job),
        lastOccurrence: undefined,
      });
    }
    await getJobParams(prostgles, job.params, {});
  }
  return { schedules, dependents };
};

const maxInt32 = 2_147_483_647;
const isPositiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

export const resolveRowTrigger = (
  prostgles: Prostgles,
  name: string,
  job: RowTrigger<void, string>,
) => {
  const table = prostgles.dboBuilder.dboMap.get(job.table);
  if (!table || table.isView || !table.columns.some((column) => column.is_pkey)) {
    throw new Error(`Invalid row trigger for ${name}: expected a table with a primary key`);
  }
  const update = job.on?.update;
  if (update === undefined || update === true) {
    return { table, changedFields: undefined };
  }
  try {
    const fields = isEqual(update, { "*": 1 } satisfies CommonSelect) ? "*" : update;
    return { table, changedFields: table.parseFieldFilter(fields) };
  } catch (error) {
    throw new Error(`Invalid on.update for ${name}: ${String(error)}`, { cause: error });
  }
};

const getDependentsByParent = (
  definitions: NonNullable<Prostgles["opts"]["jobs"]>["definitions"],
) => {
  const dependents = new Map<string, DependentJobs>();
  for (const [name, job] of Object.entries(definitions)) {
    if (job.type !== "row" || !job.on?.after) {
      continue;
    }
    for (const [parentName, timing] of Object.entries(job.on.after)) {
      const parent = definitions[parentName];
      if (parent?.type !== "row" || parent.table !== job.table) {
        throw new Error(
          `Job ${name}: on.after requires a row job on ${job.table}, got ${parentName}`,
        );
      }
      const children: DependentJobs = dependents.get(parentName) ?? {
        table: job.table,
        childJobs: [],
        afterTreeJobs: [],
      };
      const queues = { success: children.childJobs, treeSettled: children.afterTreeJobs };
      queues[timing].push(name);
      dependents.set(parentName, children);
    }
  }

  const checked = new Set<string>();
  const visiting = new Set<string>();
  const visit = (name: string) => {
    const children = dependents.get(name);
    if (!children || checked.has(name)) {
      return;
    }
    if (visiting.has(name)) {
      throw new Error(`on.after cycle at job ${name}`);
    }
    visiting.add(name);
    children.childJobs.forEach(visit);
    children.afterTreeJobs.forEach(visit);
    visiting.delete(name);
    checked.add(name);
  };
  for (const name of dependents.keys()) {
    visit(name);
  }
  return dependents;
};
