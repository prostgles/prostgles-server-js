import type { Prostgles } from "../Prostgles";
import { jobRetentionStatuses } from "./JobTypes";

export const getJobRetention = async (prostgles: Prostgles) => {
  const policies: JobRetentionPolicy[] = [];
  for (const [jobName, { retention }] of Object.entries(prostgles.opts.jobs?.definitions ?? {})) {
    if (!retention || retention === "forever") {
      continue;
    }
    for (const status of jobRetentionStatuses) {
      const value = retention[status];
      if (value === undefined || value === "forever") {
        continue;
      }
      const errorMessage = `Invalid job retention for ${jobName}.${status}`;
      const { maxAge, maxCount } = typeof value === "string" ? { maxAge: value } : value;
      if (maxCount !== undefined && (!Number.isSafeInteger(maxCount) || maxCount < 0)) {
        throw new Error(`${errorMessage}: maxCount must be a non-negative safe integer`);
      }
      let interval: string | null = null;
      if (maxAge !== undefined) {
        try {
          if (typeof maxAge === "number" && (!Number.isFinite(maxAge) || maxAge <= 0)) {
            throw new Error("Expected positive finite milliseconds");
          }
          interval = typeof maxAge === "number" ? `${maxAge} milliseconds` : maxAge;
          if (!prostgles.db) {
            throw new Error("Database is not initialized");
          }
          const { valid } = await prostgles.db.one<{ valid: boolean }>(
            `SELECT isfinite(age) AND age > interval '0' AS valid
             FROM (SELECT \${interval}::interval AS age) parsed`,
            { interval },
          );
          if (!valid) {
            throw new Error("Expected a positive finite interval");
          }
        } catch (cause) {
          throw new Error(`${errorMessage}: maxAge must be a positive finite PostgreSQL interval`, {
            cause,
          });
        }
      }
      policies.push({ jobName, status, maxAge: interval, maxCount: maxCount ?? null });
    }
  }
  return policies;
};

export type JobRetentionPolicy = {
  jobName: string;
  status: (typeof jobRetentionStatuses)[number];
  maxAge: string | null;
  maxCount: number | null;
};
