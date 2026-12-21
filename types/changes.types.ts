/**
 * Changes found after a push notification, and the input of the workflows
 * started with them (see `services/GoogleChangeService.ts`).
 */

/** One message in a Gmail history listing. */
export interface IGmailMessageChange {
  id: string;
  threadId?: string;
  /** For added and deleted messages, the message's labels; for label changes, the labels added or removed. */
  labelIds: string[];
}

/** What changed in a mailbox since a history id (`GmailService.listMailboxChanges`). */
export interface IGmailMailboxChanges {
  messagesAdded: IGmailMessageChange[];
  messagesDeleted: IGmailMessageChange[];
  labelsAdded: IGmailMessageChange[];
  labelsRemoved: IGmailMessageChange[];
  /** Where the next listing starts. */
  historyId: string;
  /** The listing stopped at the change limit; the rest comes with the next notification. */
  moreChanges: boolean;
}

/** One changed event in a Calendar sync listing. */
export interface ICalendarEventChange {
  id: string;
  /** `confirmed`, `tentative`, or `cancelled` for a deleted event. */
  status?: string;
  summary?: string;
  /** Date-time, or date for an all-day event. */
  start?: string;
  end?: string;
  updated?: string;
  htmlLink?: string;
  recurringEventId?: string;
}

/** What changed in a calendar since a sync token (`CalendarService.listChangedEvents`). */
export interface ICalendarChanges {
  events: ICalendarEventChange[];
  /** Every changed event, including any left out of `events`. */
  totalChanged: number;
  /** More events changed than `events` holds. */
  truncated: boolean;
  nextSyncToken: string;
}

/** Input of the Gmail changes workflow (`google.GmailChangesWorkflow@1.0.0` by default). */
export interface IGmailChangesWorkflowInput extends Omit<IGmailMailboxChanges, 'historyId'> {
  service: 'gmail';
  userId: string;
  emailAddress: string;
  /** The listing covered changes after this history id… */
  previousHistoryId: string;
  /** …up to and including this one. */
  historyId: string;
  /** Number of entries in the four lists. */
  changeCount: number;
  /**
   * Gmail no longer had the history from `previousHistoryId` (it keeps about a
   * week), so changes were lost and the lists are empty.
   */
  missedChanges: boolean;
}

/** Input of the Calendar changes workflow (`google.CalendarChangesWorkflow@1.0.0` by default). */
export interface ICalendarChangesWorkflowInput {
  service: 'calendar';
  userId: string;
  calendarId: string;
  events: ICalendarEventChange[];
  totalChanged: number;
  truncated: boolean;
  /** Google no longer accepted the sync token, so changes were lost and `events` is empty. */
  missedChanges: boolean;
}

/** What handling one notification for one user led to. */
export type GoogleChangeOutcome =
  /** A workflow was started with the changes. */
  | 'started'
  /** Nothing relevant changed; the saved point moved on. */
  | 'no_changes'
  /** There was no saved point yet; one was saved and no workflow started. */
  | 'cursor_set'
  /** The notification was older than the saved point. */
  | 'up_to_date'
  /** The changes workflow is turned off for this service. */
  | 'off'
  /** The watch was stopped while the changes were being read. */
  | 'inactive'
  /** The watch record names no client, or the client or user no longer exists. */
  | 'no_identity'
  /** Other runs kept moving the saved point; they cover the changes. */
  | 'busy'
  /** The workflow could not be started; the saved point was put back. */
  | 'workflow_failed';

export interface IGoogleChangeResult {
  outcome: GoogleChangeOutcome;
  workflowId?: string;
  workflowInstanceId?: string;
  changeCount?: number;
  missedChanges?: boolean;
}
