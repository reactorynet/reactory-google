/**
 * Tests for the workflows started from push notifications.
 *
 * The webhook routes published a `GOOGLE_WEBHOOK` event on `context.pubsub`,
 * which the server does not have, so a notification ended in an audit entry.
 * Now `GoogleChangeService` lists what changed since the point saved on the
 * user's channel record, moves the point on and starts the service's changes
 * workflow as the user, in the client they watched from.
 *
 * `googleapis`, the channel model and the server context are mocked; no call
 * reaches Google, MongoDB or the workflow engine.
 */

import { resolve } from 'path';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlFlowParser';
import {
  CALENDAR_CHANGES_WORKFLOW,
  GMAIL_CHANGES_WORKFLOW,
  GoogleChangeService,
  changesWorkflowFor,
  historyIdIsNewer,
} from '../services/GoogleChangeService';
import { GmailService } from '../services/GmailService';
import { CalendarService } from '../services/CalendarService';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import { WORKFLOW_NAMES } from '../workflows';
import type { IGmailMailboxChanges } from '../types/changes.types';

jest.mock('../models/GoogleWebhookChannel');
jest.mock('@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlToWorkflow', () => ({
  loadYamlWorkflow: jest.fn(() => null),
}));

// The change service builds a context for the watching user and starts the
// workflow through that context's workflow service.
const mockStartWorkflow = jest.fn();
const mockUserContexts: any[] = [];
const KNOWN_CLIENTS = ['reactory'];
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: jest.fn(async (_session: unknown, current: any) => {
    const ctx: any = {
      user: current?.user ?? null,
      partner: null,
      forPartner: jest.fn(async (key: string) => {
        ctx.partner = KNOWN_CLIENTS.includes(key) ? { key } : null;
      }),
      getService: jest.fn((id: string) =>
        id === 'core.ReactoryWorkflowService@1.0.0' ? { startWorkflow: mockStartWorkflow } : null,
      ),
    };
    mockUserContexts.push(ctx);
    return ctx;
  }),
}));

const mockHistoryList = jest.fn();
const mockGmailWatch = jest.fn();
const mockGetProfile = jest.fn();
const mockEventsList = jest.fn();
const mockEventsWatch = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    gmail: jest.fn(() => ({
      users: { history: { list: mockHistoryList }, watch: mockGmailWatch, getProfile: mockGetProfile, stop: jest.fn() },
    })),
    calendar: jest.fn(() => ({ events: { list: mockEventsList, watch: mockEventsWatch }, channels: { stop: jest.fn() } })),
  },
}));

const Channel = GoogleWebhookChannel as unknown as {
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
  updateOne: jest.Mock;
};

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const CHANNEL_ID = '64b7f0c2a1b2c3d4e5f6aaaa';
const USER = { _id: USER_ID, email: 'person@example.com' };
const TOPIC = 'projects/example-project/topics/gmail-push';

const googleError = (status: number) => Object.assign(new Error(`Google answered ${status}`), { response: { status } });
const matched = { matchedCount: 1, modifiedCount: 1 };
const notMatched = { matchedCount: 0, modifiedCount: 0 };

const emptyMailboxChanges = (historyId: string): IGmailMailboxChanges => ({
  messagesAdded: [],
  messagesDeleted: [],
  labelsAdded: [],
  labelsRemoved: [],
  historyId,
  moreChanges: false,
});

describe('Workflows started from push notifications', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUserContexts.length = 0;
    process.env = { ...originalEnv };
    delete process.env.GOOGLE_GMAIL_CHANGES_WORKFLOW;
    delete process.env.GOOGLE_CALENDAR_CHANGES_WORKFLOW;
    Channel.updateOne.mockResolvedValue(matched);
    Channel.findOne.mockResolvedValue(null);
    Channel.findOneAndUpdate.mockResolvedValue({});
    mockStartWorkflow.mockResolvedValue({ id: 'instance-1' });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('which workflow', () => {
    it('starts the module workflows unless a variable names another, and none when it is off', () => {
      expect(changesWorkflowFor('gmail', {})).toBe(GMAIL_CHANGES_WORKFLOW);
      expect(changesWorkflowFor('calendar', {})).toBe(CALENDAR_CHANGES_WORKFLOW);
      expect(changesWorkflowFor('gmail', { GOOGLE_GMAIL_CHANGES_WORKFLOW: ' acme.Inbox@2.0.0 ' })).toBe('acme.Inbox@2.0.0');
      expect(changesWorkflowFor('calendar', { GOOGLE_CALENDAR_CHANGES_WORKFLOW: 'OFF' })).toBeNull();
      expect(changesWorkflowFor('gmail', { GOOGLE_CALENDAR_CHANGES_WORKFLOW: 'off' })).toBe(GMAIL_CHANGES_WORKFLOW);
    });

    it('compares Gmail history ids as 64-bit numbers', () => {
      expect(historyIdIsNewer('18446744073709551615', '18446744073709551614')).toBe(true);
      expect(historyIdIsNewer('99', '100')).toBe(false);
      expect(historyIdIsNewer('100', '100')).toBe(false);
      expect(historyIdIsNewer('abc', '100')).toBe(true);
    });
  });

  describe('GoogleChangeService', () => {
    let gmail: { listMailboxChanges: jest.Mock };
    let calendar: { getEventsSyncToken: jest.Mock; listChangedEvents: jest.Mock };
    let audit: { logChangeRun: jest.Mock };
    let users: { findUserById: jest.Mock };
    let service: GoogleChangeService;

    const gmailChannel = (overrides: Record<string, unknown> = {}) => ({
      _id: CHANNEL_ID,
      userId: USER_ID,
      service: 'gmail',
      googleEmail: 'person@example.com',
      labelIds: ['INBOX'],
      syncCursor: '100',
      partnerKey: 'reactory',
      active: true,
      ...overrides,
    });

    const calendarChannel = (overrides: Record<string, unknown> = {}) => ({
      _id: CHANNEL_ID,
      userId: USER_ID,
      service: 'calendar',
      calendarId: 'team@group.calendar.google.com',
      syncCursor: 'token-1',
      partnerKey: 'reactory',
      active: true,
      ...overrides,
    });

    const notification = (historyId = '150') => ({
      emailAddress: 'person@example.com',
      historyId,
      messageId: 'm-1',
      publishTime: '2026-12-21T08:00:00Z',
    });

    beforeEach(() => {
      gmail = { listMailboxChanges: jest.fn() };
      calendar = { getEventsSyncToken: jest.fn(async () => 'fresh-token'), listChangedEvents: jest.fn() };
      audit = { logChangeRun: jest.fn(async () => undefined) };
      users = { findUserById: jest.fn(async () => USER) };
      const context: any = {
        getService: jest.fn((id: string) => {
          if (id === 'google.GmailService@1.0.0') return gmail;
          if (id === 'google.CalendarService@1.0.0') return calendar;
          if (id === 'google.GoogleAuditService@1.0.0') return audit;
          if (id === 'core.UserService@1.0.0') return users;
          return null;
        }),
      };
      service = new GoogleChangeService({} as any, context);
    });

    describe('Gmail', () => {
      it('lists the changes since the saved point, moves it on and starts the workflow as the user in their client', async () => {
        const added = [{ id: 'msg-1', threadId: 't-1', labelIds: ['INBOX', 'UNREAD'] }];
        const removed = [{ id: 'msg-0', threadId: 't-0', labelIds: ['INBOX'] }];
        gmail.listMailboxChanges.mockResolvedValue({
          ...emptyMailboxChanges('160'),
          messagesAdded: added,
          labelsRemoved: removed,
        });

        const result = await service.processMailboxNotification(gmailChannel(), notification());

        expect(gmail.listMailboxChanges).toHaveBeenCalledWith(USER_ID, '100', { labelIds: ['INBOX'] });
        expect(Channel.updateOne).toHaveBeenCalledWith(
          { _id: CHANNEL_ID, active: true, syncCursor: '100' },
          { $set: { syncCursor: '160' } },
        );
        expect(users.findUserById).toHaveBeenCalledWith(USER_ID);
        expect(mockUserContexts).toHaveLength(1);
        expect(mockUserContexts[0].user).toBe(USER);
        expect(mockUserContexts[0].forPartner).toHaveBeenCalledWith('reactory');
        expect(mockStartWorkflow).toHaveBeenCalledWith(GMAIL_CHANGES_WORKFLOW, {
          input: {
            service: 'gmail',
            userId: USER_ID,
            emailAddress: 'person@example.com',
            previousHistoryId: '100',
            historyId: '160',
            messagesAdded: added,
            messagesDeleted: [],
            labelsAdded: [],
            labelsRemoved: removed,
            moreChanges: false,
            changeCount: 2,
            missedChanges: false,
          },
        });
        expect(result).toEqual({
          outcome: 'started',
          workflowId: GMAIL_CHANGES_WORKFLOW,
          workflowInstanceId: 'instance-1',
          changeCount: 2,
          missedChanges: false,
        });
        expect(audit.logChangeRun).toHaveBeenCalledWith('gmail', USER_ID, expect.objectContaining({ outcome: 'started' }));
      });

      it('starts the workflow GOOGLE_GMAIL_CHANGES_WORKFLOW names', async () => {
        process.env.GOOGLE_GMAIL_CHANGES_WORKFLOW = 'acme.RouteMail@1.0.0';
        gmail.listMailboxChanges.mockResolvedValue({
          ...emptyMailboxChanges('160'),
          messagesAdded: [{ id: 'msg-1', labelIds: ['INBOX'] }],
        });

        await service.processMailboxNotification(gmailChannel(), notification());

        expect(mockStartWorkflow.mock.calls[0][0]).toBe('acme.RouteMail@1.0.0');
      });

      it('does nothing at all when the workflow is off', async () => {
        process.env.GOOGLE_GMAIL_CHANGES_WORKFLOW = 'off';

        const result = await service.processMailboxNotification(gmailChannel(), notification());

        expect(result.outcome).toBe('off');
        expect(gmail.listMailboxChanges).not.toHaveBeenCalled();
        expect(Channel.updateOne).not.toHaveBeenCalled();
      });

      it('saves the notification as the first point when there is none, and starts nothing', async () => {
        const result = await service.processMailboxNotification(gmailChannel({ syncCursor: null }), notification('150'));

        expect(Channel.updateOne).toHaveBeenCalledWith(
          { _id: CHANNEL_ID, active: true, syncCursor: null },
          { $set: { syncCursor: '150' } },
        );
        expect(gmail.listMailboxChanges).not.toHaveBeenCalled();
        expect(mockStartWorkflow).not.toHaveBeenCalled();
        expect(result.outcome).toBe('cursor_set');
      });

      it('skips a notification older than the saved point without asking Gmail', async () => {
        const result = await service.processMailboxNotification(gmailChannel({ syncCursor: '200' }), notification('150'));

        expect(result.outcome).toBe('up_to_date');
        expect(gmail.listMailboxChanges).not.toHaveBeenCalled();
        expect(Channel.updateOne).not.toHaveBeenCalled();
      });

      it('moves the point on and starts nothing when no watched label changed', async () => {
        gmail.listMailboxChanges.mockResolvedValue(emptyMailboxChanges('160'));

        const result = await service.processMailboxNotification(gmailChannel(), notification());

        expect(Channel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { syncCursor: '160' } });
        expect(mockStartWorkflow).not.toHaveBeenCalled();
        expect(result.outcome).toBe('no_changes');
      });

      it('reports missed changes when Gmail no longer has the history, and starts again from the notification', async () => {
        gmail.listMailboxChanges.mockRejectedValue(
          Object.assign(new Error('expired'), { code: 'GOOGLE_GMAIL_HISTORY_EXPIRED' }),
        );

        const result = await service.processMailboxNotification(gmailChannel(), notification('900'));

        expect(Channel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { syncCursor: '900' } });
        const { input } = mockStartWorkflow.mock.calls[0][1];
        expect(input).toMatchObject({ missedChanges: true, changeCount: 0, messagesAdded: [], historyId: '900' });
        expect(result).toMatchObject({ outcome: 'started', missedChanges: true });
      });

      it('reads again from the new point when another run moved it first, so no change goes to two workflows', async () => {
        gmail.listMailboxChanges
          .mockResolvedValueOnce({ ...emptyMailboxChanges('160'), messagesAdded: [{ id: 'msg-1', labelIds: ['INBOX'] }] })
          .mockResolvedValueOnce({ ...emptyMailboxChanges('170'), messagesAdded: [{ id: 'msg-2', labelIds: ['INBOX'] }] });
        Channel.updateOne.mockResolvedValueOnce(notMatched).mockResolvedValueOnce(matched);
        Channel.findOne.mockResolvedValue(gmailChannel({ syncCursor: '160' }));

        const result = await service.processMailboxNotification(gmailChannel(), notification('170'));

        expect(Channel.findOne).toHaveBeenCalledWith({ _id: CHANNEL_ID });
        expect(gmail.listMailboxChanges.mock.calls.map((call) => call[1])).toEqual(['100', '160']);
        expect(mockStartWorkflow).toHaveBeenCalledTimes(1);
        expect(mockStartWorkflow.mock.calls[0][1].input.messagesAdded).toEqual([{ id: 'msg-2', labelIds: ['INBOX'] }]);
        expect(result.outcome).toBe('started');
      });

      it('stops when the watch was stopped meanwhile', async () => {
        gmail.listMailboxChanges.mockResolvedValue({ ...emptyMailboxChanges('160'), messagesAdded: [{ id: 'm', labelIds: [] }] });
        Channel.updateOne.mockResolvedValue(notMatched);
        Channel.findOne.mockResolvedValue(gmailChannel({ active: false }));

        const result = await service.processMailboxNotification(gmailChannel(), notification());

        expect(result.outcome).toBe('inactive');
        expect(mockStartWorkflow).not.toHaveBeenCalled();
      });

      it('puts the point back when the workflow cannot be started, so the next notification brings the changes again', async () => {
        gmail.listMailboxChanges.mockResolvedValue({ ...emptyMailboxChanges('160'), messagesAdded: [{ id: 'm', labelIds: [] }] });
        mockStartWorkflow.mockRejectedValue(new Error('workflow host not initialised'));

        const result = await service.processMailboxNotification(gmailChannel(), notification());

        expect(Channel.updateOne).toHaveBeenLastCalledWith(
          { _id: CHANNEL_ID, syncCursor: '160' },
          { $set: { syncCursor: '100' } },
        );
        expect(result).toMatchObject({ outcome: 'workflow_failed', changeCount: 1 });
        expect(audit.logChangeRun).toHaveBeenCalledWith('gmail', USER_ID, expect.objectContaining({ outcome: 'workflow_failed' }));
      });

      it.each([
        ['a watch that names no client', { partnerKey: null }, USER],
        ['a client that no longer exists', { partnerKey: 'gone' }, USER],
        ['a user who no longer exists', {}, null],
      ])('reads nothing for %s', async (_label, overrides, user) => {
        users.findUserById.mockResolvedValue(user);

        const result = await service.processMailboxNotification(gmailChannel(overrides), notification());

        expect(result.outcome).toBe('no_identity');
        expect(gmail.listMailboxChanges).not.toHaveBeenCalled();
        expect(Channel.updateOne).not.toHaveBeenCalled();
      });
    });

    describe('Calendar', () => {
      it('lists the changed events, moves the sync token on and starts the workflow', async () => {
        const events = [
          { id: 'e-1', status: 'confirmed', summary: 'Planning', start: '2026-12-22T09:00:00Z', end: '2026-12-22T10:00:00Z' },
          { id: 'e-2', status: 'cancelled' },
        ];
        calendar.listChangedEvents.mockResolvedValue({ events, totalChanged: 2, truncated: false, nextSyncToken: 'token-2' });

        const result = await service.processCalendarNotification(calendarChannel(), 'exists');

        expect(calendar.listChangedEvents).toHaveBeenCalledWith(USER_ID, 'team@group.calendar.google.com', 'token-1');
        expect(Channel.updateOne).toHaveBeenCalledWith(
          { _id: CHANNEL_ID, active: true, syncCursor: 'token-1' },
          { $set: { syncCursor: 'token-2' } },
        );
        expect(mockUserContexts[0].forPartner).toHaveBeenCalledWith('reactory');
        expect(mockStartWorkflow).toHaveBeenCalledWith(CALENDAR_CHANGES_WORKFLOW, {
          input: {
            service: 'calendar',
            userId: USER_ID,
            calendarId: 'team@group.calendar.google.com',
            events,
            totalChanged: 2,
            truncated: false,
            missedChanges: false,
          },
        });
        expect(result).toMatchObject({ outcome: 'started', changeCount: 2, workflowInstanceId: 'instance-1' });
        expect(audit.logChangeRun).toHaveBeenCalledWith(
          'calendar',
          USER_ID,
          expect.objectContaining({ outcome: 'started', calendarId: 'team@group.calendar.google.com' }),
        );
      });

      it.each(['sync', 'exists'])('gets a first sync token on %s when the channel has none, and starts nothing', async (state) => {
        const result = await service.processCalendarNotification(calendarChannel({ syncCursor: null }), state);

        expect(calendar.getEventsSyncToken).toHaveBeenCalledWith(USER_ID, 'team@group.calendar.google.com');
        expect(Channel.updateOne).toHaveBeenCalledWith(
          { _id: CHANNEL_ID, active: true, syncCursor: null },
          { $set: { syncCursor: 'fresh-token' } },
        );
        expect(calendar.listChangedEvents).not.toHaveBeenCalled();
        expect(mockStartWorkflow).not.toHaveBeenCalled();
        expect(result.outcome).toBe('cursor_set');
      });

      it('does nothing more on sync when the channel already has a token (a renewal)', async () => {
        const result = await service.processCalendarNotification(calendarChannel(), 'sync');

        expect(result.outcome).toBe('up_to_date');
        expect(calendar.listChangedEvents).not.toHaveBeenCalled();
        expect(calendar.getEventsSyncToken).not.toHaveBeenCalled();
      });

      it('moves the token on and starts nothing when no event changed', async () => {
        calendar.listChangedEvents.mockResolvedValue({ events: [], totalChanged: 0, truncated: false, nextSyncToken: 'token-2' });

        const result = await service.processCalendarNotification(calendarChannel(), 'exists');

        expect(Channel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { syncCursor: 'token-2' } });
        expect(mockStartWorkflow).not.toHaveBeenCalled();
        expect(result.outcome).toBe('no_changes');
      });

      it('reports missed changes when Google drops the token, and saves a new one', async () => {
        calendar.listChangedEvents.mockRejectedValue(
          Object.assign(new Error('gone'), { code: 'GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED' }),
        );

        const result = await service.processCalendarNotification(calendarChannel(), 'exists');

        expect(Channel.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { syncCursor: 'fresh-token' } });
        expect(mockStartWorkflow.mock.calls[0][1].input).toMatchObject({ events: [], missedChanges: true });
        expect(result).toMatchObject({ outcome: 'started', missedChanges: true });
      });

      it('does nothing at all when the workflow is off', async () => {
        process.env.GOOGLE_CALENDAR_CHANGES_WORKFLOW = 'off';

        const result = await service.processCalendarNotification(calendarChannel({ syncCursor: null }), 'sync');

        expect(result.outcome).toBe('off');
        expect(calendar.getEventsSyncToken).not.toHaveBeenCalled();
      });
    });
  });

  describe('GmailService.listMailboxChanges', () => {
    let service: GmailService;

    beforeEach(() => {
      const auth = { getAuthorizedClient: jest.fn(async () => ({})) };
      const context: any = { getService: jest.fn((id: string) => (id === 'google.GoogleAuthService@1.0.0' ? auth : null)) };
      service = new GmailService({} as any, context);
    });

    it('lists the four kinds of change that touch the watched labels', async () => {
      mockHistoryList.mockResolvedValue({
        data: {
          historyId: '180',
          history: [
            {
              id: '101',
              messagesAdded: [
                { message: { id: 'in-1', threadId: 't-1', labelIds: ['INBOX', 'UNREAD'] } },
                { message: { id: 'sent-1', threadId: 't-2', labelIds: ['SENT'] } },
              ],
            },
            { id: '102', messagesAdded: [{ message: { id: 'in-1', threadId: 't-1', labelIds: ['INBOX'] } }] },
            { id: '103', labelsRemoved: [{ message: { id: 'in-2', labelIds: [] }, labelIds: ['INBOX'] }] },
            { id: '104', labelsAdded: [{ message: { id: 'in-3', labelIds: ['INBOX', 'STARRED'] }, labelIds: ['STARRED'] }] },
            {
              id: '105',
              messagesDeleted: [
                { message: { id: 'draft-1', labelIds: ['DRAFT'] } },
                { message: { id: 'gone-1' } },
              ],
            },
          ],
        },
      });

      const changes = await service.listMailboxChanges(USER_ID, '100', { labelIds: ['INBOX'] });

      expect(mockHistoryList).toHaveBeenCalledWith({
        userId: 'me',
        startHistoryId: '100',
        pageToken: undefined,
        maxResults: 500,
        historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
      });
      expect(changes).toEqual({
        messagesAdded: [{ id: 'in-1', threadId: 't-1', labelIds: ['INBOX', 'UNREAD'] }],
        messagesDeleted: [{ id: 'gone-1', threadId: undefined, labelIds: [] }],
        labelsAdded: [],
        labelsRemoved: [{ id: 'in-2', threadId: undefined, labelIds: ['INBOX'] }],
        historyId: '180',
        moreChanges: false,
      });
    });

    it('keeps every change when no labels are given, and reads every page', async () => {
      mockHistoryList
        .mockResolvedValueOnce({
          data: { historyId: '300', nextPageToken: 'page-2', history: [{ id: '201', messagesAdded: [{ message: { id: 'a', labelIds: ['SENT'] } }] }] },
        })
        .mockResolvedValueOnce({
          data: { historyId: '300', history: [{ id: '202', messagesAdded: [{ message: { id: 'b', labelIds: ['DRAFT'] } }] }] },
        });

      const changes = await service.listMailboxChanges(USER_ID, '200');

      expect(mockHistoryList.mock.calls[1][0].pageToken).toBe('page-2');
      expect(changes.messagesAdded.map((change) => change.id)).toEqual(['a', 'b']);
      expect(changes.historyId).toBe('300');
    });

    it('stops at the limit and resumes from the last history record read', async () => {
      mockHistoryList.mockResolvedValue({
        data: {
          historyId: '999',
          nextPageToken: 'more',
          history: [
            { id: '301', messagesAdded: [{ message: { id: 'a', labelIds: ['INBOX'] } }] },
            { id: '302', messagesAdded: [{ message: { id: 'b', labelIds: ['INBOX'] } }] },
            { id: '303', messagesAdded: [{ message: { id: 'c', labelIds: ['INBOX'] } }] },
          ],
        },
      });

      const changes = await service.listMailboxChanges(USER_ID, '300', { maxChanges: 2 });

      expect(mockHistoryList).toHaveBeenCalledTimes(1);
      expect(changes.messagesAdded.map((change) => change.id)).toEqual(['a', 'b']);
      expect(changes.moreChanges).toBe(true);
      expect(changes.historyId).toBe('302');
    });

    it('throws GOOGLE_GMAIL_HISTORY_EXPIRED when Gmail no longer has the history', async () => {
      mockHistoryList.mockRejectedValue(googleError(404));
      await expect(service.listMailboxChanges(USER_ID, '1')).rejects.toMatchObject({ code: 'GOOGLE_GMAIL_HISTORY_EXPIRED' });
    });
  });

  describe('GmailService.watchMailbox saves where changes start', () => {
    let service: GmailService;

    beforeEach(() => {
      process.env.GOOGLE_PUBSUB_TOPIC = TOPIC;
      const auth = { getAuthorizedClient: jest.fn(async () => ({})) };
      const context: any = {
        partner: { key: 'reactory' },
        getService: jest.fn((id: string) => (id === 'google.GoogleAuthService@1.0.0' ? auth : null)),
      };
      service = new GmailService({} as any, context);
      mockGetProfile.mockResolvedValue({ data: { emailAddress: 'Person@Example.com' } });
      mockGmailWatch.mockResolvedValue({ data: { historyId: '5000', expiration: String(Date.UTC(2027, 0, 1)) } });
    });

    it('starts a new watch at the watch, with its labels and the client it was made in', async () => {
      await service.watchMailbox(USER_ID, ['INBOX', 'IMPORTANT']);

      const update = Channel.findOneAndUpdate.mock.calls[0][1];
      expect(update).toMatchObject({ syncCursor: '5000', labelIds: ['INBOX', 'IMPORTANT'], partnerKey: 'reactory' });
    });

    it('keeps the saved point when renewing a running watch on the same mailbox', async () => {
      Channel.findOne.mockResolvedValue({ active: true, syncCursor: '4200', googleEmail: 'person@example.com' });
      await service.watchMailbox(USER_ID, []);
      expect(Channel.findOneAndUpdate.mock.calls[0][1].syncCursor).toBe('4200');
    });

    it.each([
      ['a stopped watch', { active: false, syncCursor: '4200', googleEmail: 'person@example.com' }],
      ['another mailbox', { active: true, syncCursor: '4200', googleEmail: 'other@example.com' }],
    ])('starts again at the watch after %s', async (_label, previous) => {
      Channel.findOne.mockResolvedValue(previous);
      await service.watchMailbox(USER_ID, []);
      expect(Channel.findOneAndUpdate.mock.calls[0][1].syncCursor).toBe('5000');
    });
  });

  describe('CalendarService', () => {
    let service: CalendarService;

    beforeEach(() => {
      process.env.GOOGLE_WEBHOOK_BASE_URL = 'https://api.example.com';
      const auth = { getAuthorizedClient: jest.fn(async () => ({})) };
      const redis = { get: jest.fn(async () => null), set: jest.fn(async () => undefined), del: jest.fn(async () => undefined) };
      const context: any = {
        partner: { key: 'reactory' },
        getService: jest.fn((id: string) => {
          if (id === 'google.GoogleAuthService@1.0.0') return auth;
          if (id === 'core.RedisService@1.0.0') return redis;
          return null;
        }),
      };
      service = new CalendarService({} as any, context);
      mockEventsWatch.mockResolvedValue({ data: { resourceId: 'resource-1', expiration: String(Date.UTC(2027, 0, 1)) } });
    });

    it('pages to a first sync token asking only for the tokens', async () => {
      mockEventsList
        .mockResolvedValueOnce({ data: { nextPageToken: 'page-2' } })
        .mockResolvedValueOnce({ data: { nextSyncToken: 'sync-1' } });

      await expect(service.getEventsSyncToken(USER_ID, 'primary')).resolves.toBe('sync-1');
      expect(mockEventsList.mock.calls[0][0]).toEqual({
        calendarId: 'primary',
        maxResults: 2500,
        pageToken: undefined,
        fields: 'nextPageToken,nextSyncToken',
      });
      expect(mockEventsList.mock.calls[1][0].pageToken).toBe('page-2');
    });

    it('lists changed events with what a workflow needs, and the next token', async () => {
      mockEventsList
        .mockResolvedValueOnce({
          data: {
            nextPageToken: 'page-2',
            items: [
              {
                id: 'e-1',
                status: 'confirmed',
                summary: 'Planning',
                start: { dateTime: '2026-12-22T09:00:00Z' },
                end: { dateTime: '2026-12-22T10:00:00Z' },
                updated: '2026-12-21T08:00:00Z',
                htmlLink: 'https://calendar.example/e-1',
                attendees: [{ email: 'someone@example.com' }],
              },
            ],
          },
        })
        .mockResolvedValueOnce({ data: { nextSyncToken: 'sync-2', items: [{ id: 'e-2', status: 'cancelled' }, { id: 'e-3', start: { date: '2026-12-24' } }] } });

      const changes = await service.listChangedEvents(USER_ID, 'primary', 'sync-1', { maxEvents: 2 });

      expect(mockEventsList.mock.calls[0][0]).toEqual({ calendarId: 'primary', syncToken: 'sync-1', pageToken: undefined, maxResults: 250 });
      expect(changes).toEqual({
        events: [
          {
            id: 'e-1',
            status: 'confirmed',
            summary: 'Planning',
            start: '2026-12-22T09:00:00Z',
            end: '2026-12-22T10:00:00Z',
            updated: '2026-12-21T08:00:00Z',
            htmlLink: 'https://calendar.example/e-1',
            recurringEventId: undefined,
          },
          {
            id: 'e-2',
            status: 'cancelled',
            summary: undefined,
            start: undefined,
            end: undefined,
            updated: undefined,
            htmlLink: undefined,
            recurringEventId: undefined,
          },
        ],
        totalChanged: 3,
        truncated: true,
        nextSyncToken: 'sync-2',
      });
    });

    it('throws GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED when Google drops the token', async () => {
      mockEventsList.mockRejectedValue(googleError(410));
      await expect(service.listChangedEvents(USER_ID, 'primary', 'old')).rejects.toMatchObject({
        code: 'GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED',
      });
    });

    it('gives a new watch no token yet, and records the client it was made in', async () => {
      await service.watchEvents(USER_ID, 'primary');
      expect(Channel.findOneAndUpdate.mock.calls[0][1]).toMatchObject({ syncCursor: null, partnerKey: 'reactory' });
    });

    it('keeps the token when renewing a running watch', async () => {
      Channel.findOne.mockResolvedValue({ channelId: 'old', resourceId: 'r', active: true, syncCursor: 'sync-9' });
      await service.watchEvents(USER_ID, 'primary');
      expect(Channel.findOneAndUpdate.mock.calls[0][1].syncCursor).toBe('sync-9');
    });
  });

  describe('the changes workflows', () => {
    const parser = new YamlFlowParser();
    const parse = (name: string) => parser.parseFromFile(resolve(__dirname, '..', 'workflows', `${name}.yaml`));

    it.each([
      ['GmailChangesWorkflow', ['service', 'userId', 'emailAddress', 'messagesAdded', 'changeCount', 'missedChanges']],
      ['CalendarChangesWorkflow', ['service', 'userId', 'calendarId', 'events', 'totalChanged', 'missedChanges']],
    ])('%s parses, is registered, and takes the inputs the service sends', (name, inputs) => {
      const result = parse(name);

      expect(result.errors).toEqual([]);
      expect(result.success).toBe(true);
      expect(WORKFLOW_NAMES).toContain(name);
      expect(`${result.workflow!.nameSpace}.${result.workflow!.name}@${result.workflow!.version}`).toBe(
        name === 'GmailChangesWorkflow' ? GMAIL_CHANGES_WORKFLOW : CALENDAR_CHANGES_WORKFLOW,
      );
      expect(Object.keys((result.workflow as any).inputs)).toEqual(expect.arrayContaining(inputs));
      // The message is resolved when the workflow runs, not when it is parsed.
      expect(JSON.stringify(result.workflow!.steps)).toContain('${input.');
    });
  });
});
