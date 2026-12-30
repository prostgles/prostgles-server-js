import type { Prostgles } from "../Prostgles";
import type { JobRecord, Jobs } from "./JobTypes";
import { createJobsAPI } from "./createJobsAPI";
import { runJob } from "./runJob";
import { jobError } from "./jobUtils";
import { getJobTableHandler } from "./getJobTableHandler";
import { claimJob } from "./claimJob";
import { enqueueSchedules, type JobSchedule } from "./enqueueSchedules";
import { getJobTableName, validateJobDefinitions, type DependentJobs } from "./getJobDefinition";
import { validateJobControlBindings } from "./getJobControlBinding";
import { getJobRetention, type JobRetentionPolicy } from "./getJobRetention";
import { pruneJobs } from "./pruneJobs";
import { startPendingJobs } from "./startPendingJobs";

export class JobManager {
  constructor(private readonly prostgles: Prostgles) {
    this.api = createJobsAPI(prostgles, undefined);
  }
  get tableName() {
    return getJobTableName(this.prostgles.opts.jobs);
  }
  get tableSQL() {
    const table = this.prostgles.dboBuilder.dboMap.get(this.tableName);
    if (!table) throw new Error(`Job table ${this.tableName} is not available in schemaFilter`);
    return table.escapedName;
  }
  private stopped = true;
  private timer?: ReturnType<typeof setTimeout>;
  private ticking?: Promise<void>;
  private readonly running = new Map<AbortController, Promise<void>>();
  private schedules: JobSchedule[] = [];
  private dependents = new Map<string, DependentJobs>();
  private pendingChildOffset = 0;
  private retention: JobRetentionPolicy[] = [];
  private nextRetentionCleanup = 0;

  readonly api: Jobs;

  isTreeRoot = (name: string) => !!this.dependents.get(name)?.afterTreeJobs.length;

  getDependentJobs = (parent: Pick<JobRecord, "job_name" | "target_table">) => {
    const children = this.dependents.get(parent.job_name);
    return children?.table === parent.target_table ? children : undefined;
  };

  validate = async () => {
    const { schedules, dependents } = await validateJobDefinitions(this.prostgles);
    validateJobControlBindings(this.prostgles.opts, this.prostgles.dboBuilder);
    this.retention = await getJobRetention(this.prostgles);
    this.dependents = dependents;
    this.schedules = schedules;
    this.nextRetentionCleanup = 0;
  };

  start = () => {
    if (!this.stopped || !this.prostgles.opts.jobs) return;
    getJobTableHandler(this.prostgles);
    this.stopped = false;
    this.schedule();
  };

  stop = async () => {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const controller of this.running.keys())
      controller.abort(new Error("Job runner stopping"));
    await this.ticking;
    await Promise.all(this.running.values());
    for (const schedule of this.schedules) {
      schedule.lastOccurrence = undefined;
    }
    this.pendingChildOffset = 0;
    this.nextRetentionCleanup = 0;
  };

  private schedule = () => {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.ticking = this.tick()
        .catch((error: unknown) => {
          if (!this.stopped) console.error("Job runner failed", jobError(error));
        })
        .finally(this.schedule);
    }, 250);
    this.timer.unref();
  };

  private tick = async () => {
    const { prostgles } = this;
    if (!prostgles.loaded || !prostgles.opts.jobs || this.stopped) return;
    await enqueueSchedules(prostgles, this.schedules);
    this.pendingChildOffset = await startPendingJobs(
      prostgles,
      this.pendingChildOffset,
      () => this.stopped || prostgles.destroyed,
    );
    for (const [name, definition] of Object.entries(prostgles.opts.jobs.definitions)) {
      for (let index = 0; index < (definition.concurrency ?? 1); index++) {
        // stop() can run while a preceding claim is pending.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.stopped) return;
        const job = await claimJob(prostgles, name);
        if (!job) break;
        const controller = new AbortController();
        // stop() may have started while the claim was in flight.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.stopped) controller.abort(new Error("Job runner stopping"));
        const work = runJob(prostgles, job, controller, () => this.stopped)
          .catch((error: unknown) => console.error("Job run failed", jobError(error)))
          .finally(() => this.running.delete(controller));
        this.running.set(controller, work);
      }
    }
    if (this.retention.length && Date.now() >= this.nextRetentionCleanup) {
      this.nextRetentionCleanup = Date.now() + 60_000;
      await pruneJobs(prostgles, this.retention);
    }
  };
}
