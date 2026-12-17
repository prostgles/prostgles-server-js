import type { ClaimedJob } from "./claimJob";
import type { JobRecord } from "./JobTypes";
import type { Prostgles } from "../Prostgles";
import { createServerSideRequest } from "../Auth/utils/serverSideRequest";
import { getClientHandlers } from "../WebsocketAPI/getClientHandlers";
import type { DBHandlerServer } from "../DBSchemaBuilder/DBSchemaBuilder";

export const getJobContext = async (prostgles: Prostgles, job: ClaimedJob) => {
  const { request, user } = await getJobUser(prostgles, getJobExecutionUserId(job));
  const base = { user, context: prostgles.context };
  if ((job.definition.runAs ?? "system") === "system") {
    if (!prostgles.dbo) {
      throw new Error("Database handlers are not initialized");
    }
    return { ...base, dbo: prostgles.dbo as DBHandlerServer };
  }
  if (!request) {
    throw new Error("Job user no longer exists");
  }
  const handlers = await getClientHandlers(prostgles, request, undefined);
  return {
    ...base,
    dbo: {
      ...handlers.clientDb,
      tx: handlers.withClientDbTx,
      sql: handlers.clientSql,
    } as unknown as DBHandlerServer,
  };
};

/** System jobs retain their caller as the execution user. */
export const getJobExecutionUserId = (job: Pick<JobRecord, "run_as" | "user_id">) =>
  job.run_as ?? job.user_id ?? undefined;

export const getJobUser = async (prostgles: Prostgles, userId: string | undefined) => {
  if (userId === undefined) return { request: undefined, user: undefined };
  const request = createServerSideRequest(prostgles, userId);
  const { publishParser } = prostgles;
  if (!publishParser) throw new Error("Publish parser is not initialized");
  const { user } = await publishParser.getPublishParams(request, undefined);
  if (!user) throw new Error("Job user no longer exists");
  return { request, user };
};
