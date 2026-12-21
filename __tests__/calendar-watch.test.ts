/**
 * Regression tests for Calendar push notifications.
 *
 * `CalendarService.watchEvents` used to register `/api/google/webhooks/pubsub` (the
 * module serves `/google/webhooks/...`), sent the shared Pub/Sub token as every
 * channel's token, returned Google's response (token included), and upserted on
 * `resourceId: calendarId` while storing Google's resource id, so every call added
 * a record. Calendar's header-only notifications were dropped by the Pub/Sub route.
 * Nothing called it.
 *
 * These tests cover the channel a user gets per calendar, renewal without a gap,
 * stopping, and the `POST /google/webhooks/calendar` route's checks. `googleapis`
 * and the channel model are mocked; no call reaches Google or MongoDB.
 */

import express from 'express';
import request from 'supertest';
import { CalendarService } from '../services/CalendarService';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import webhookRoutes, { CALENDAR_NOTIFICATION_LIMIT } from '../routes/webhooks';
import {
  calendarPushAddress,
  channelTokensMatch,
  readCalendarNotification,
} from '../utils/calendar-push';

jest.mock('../models/GoogleWebhookChannel');
// The route's rate limiter reaches core.RateLimiterService through a server context.
const mockCheckLimit = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: jest.fn(async () => ({
    getService: (id: string) => (id === 'core.RateLimiterService@1.0.0' ? { checkLimit: mockCheckLimit } : null),
  })),
}));
const mockEventsWatch = jest.fn();
const mockChannelsStop = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    calendar: jest.fn(() => ({
      events: { watch: mockEventsWatch },
      channels: { stop: mockChannelsStop },
    })),
  },
}));

const Channel = GoogleWebhookChannel as unknown as {
  findOne: jest.Mock;
  find: jest.Mock;
  findOneAndUpdate: jest.Mock;
  updateOne: jest.Mock;
};

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const EXPIRES_AT = Date.UTC(2027, 0, 8, 12, 0, 0);

const googleError = (status: number) => Object.assign(new Error(`Google answered ${status}`), { response: { status } });

describe('Calendar push notifications', () => {
  const originalEnv = process.env;
  let auth: { getAuthorizedClient: jest.Mock };
  let service: CalendarService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      GOOGLE_WEBHOOK_BASE_URL: 'https://api.example.com/',
      GOOGLE_PUBSUB_VERIFICATION_TOKEN: 'shared-pubsub-token',
    };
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
    service = new CalendarService({} as any, context);

    Channel.findOne.mockResolvedValue(null);
    Channel.find.mockResolvedValue([]);
    Channel.findOneAndUpdate.mockResolvedValue({});
    Channel.updateOne.mockResolvedValue({});
    mockEventsWatch.mockResolvedValue({
      data: { kind: 'api#channel', resourceId: 'google-resource-1', expiration: String(EXPIRES_AT), token: 'echoed' },
    });
    mockChannelsStop.mockResolvedValue({});
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('watchEvents', () => {
    it('refuses without a public https address and registers nothing', async () => {
      delete process.env.GOOGLE_WEBHOOK_BASE_URL;
      await expect(service.watchEvents(USER_ID, 'primary')).rejects.toMatchObject({ code: 'GOOGLE_WEBHOOK_NOT_CONFIGURED' });

      process.env.GOOGLE_WEBHOOK_BASE_URL = 'http://api.example.com';
      await expect(service.watchEvents(USER_ID, 'primary')).rejects.toMatchObject({ code: 'GOOGLE_WEBHOOK_NOT_CONFIGURED' });

      expect(auth.getAuthorizedClient).not.toHaveBeenCalled();
      expect(mockEventsWatch).not.toHaveBeenCalled();
      expect(Channel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('registers the module route with a token of its own and keeps one record per calendar', async () => {
      const result = await service.watchEvents(USER_ID, 'team@group.calendar.google.com');

      expect(auth.getAuthorizedClient).toHaveBeenCalledWith(USER_ID);
      const watchCall = mockEventsWatch.mock.calls[0][0];
      expect(watchCall.calendarId).toBe('team@group.calendar.google.com');
      expect(watchCall.requestBody).toMatchObject({
        type: 'web_hook',
        address: 'https://api.example.com/google/webhooks/calendar',
      });
      expect(watchCall.requestBody.token).toMatch(/^[0-9a-f]{64}$/);
      expect(watchCall.requestBody.token).not.toBe('shared-pubsub-token');

      expect(Channel.findOneAndUpdate).toHaveBeenCalledTimes(1);
      const [filter, update, options] = Channel.findOneAndUpdate.mock.calls[0];
      expect(filter).toEqual({ userId: USER_ID, service: 'calendar', calendarId: 'team@group.calendar.google.com' });
      expect(update).toMatchObject({
        channelId: watchCall.requestBody.id,
        token: watchCall.requestBody.token,
        resourceId: 'google-resource-1',
        calendarId: 'team@group.calendar.google.com',
        active: true,
      });
      expect(update.expiration).toEqual(new Date(EXPIRES_AT));
      expect(options).toMatchObject({ upsert: true });

      expect(result).toEqual({
        calendarId: 'team@group.calendar.google.com',
        channelId: watchCall.requestBody.id,
        expiration: new Date(EXPIRES_AT).toISOString(),
        renewed: false,
      });
      expect(JSON.stringify(result)).not.toContain(watchCall.requestBody.token);
      expect(mockChannelsStop).not.toHaveBeenCalled();
    });

    it('uses a new channel id and token each time', async () => {
      await service.watchEvents(USER_ID, 'primary');
      await service.watchEvents(USER_ID, 'primary');
      const [first, second] = mockEventsWatch.mock.calls.map((call) => call[0].requestBody);
      expect(first.id).not.toBe(second.id);
      expect(first.token).not.toBe(second.token);
    });

    it('renews by replacing the record first and then stopping the old channel', async () => {
      Channel.findOne.mockResolvedValue({ channelId: 'old-channel', resourceId: 'old-resource', active: true });

      const result = await service.watchEvents(USER_ID, 'primary');

      expect(result.renewed).toBe(true);
      expect(mockChannelsStop).toHaveBeenCalledWith({ requestBody: { id: 'old-channel', resourceId: 'old-resource' } });
      expect(Channel.findOneAndUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockChannelsStop.mock.invocationCallOrder[0]);
    });

    it('still succeeds when the old channel cannot be stopped', async () => {
      Channel.findOne.mockResolvedValue({ channelId: 'old-channel', resourceId: 'old-resource', active: true });
      mockChannelsStop.mockRejectedValue(googleError(500));

      await expect(service.watchEvents(USER_ID, 'primary')).resolves.toMatchObject({ renewed: true });
    });

    it('stops the new channel at Google when its record cannot be written', async () => {
      Channel.findOneAndUpdate.mockRejectedValue(new Error('database unavailable'));

      await expect(service.watchEvents(USER_ID, 'primary')).rejects.toThrow('database unavailable');

      const created = mockEventsWatch.mock.calls[0][0].requestBody;
      expect(mockChannelsStop).toHaveBeenCalledWith({ requestBody: { id: created.id, resourceId: 'google-resource-1' } });
    });
  });

  describe('stopWatchingEvents', () => {
    it('stops each active channel for the calendar and deactivates its record', async () => {
      Channel.find.mockResolvedValue([{ _id: 'record-1', channelId: 'channel-1', resourceId: 'resource-1' }]);

      await expect(service.stopWatchingEvents(USER_ID, 'primary')).resolves.toBe(true);

      expect(Channel.find).toHaveBeenCalledWith({ userId: USER_ID, service: 'calendar', calendarId: 'primary', active: true });
      expect(mockChannelsStop).toHaveBeenCalledWith({ requestBody: { id: 'channel-1', resourceId: 'resource-1' } });
      expect(Channel.updateOne).toHaveBeenCalledWith({ _id: 'record-1' }, { active: false });
    });

    it('answers false without calling Google when nothing is watched', async () => {
      await expect(service.stopWatchingEvents(USER_ID, 'primary')).resolves.toBe(false);
      expect(auth.getAuthorizedClient).not.toHaveBeenCalled();
      expect(mockChannelsStop).not.toHaveBeenCalled();
    });

    it('counts a 404 as already stopped', async () => {
      Channel.find.mockResolvedValue([{ _id: 'record-1', channelId: 'channel-1', resourceId: 'resource-1' }]);
      mockChannelsStop.mockRejectedValue(googleError(404));

      await expect(service.stopWatchingEvents(USER_ID, 'primary')).resolves.toBe(true);
      expect(Channel.updateOne).toHaveBeenCalledWith({ _id: 'record-1' }, { active: false });
    });

    it('keeps the record active and throws when Google refuses', async () => {
      Channel.find.mockResolvedValue([{ _id: 'record-1', channelId: 'channel-1', resourceId: 'resource-1' }]);
      mockChannelsStop.mockRejectedValue(googleError(403));

      await expect(service.stopWatchingEvents(USER_ID, 'primary')).rejects.toThrow('Google answered 403');
      expect(Channel.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('POST /google/webhooks/calendar', () => {
    const TOKEN = 'a'.repeat(64);
    let audit: { logWebhookEvent: jest.Mock };
    let changes: { processCalendarNotification: jest.Mock };
    let app: express.Express;
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    const storedChannel = (overrides: Record<string, unknown> = {}) => ({
      userId: USER_ID,
      channelId: 'channel-1',
      resourceId: 'resource-1',
      calendarId: 'primary',
      service: 'calendar',
      token: TOKEN,
      active: true,
      ...overrides,
    });

    const notify = (headers: Record<string, string>) => {
      const call = request(app).post('/google/webhooks/calendar');
      Object.entries(headers).forEach(([name, value]) => call.set(name, value));
      return call;
    };

    const validHeaders = (overrides: Record<string, string> = {}) => ({
      'X-Goog-Channel-ID': 'channel-1',
      'X-Goog-Channel-Token': TOKEN,
      'X-Goog-Resource-ID': 'resource-1',
      'X-Goog-Resource-State': 'exists',
      'X-Goog-Message-Number': '7',
      ...overrides,
    });

    beforeEach(() => {
      audit = { logWebhookEvent: jest.fn(async () => undefined) };
      changes = { processCalendarNotification: jest.fn(async () => ({ outcome: 'started' })) };
      const routeContext = {
        getService: jest.fn((id: string) => {
          if (id === 'google.GoogleAuditService@1.0.0') return audit;
          if (id === 'google.GoogleChangeService@1.0.0') return changes;
          return null;
        }),
      };
      app = express();
      app.use((req, _res, next) => {
        (req as any).context = routeContext;
        next();
      });
      app.use('/google/webhooks', webhookRoutes);
      Channel.findOne.mockResolvedValue(storedChannel());
      mockCheckLimit.mockResolvedValue({ allowed: true, remaining: 599, resetIn: 60 });
    });

    it('counts each notification through core.RateLimiterService, per source address', async () => {
      await notify(validHeaders());

      expect(mockCheckLimit).toHaveBeenCalledTimes(1);
      const [key, max, windowSeconds, identifierType] = mockCheckLimit.mock.calls[0];
      expect(key).toMatch(/^google:webhooks:calendar:/);
      expect([max, windowSeconds, identifierType]).toEqual([
        CALENDAR_NOTIFICATION_LIMIT.limit,
        CALENDAR_NOTIFICATION_LIMIT.windowMs / 1000,
        'ip',
      ]);
    });

    it('answers 429 over the limit, before reading the channel', async () => {
      mockCheckLimit.mockResolvedValue({ allowed: false, remaining: 0, resetIn: 60 });

      const res = await notify(validHeaders());

      expect(res.status).toBe(429);
      expect(Channel.findOne).not.toHaveBeenCalled();
      expect(changes.processCalendarNotification).not.toHaveBeenCalled();
    });

    it('records a change on a known channel and hands it to the change service', async () => {
      const res = await notify(validHeaders());
      await settle();

      expect(res.status).toBe(200);
      expect(Channel.findOne).toHaveBeenCalledWith({ channelId: 'channel-1', service: 'calendar' });
      const change = {
        service: 'calendar',
        userId: USER_ID,
        calendarId: 'primary',
        channelId: 'channel-1',
        resourceState: 'exists',
        messageNumber: 7,
      };
      expect(audit.logWebhookEvent).toHaveBeenCalledWith('calendar', change);
      expect(changes.processCalendarNotification).toHaveBeenCalledWith(storedChannel(), 'exists');
    });

    it('does not record the first sync message, and lets the change service get a sync token', async () => {
      const res = await notify(validHeaders({ 'X-Goog-Resource-State': 'sync', 'X-Goog-Message-Number': '1' }));
      await settle();

      expect(res.status).toBe(200);
      expect(audit.logWebhookEvent).not.toHaveBeenCalled();
      expect(changes.processCalendarNotification).toHaveBeenCalledWith(storedChannel(), 'sync');
    });

    it('still answers 200 when the changes cannot be processed', async () => {
      changes.processCalendarNotification.mockRejectedValue(new Error('Calendar unavailable'));

      const res = await notify(validHeaders());
      await settle();

      expect(res.status).toBe(200);
      expect(changes.processCalendarNotification).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a wrong token', { 'X-Goog-Channel-Token': 'b'.repeat(64) }],
      ['the shared Pub/Sub token', { 'X-Goog-Channel-Token': 'shared-pubsub-token' }],
      ['no token', { 'X-Goog-Channel-Token': '' }],
      ['another resource id', { 'X-Goog-Resource-ID': 'resource-2' }],
    ])('refuses %s with 403', async (_label, overrides) => {
      const res = await notify(validHeaders(overrides as Record<string, string>));

      expect(res.status).toBe(403);
      expect(audit.logWebhookEvent).not.toHaveBeenCalled();
      expect(changes.processCalendarNotification).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown or stopped channel', async () => {
      Channel.findOne.mockResolvedValueOnce(null);
      expect((await notify(validHeaders())).status).toBe(404);

      Channel.findOne.mockResolvedValueOnce(storedChannel({ active: false }));
      expect((await notify(validHeaders())).status).toBe(404);

      expect(changes.processCalendarNotification).not.toHaveBeenCalled();
    });

    it('answers 400 without a channel id', async () => {
      const res = await notify({ 'X-Goog-Resource-State': 'exists' });
      expect(res.status).toBe(400);
      expect(Channel.findOne).not.toHaveBeenCalled();
    });

    it('answers 503, which Google retries, when the channel cannot be read', async () => {
      Channel.findOne.mockRejectedValue(new Error('database unavailable'));
      expect((await notify(validHeaders())).status).toBe(503);
    });

    it('still acknowledges a valid change when the audit write fails', async () => {
      audit.logWebhookEvent.mockRejectedValue(new Error('audit unavailable'));
      expect((await notify(validHeaders())).status).toBe(200);
    });
  });

  describe('helpers', () => {
    it('builds the address from the base without a trailing slash', () => {
      expect(calendarPushAddress('https://api.example.com//')).toBe('https://api.example.com/google/webhooks/calendar');
      expect(calendarPushAddress('https://example.com/reactory')).toBe('https://example.com/reactory/google/webhooks/calendar');
    });

    it('reads the notification headers', () => {
      expect(
        readCalendarNotification({
          'x-goog-channel-id': ['channel-1'],
          'x-goog-channel-token': 'token',
          'x-goog-resource-id': 'resource-1',
          'x-goog-resource-state': 'not_exists',
          'x-goog-message-number': 'abc',
        }),
      ).toEqual({
        channelId: 'channel-1',
        token: 'token',
        resourceId: 'resource-1',
        resourceState: 'not_exists',
        messageNumber: undefined,
      });
    });

    it('never matches an empty token', () => {
      expect(channelTokensMatch('', '')).toBe(false);
      expect(channelTokensMatch(undefined, undefined)).toBe(false);
      expect(channelTokensMatch('abc', 'abcd')).toBe(false);
      expect(channelTokensMatch('abc', 'abc')).toBe(true);
    });
  });
});
