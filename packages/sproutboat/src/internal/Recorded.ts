/**
 * Whether `app` is the app `output` records: same team, and same app id. An app
 * deleted out of band and created again under the name is another app this
 * stack never created, even on the same team.
 */
export const isRecorded = (
  output: {
    readonly teamId?: string | undefined;
    readonly workerId?: string | undefined;
    readonly workerName?: string | undefined;
  },
  owner: { readonly id: string },
  app: { readonly app_id?: string | undefined },
): boolean =>
  output.teamId === owner.id &&
  (app.app_id === undefined ||
    output.workerId === output.workerName ||
    output.workerId === app.app_id);
