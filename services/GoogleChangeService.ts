import Reactory from '@reactorynet/reactory-core';
import logger from '@reactory/server-core/logging';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import type {
  ICalendarChanges,
  ICalendarChangesWorkflowInput,
  IGmailChangesWorkflowInput,
  IGmailMailboxChanges,
  IGoogleChangeResult,
} from '../types/changes.types';

/** Started with a mailbox's changes unless `GOOGLE_GMAIL_CHANGES_WORKFLOW` names another. */
export const GMAIL_CHANGES_WORKFLOW = 'google.GmailChangesWorkflow@1.0.0';
/** Started with a calendar's changes unless `GOOGLE_CALENDAR_CHANGES_WORKFLOW` names another. */
export const CALENDAR_CHANGES_WORKFLOW = 'google.CalendarChangesWorkflow@1.0.0';

/** Times a run re-reads the saved point after another run moved it first. */
const CLAIM_ATTEMPTS = 3;

type PushService = 'gmail' | 'calendar';

/**
 * The workflow to start with a service's changes: the one the environment
 * variable names, the module's own when it is empty, or none when it is `off`.
 */
export function changesWorkflowFor(service: PushService, env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = String(
    (service === 'gmail' ? env.GOOGLE_GMAIL_CHANGES_WORKFLOW : env.GOOGLE_CALENDAR_CHANGES_WORKFLOW) || '',
  ).trim();
  if (!configured) return service === 'gmail' ? GMAIL_CHANGES_WORKFLOW : CALENDAR_CHANGES_WORKFLOW;
  if (configured.toLowerCase() === 'off') return null;
  return configured;
}

/**
 * Gmail history ids grow with every change (64-bit numbers, so compared as
 * BigInt). True when `candidate` is past `saved`, or when either is not a
 * number and they cannot be compared.
 */
export function historyIdIsNewer(candidate: string, saved: string): boolean {
  if (!/^\d+$/.test(String(candidate)) || !/^\d+$/.test(String(saved))) return true;
  return BigInt(candidate) > BigInt(saved);
}

interface IGmailNotificationLike {
  emailAddress: string;
  historyId: string;
  messageId?: string;
  publishTime?: string;
}

/**
 * Turns push notifications into workflows.
 *
 * Gmail and Calendar notifications only say that something changed. For each
 * watching user this lists what changed since the point saved on the user's
 * channel record (`syncCursor`: Gmail's history id, Calendar's sync token),
 * moves that point on, and starts the service's changes workflow with the
 * changes as input, as the user, in the client they watched from
 * (`partnerKey`). Moving the point only succeeds if it still holds the value the
 * listing started from, so two notifications handled at once (or on two
 * servers) never hand the same changes to two workflows; the one that loses
 * reads again from the new point. When the workflow cannot be started the
 * point is put back, so the next notification brings the same changes again.
 *
 * A notification that is lost costs nothing: the next one lists everything
 * since the saved point. Gmail keeps about a week of history and Google can
 * stop accepting a Calendar sync token; then the workflow is started with
 * `missedChanges: true` and nothing in the lists, and the point starts again
 * from now.
 */
class GoogleChangeService implements Reactory.Service.IReactoryService {
  name: string = 'GoogleChangeService';
  nameSpace: string = 'google';
  version: string = '1.0.0';
  context: Reactory.Server.IReactoryContext;

  constructor(_props: Reactory.Service.IReactoryServiceProps, context: Reactory.Server.IReactoryContext) {
    this.context = context;
  }

  // Set by the service container from the dependency aliases (it assigns a
  // property of the alias's name); looked up on the context when missing.
  gmailService?: any;
  calendarService?: any;
  googleAuditService?: any;
  userService?: any;

  private get gmail(): any {
    return this.gmailService || this.context.getService('google.GmailService@1.0.0');
  }

  private get calendar(): any {
    return this.calendarService || this.context.getService('google.CalendarService@1.0.0');
  }

  private get audit(): any {
    return this.googleAuditService || this.context.getService('google.GoogleAuditService@1.0.0');
  }

  private get users(): any {
    return this.userService || this.context.getService('core.UserService@1.0.0');
  }

  /** Handle a Gmail notification for one user's watch (one channel record). */
  async processMailboxNotification(channel: any, notification: IGmailNotificationLike): Promise<IGoogleChangeResult> {
    const workflowId = changesWorkflowFor('gmail');
    if (!workflowId) return this.finish('gmail', channel, { outcome: 'off' });

    const runAs = await this.resolveIdentity(channel);
    if (!runAs) return this.finish('gmail', channel, { outcome: 'no_identity', workflowId });

    const userId = String(channel.userId);
    let current: any = channel;
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
      const from: string | null = current.syncCursor || null;

      if (!from) {
        if (await this.claimCursor(current, null, String(notification.historyId))) {
          return this.finish('gmail', current, { outcome: 'cursor_set', workflowId });
        }
      } else {
        if (!historyIdIsNewer(String(notification.historyId), from)) {
          return this.finish('gmail', current, { outcome: 'up_to_date', workflowId });
        }

        let changes: IGmailMailboxChanges;
        let missedChanges = false;
        try {
          changes = await this.gmail.listMailboxChanges(userId, from, { labelIds: current.labelIds || [] });
        } catch (err: any) {
          if (err?.code !== 'GOOGLE_GMAIL_HISTORY_EXPIRED') throw err;
          missedChanges = true;
          changes = {
            messagesAdded: [],
            messagesDeleted: [],
            labelsAdded: [],
            labelsRemoved: [],
            historyId: String(notification.historyId),
            moreChanges: false,
          };
        }

        if (await this.claimCursor(current, from, changes.historyId)) {
          const changeCount =
            changes.messagesAdded.length +
            changes.messagesDeleted.length +
            changes.labelsAdded.length +
            changes.labelsRemoved.length;
          if (!changeCount && !missedChanges) {
            return this.finish('gmail', current, { outcome: 'no_changes', workflowId, changeCount });
          }
          const input: IGmailChangesWorkflowInput = {
            service: 'gmail',
            userId,
            emailAddress: notification.emailAddress,
            previousHistoryId: from,
            historyId: changes.historyId,
            messagesAdded: changes.messagesAdded,
            messagesDeleted: changes.messagesDeleted,
            labelsAdded: changes.labelsAdded,
            labelsRemoved: changes.labelsRemoved,
            moreChanges: changes.moreChanges,
            changeCount,
            missedChanges,
          };
          return this.startChangesWorkflow('gmail', current, runAs, workflowId, input, { from, to: changes.historyId }, {
            changeCount,
            missedChanges,
          });
        }
      }

      current = await this.reload(current);
      if (!current?.active) return this.finish('gmail', channel, { outcome: 'inactive', workflowId });
    }
    return this.finish('gmail', current, { outcome: 'busy', workflowId });
  }

  /**
   * Handle a Calendar notification for one channel. `sync` (sent when a channel
   * is created) only makes sure the channel has a sync token.
   */
  async processCalendarNotification(channel: any, resourceState: string): Promise<IGoogleChangeResult> {
    const workflowId = changesWorkflowFor('calendar');
    if (!workflowId) return this.finish('calendar', channel, { outcome: 'off' });

    const runAs = await this.resolveIdentity(channel);
    if (!runAs) return this.finish('calendar', channel, { outcome: 'no_identity', workflowId });

    const userId = String(channel.userId);
    const calendarId = String(channel.calendarId || 'primary');
    let current: any = channel;
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
      const from: string | null = current.syncCursor || null;

      if (!from) {
        const token = await this.calendar.getEventsSyncToken(userId, calendarId);
        if (await this.claimCursor(current, null, token)) {
          return this.finish('calendar', current, { outcome: 'cursor_set', workflowId });
        }
      } else {
        if (resourceState === 'sync') {
          return this.finish('calendar', current, { outcome: 'up_to_date', workflowId });
        }

        let changes: ICalendarChanges;
        let missedChanges = false;
        try {
          changes = await this.calendar.listChangedEvents(userId, calendarId, from);
        } catch (err: any) {
          if (err?.code !== 'GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED') throw err;
          missedChanges = true;
          changes = {
            events: [],
            totalChanged: 0,
            truncated: false,
            nextSyncToken: await this.calendar.getEventsSyncToken(userId, calendarId),
          };
        }

        if (await this.claimCursor(current, from, changes.nextSyncToken)) {
          if (!changes.totalChanged && !missedChanges) {
            return this.finish('calendar', current, { outcome: 'no_changes', workflowId, changeCount: 0 });
          }
          const input: ICalendarChangesWorkflowInput = {
            service: 'calendar',
            userId,
            calendarId,
            events: changes.events,
            totalChanged: changes.totalChanged,
            truncated: changes.truncated,
            missedChanges,
          };
          return this.startChangesWorkflow(
            'calendar',
            current,
            runAs,
            workflowId,
            input,
            { from, to: changes.nextSyncToken },
            { changeCount: changes.totalChanged, missedChanges },
          );
        }
      }

      current = await this.reload(current);
      if (!current?.active) return this.finish('calendar', channel, { outcome: 'inactive', workflowId });
    }
    return this.finish('calendar', current, { outcome: 'busy', workflowId });
  }

  /**
   * A context for the watching user in the client they watched from, or null
   * when the record names no client (watches made before the client was
   * recorded: watching again fixes it) or the user or client is gone.
   */
  private async resolveIdentity(channel: any): Promise<Reactory.Server.IReactoryContext | null> {
    const partnerKey = channel?.partnerKey;
    if (!partnerKey) {
      logger.warn(
        `Google ${channel?.service} watch for user ${channel?.userId} names no client; watch again to have its changes start workflows`,
      );
      return null;
    }
    const user = await this.users?.findUserById?.(String(channel.userId));
    if (!user) return null;

    const { default: getContext } = await import('@reactory/server-core/context/ReactoryContextProvider');
    const context: any = await getContext(null as any, { user } as any);
    await context.forPartner(String(partnerKey));
    return context.partner ? (context as Reactory.Server.IReactoryContext) : null;
  }

  private async startChangesWorkflow(
    service: PushService,
    channel: any,
    runAs: Reactory.Server.IReactoryContext,
    workflowId: string,
    input: IGmailChangesWorkflowInput | ICalendarChangesWorkflowInput,
    cursor: { from: string; to: string },
    summary: { changeCount: number; missedChanges: boolean },
  ): Promise<IGoogleChangeResult> {
    try {
      const workflowService: any = runAs.getService('core.ReactoryWorkflowService@1.0.0');
      if (!workflowService?.startWorkflow) throw new Error('core.ReactoryWorkflowService@1.0.0 is not available');
      const instance: any = await workflowService.startWorkflow(workflowId, { input });
      return this.finish(service, channel, {
        outcome: 'started',
        workflowId,
        workflowInstanceId: instance?.id ? String(instance.id) : undefined,
        ...summary,
      });
    } catch (err) {
      logger.error(`Could not start ${workflowId} for user ${channel.userId}; the changes come again with the next notification`, err);
      try {
        await GoogleWebhookChannel.updateOne(
          { _id: channel._id, syncCursor: cursor.to },
          { $set: { syncCursor: cursor.from } },
        );
      } catch (restoreErr) {
        logger.warn(`Could not put back the saved point for user ${channel.userId}; these changes are lost`, restoreErr);
      }
      return this.finish(service, channel, { outcome: 'workflow_failed', workflowId, ...summary });
    }
  }

  /** Move the saved point from `from` to `to`, only if it still holds `from` and the watch is active. */
  private async claimCursor(channel: any, from: string | null, to: string): Promise<boolean> {
    const res: any = await GoogleWebhookChannel.updateOne(
      { _id: channel._id, active: true, syncCursor: from },
      { $set: { syncCursor: to } },
    );
    return Number(res?.matchedCount ?? res?.n ?? 0) > 0;
  }

  private async reload(channel: any): Promise<any> {
    return GoogleWebhookChannel.findOne({ _id: channel._id });
  }

  private async finish(service: PushService, channel: any, result: IGoogleChangeResult): Promise<IGoogleChangeResult> {
    try {
      await this.audit?.logChangeRun?.(service, String(channel?.userId), {
        ...result,
        calendarId: service === 'calendar' ? channel?.calendarId : undefined,
      });
    } catch (err) {
      logger.warn('Could not audit a Google change run', err);
    }
    return result;
  }
}

export const GoogleChangeServiceDefinition: Reactory.Service.IReactoryServiceDefinition<GoogleChangeService> = {
  service: (props: any, context: any) => new GoogleChangeService(props, context),
  id: 'google.GoogleChangeService@1.0.0',
  name: 'GoogleChangeService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Lists what changed after a Gmail or Calendar push notification and starts a workflow with it',
  serviceType: 'data',
  dependencies: [
    { id: 'google.GmailService@1.0.0', alias: 'gmailService' },
    { id: 'google.CalendarService@1.0.0', alias: 'calendarService' },
    { id: 'google.GoogleAuditService@1.0.0', alias: 'googleAuditService' },
    { id: 'core.UserService@1.0.0', alias: 'userService' },
  ],
};

export { GoogleChangeService };
