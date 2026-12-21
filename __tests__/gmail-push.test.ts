/**
 * Regression tests for Gmail push notifications.
 *
 * `gmailWatchMailbox(labelIds)` called `GmailService.watchMailbox(userId,
 * labelIds)`, but the service took `(userId, topicName, labelIds)`: the labels
 * became the topic and the watch had none. Gmail's notifications name only the
 * mailbox address, and nothing mapped that to a user; the Pub/Sub route called
 * `logWebhookEvent` with three arguments, so its audit entry had no valid user,
 * and it accepted any request when no verification token was set.
 *
 * `googleapis`, the channel model and the server context are mocked; no call
 * reaches Google, MongoDB or Redis.
 */

import express from 'express';
import request from 'supertest';
import { GmailService } from '../services/GmailService';
import GmailResolver from '../graphql/resolvers/GmailResolver';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import webhookRoutes, { PUBSUB_NOTIFICATION_LIMIT } from '../routes/webhooks';
import { gmailPushTopic, readGmailNotification } from '../utils/gmail-push';

jest.mock('../models/GoogleWebhookChannel');
// The routes' rate limiters reach core.RateLimiterService through a server context.
const mockCheckLimit = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: jest.fn(async () => ({
    getService: (id: string) => (id === 'core.RateLimiterService@1.0.0' ? { checkLimit: mockCheckLimit } : null),
  })),
}));
const mockWatch = jest.fn();
const mockStop = jest.fn();
const mockGetProfile = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    gmail: jest.fn(() => ({ users: { watch: mockWatch, stop: mockStop, getProfile: mockGetProfile } })),
  },
}));

const Channel = GoogleWebhookChannel as unknown as { find: jest.Mock; findOneAndUpdate: jest.Mock };

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const OTHER_USER_ID = '64b7f0c2a1b2c3d4e5f60719';
const TOPIC = 'projects/example-project/topics/gmail-push';
const PUSH_TOKEN = 'p'.repeat(40);
const EXPIRES_AT = Date.UTC(2027, 0, 8, 12, 0, 0);

describe('Gmail push notifications', () => {
  const originalEnv = process.env;
  let auth: { getAuthorizedClient: jest.Mock };
  let service: GmailService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, GOOGLE_PUBSUB_TOPIC: TOPIC, GOOGLE_PUBSUB_VERIFICATION_TOKEN: PUSH_TOKEN };
    auth = { getAuthorizedClient: jest.fn(async (userId: string) => ({ authorizedFor: userId })) };
    const redis = { get: jest.fn(async () => null), set: jest.fn(async () => undefined), del: jest.fn(async () => undefined) };
    const context: any = {
      user: { _id: 'context-user' },
      getService: jest.fn((id: string) => {
        if (id === 'google.GoogleAuthService@1.0.0') return auth;
        if (id === 'core.RedisService@1.0.0') return redis;
        return null;
      }),
    };
    service = new GmailService({} as any, context);

    mockGetProfile.mockResolvedValue({ data: { emailAddress: 'Person@Example.com', historyId: '100' } });
    mockWatch.mockResolvedValue({ data: { historyId: '12345', expiration: String(EXPIRES_AT) } });
    mockStop.mockResolvedValue({});
    Channel.findOneAndUpdate.mockResolvedValue({});
    Channel.find.mockResolvedValue([]);
    mockCheckLimit.mockResolvedValue({ allowed: true, remaining: 599, resetIn: 60 });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('watching a mailbox', () => {
    it('gmailWatchMailbox passes its labels as labels and uses the configured topic', async () => {
      const resolverContext: any = {
        user: { _id: USER_ID },
        hasRole: () => true,
        getService: () => service,
      };
      const historyId = await (GmailResolver as any).prototype.watchMailbox.call(
        GmailResolver.prototype,
        {},
        { labelIds: ['IMPORTANT'] },
        resolverContext,
      );

      expect(historyId).toBe('12345');
      expect(mockWatch).toHaveBeenCalledWith({
        userId: 'me',
        requestBody: { topicName: TOPIC, labelIds: ['IMPORTANT'] },
      });
    });

    it('watches the inbox when no labels are given', async () => {
      await service.watchMailbox(USER_ID, null as any);
      expect(mockWatch.mock.calls[0][0].requestBody.labelIds).toEqual(['INBOX']);
    });

    it('records the mailbox address, so notifications can be matched to the user', async () => {
      await service.watchMailbox(USER_ID, []);

      expect(auth.getAuthorizedClient).toHaveBeenCalledWith(USER_ID);
      const [filter, update, options] = Channel.findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ userId: USER_ID, service: 'gmail' });
      expect(update).toMatchObject({
        service: 'gmail',
        googleEmail: 'person@example.com',
        resourceId: '12345',
        token: TOPIC,
        active: true,
      });
      expect(update.expiration).toEqual(new Date(EXPIRES_AT));
      expect(options).toMatchObject({ upsert: true });
    });

    it('uses a topic given by the caller', async () => {
      await service.watchMailbox(USER_ID, [], 'projects/other/topics/mail');
      expect(mockWatch.mock.calls[0][0].requestBody.topicName).toBe('projects/other/topics/mail');
    });

    it.each([
      ['no topic', undefined],
      ['a bare topic name', 'gmail-push'],
    ])('refuses %s before calling Google', async (_label, topic) => {
      if (topic === undefined) delete process.env.GOOGLE_PUBSUB_TOPIC;
      else process.env.GOOGLE_PUBSUB_TOPIC = topic;

      await expect(service.watchMailbox(USER_ID, [])).rejects.toMatchObject({ code: 'GOOGLE_PUBSUB_NOT_CONFIGURED' });
      expect(auth.getAuthorizedClient).not.toHaveBeenCalled();
      expect(mockWatch).not.toHaveBeenCalled();
    });

    it('stops the watch again when its record cannot be written', async () => {
      Channel.findOneAndUpdate.mockRejectedValue(new Error('database unavailable'));

      await expect(service.watchMailbox(USER_ID, [])).rejects.toThrow('database unavailable');
      expect(mockStop).toHaveBeenCalledWith({ userId: 'me' });
    });
  });

  describe('POST /google/webhooks/pubsub', () => {
    let audit: { logWebhookEvent: jest.Mock };
    let changes: { processMailboxNotification: jest.Mock };
    let app: express.Express;

    const pushBody = (data: Record<string, unknown> | string) => ({
      message: {
        data: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64'),
        messageId: 'm-1',
        publishTime: '2026-12-21T08:00:00Z',
      },
      subscription: 'projects/example-project/subscriptions/gmail-push',
    });

    const notify = (body: unknown, token: string | null = PUSH_TOKEN) =>
      request(app)
        .post(`/google/webhooks/pubsub${token === null ? '' : `?token=${token}`}`)
        .send(body as any);

    const channelFor = (userId: string) => ({ userId, service: 'gmail', googleEmail: 'person@example.com', active: true });

    beforeEach(() => {
      audit = { logWebhookEvent: jest.fn(async () => undefined) };
      changes = { processMailboxNotification: jest.fn(async () => ({ outcome: 'started' })) };
      const routeContext = {
        getService: jest.fn((id: string) => {
          if (id === 'google.GoogleAuditService@1.0.0') return audit;
          if (id === 'google.GoogleChangeService@1.0.0') return changes;
          return null;
        }),
      };
      app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).context = routeContext;
        next();
      });
      app.use('/google/webhooks', webhookRoutes);
    });

    it('records the change and hands it to the change service for each user watching the mailbox', async () => {
      const channels = [channelFor(USER_ID), channelFor(OTHER_USER_ID)];
      Channel.find.mockResolvedValue(channels);

      const res = await notify(pushBody({ emailAddress: 'Person@Example.com', historyId: 987 }));
      await new Promise((resolve) => setImmediate(resolve));

      expect(res.status).toBe(204);
      expect(Channel.find).toHaveBeenCalledWith({ service: 'gmail', googleEmail: 'person@example.com', active: true });
      const change = (userId: string) => ({
        service: 'gmail',
        userId,
        emailAddress: 'person@example.com',
        historyId: '987',
        messageId: 'm-1',
        publishTime: '2026-12-21T08:00:00Z',
      });
      expect(audit.logWebhookEvent).toHaveBeenCalledWith('gmail', {
        ...change(USER_ID),
        subscription: 'projects/example-project/subscriptions/gmail-push',
      });
      const notification = {
        emailAddress: 'person@example.com',
        historyId: '987',
        messageId: 'm-1',
        publishTime: '2026-12-21T08:00:00Z',
        subscription: 'projects/example-project/subscriptions/gmail-push',
      };
      expect(changes.processMailboxNotification.mock.calls).toEqual([
        [channels[0], notification],
        [channels[1], notification],
      ]);
    });

    it('still acknowledges when the changes cannot be processed', async () => {
      Channel.find.mockResolvedValue([channelFor(USER_ID)]);
      changes.processMailboxNotification.mockRejectedValue(new Error('Gmail unavailable'));

      const res = await notify(pushBody({ emailAddress: 'person@example.com', historyId: 2 }));
      await new Promise((resolve) => setImmediate(resolve));

      expect(res.status).toBe(204);
      expect(changes.processMailboxNotification).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['no token', null],
      ['a wrong token', 'w'.repeat(40)],
    ])('refuses %s with 403', async (_label, token) => {
      const res = await notify(pushBody({ emailAddress: 'person@example.com', historyId: 1 }), token);
      expect(res.status).toBe(403);
      expect(Channel.find).not.toHaveBeenCalled();
    });

    it('refuses everything when no verification token is configured', async () => {
      delete process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN;
      const res = await notify(pushBody({ emailAddress: 'person@example.com', historyId: 1 }), 'anything');
      expect(res.status).toBe(403);
      expect(Channel.find).not.toHaveBeenCalled();
    });

    it.each([
      ['no message', {}],
      ['data that is not JSON', pushBody('not json')],
      ['no mailbox address', pushBody({ historyId: 1 })],
    ])('acknowledges %s without looking anything up, so Pub/Sub does not resend it', async (_label, body) => {
      const res = await notify(body);
      expect(res.status).toBe(204);
      expect(Channel.find).not.toHaveBeenCalled();
    });

    it('acknowledges a mailbox nobody watches', async () => {
      const res = await notify(pushBody({ emailAddress: 'someone@example.com', historyId: 1 }));
      expect(res.status).toBe(204);
      expect(changes.processMailboxNotification).not.toHaveBeenCalled();
    });

    it('answers 503, which Pub/Sub retries, when the channels cannot be read', async () => {
      Channel.find.mockRejectedValue(new Error('database unavailable'));
      const res = await notify(pushBody({ emailAddress: 'person@example.com', historyId: 1 }));
      expect(res.status).toBe(503);
    });

    it('still acknowledges a valid change when the audit write fails', async () => {
      Channel.find.mockResolvedValue([channelFor(USER_ID)]);
      audit.logWebhookEvent.mockRejectedValue(new Error('audit unavailable'));
      const res = await notify(pushBody({ emailAddress: 'person@example.com', historyId: 1 }));
      expect(res.status).toBe(204);
    });

    it('counts notifications through core.RateLimiterService and answers 429 over the limit', async () => {
      mockCheckLimit.mockResolvedValue({ allowed: false, remaining: 0, resetIn: 60 });

      const res = await notify(pushBody({ emailAddress: 'person@example.com', historyId: 1 }));

      expect(res.status).toBe(429);
      expect(Channel.find).not.toHaveBeenCalled();
      const [key, max, windowSeconds, identifierType] = mockCheckLimit.mock.calls[0];
      expect(key).toMatch(/^google:webhooks:pubsub:/);
      expect([max, windowSeconds, identifierType]).toEqual([
        PUBSUB_NOTIFICATION_LIMIT.limit,
        PUBSUB_NOTIFICATION_LIMIT.windowMs / 1000,
        'ip',
      ]);
    });
  });

  describe('helpers', () => {
    it('accepts only a full topic name', () => {
      expect(gmailPushTopic(TOPIC)).toBe(TOPIC);
      expect(() => gmailPushTopic('projects/x/topics/')).toThrow('full topic name');
    });

    it('reads a notification and lower-cases its mailbox', () => {
      expect(
        readGmailNotification({
          message: {
            data: Buffer.from(JSON.stringify({ emailAddress: ' A@B.com ', historyId: 5 })).toString('base64'),
            message_id: 'm-2',
            publish_time: 't',
          },
        }),
      ).toEqual({ emailAddress: 'a@b.com', historyId: '5', messageId: 'm-2', publishTime: 't', subscription: undefined });
    });
  });
});
