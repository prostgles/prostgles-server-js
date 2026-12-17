import { stableStringify } from "prostgles-types";
import type { Prostgles } from "../Prostgles";
import { enqueueJob } from "./enqueueJob";
import type { parseCronSchedule } from "./cronSchedule";
import { jobError } from "./jobUtils";

/** Deduplicate scheduled occurrences in PostgreSQL, including across instances and restarts. */
export const enqueueSchedules = async (prostgles: Prostgles, schedules: JobSchedule[]) => {
  for (const schedule of schedules) {
    const { name, getOccurrence, lastOccurrence } = schedule;
    try {
      const occurrence = await prostgles.dboBuilder.getTX(async (dbx, t) => {
        /* Protect deduplication rows from selection through enqueue, including lock waits. */
        await t.one("SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockKey}, 0))", {
          lockKey: stableStringify([prostgles.jobs.tableSQL, name, "schedule"]),
        });
        const { now } = await t.one<{ now: string }>("SELECT clock_timestamp() AS now");
        const occurrence = getOccurrence(new Date(now));
        if (!occurrence || lastOccurrence?.getTime() === occurrence.getTime()) {
          return;
        }
        await enqueueJob(prostgles, { dbx, t }, name, {}, { occurrence });
        return occurrence;
      });
      if (occurrence) {
        schedule.lastOccurrence = occurrence;
      }
    } catch (error) {
      console.error(`Job schedule ${name} failed`, jobError(error));
    }
  }
};

export type JobSchedule = {
  name: string;
  getOccurrence: ReturnType<typeof parseCronSchedule>;
  lastOccurrence: Date | undefined;
};
