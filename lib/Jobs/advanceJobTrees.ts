import type { DB } from "../Prostgles";

/**
 * On the first pass, release all follow-ups together into the regular delivery queue.
 * On the second, allow the next run for the same job and key once those follow-ups settle.
 */
export const advanceJobTrees = async ({
  db,
  jobsTableName,
  batchSize,
}: {
  db: DB;
  jobsTableName: string;
  batchSize: number;
}) => {
  await db.none(
    `WITH ready AS (
       SELECT parent.id, parent.after_tree_jobs
       FROM ${jobsTableName} parent
       WHERE parent.after_tree_jobs IS NOT NULL AND parent.child_jobs IS NULL
         AND NOT ${hasUnsettledDescendantsSQL(jobsTableName)}
       ORDER BY parent.finished_at, parent.id
       LIMIT \${batchSize}
     )
     UPDATE ${jobsTableName}
     SET child_jobs = NULLIF(after_tree_jobs, '{}'::text[]),
         after_tree_jobs = CASE WHEN cardinality(after_tree_jobs) > 0 THEN '{}'::text[] END
     WHERE id IN (
       /* A concurrent worker may already have advanced this parent to its next phase. */
       SELECT id FROM ${jobsTableName}
       WHERE (id, after_tree_jobs) IN (SELECT id, after_tree_jobs FROM ready)
       FOR UPDATE SKIP LOCKED
     )`,
    { batchSize },
  );
};

/** Include work awaiting dispatch as well as pending and running descendants. */
export const hasUnsettledDescendantsSQL = (tableSQL: string) => `EXISTS (
  WITH RECURSIVE descendants AS (
    SELECT id, status, child_jobs, after_tree_jobs FROM ${tableSQL}
    WHERE parent_job_id = parent.id
    UNION ALL
    SELECT j.id, j.status, j.child_jobs, j.after_tree_jobs
    FROM ${tableSQL} j JOIN descendants d ON j.parent_job_id = d.id
  )
  SELECT 1 FROM descendants
  WHERE status IN ('pending', 'running')
     OR child_jobs IS NOT NULL OR after_tree_jobs IS NOT NULL
)`;
