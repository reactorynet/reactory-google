import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { google } from 'googleapis';
import { randomBytes } from 'crypto';
import logger from '@reactory/server-core/logging';
import {
  ICalendarWatch,
  IGoogleCalendar,
  ICalendarEvent,
  ICalendarEventList,
  ICalendarListOptions,
  ICalendarEventInput,
  IFreeBusyResponse,
} from '../types/calendar.types';
import type { ICalendarChanges, ICalendarEventChange } from '../types/changes.types';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import { calendarPushAddress } from '../utils/calendar-push';

/** Changed events one `listChangedEvents` call keeps at most, unless asked for another limit. */
export const MAX_CALENDAR_CHANGES = 500;
/** Pages of changed events read before giving up on reaching the next sync token. */
const MAX_CHANGE_PAGES = 40;
/** Pages of 2,500 events read to reach a first sync token. */
const MAX_SYNC_TOKEN_PAGES = 50;

const eventTime = (time: any): string | undefined => time?.dateTime || time?.date || undefined;

function toEventChange(item: any): ICalendarEventChange {
  return {
    id: String(item?.id || ''),
    status: item?.status || undefined,
    summary: item?.summary || undefined,
    start: eventTime(item?.start),
    end: eventTime(item?.end),
    updated: item?.updated || undefined,
    htmlLink: item?.htmlLink || undefined,
    recurringEventId: item?.recurringEventId || undefined,
  };
}

const CALENDAR_LIST_CACHE_TTL = 600;

/**
 * Public API is **userId-first** (matching GoogleAuthService and the module's
 * resolvers / macros / CLI). `userId` falls back to the execution context user
 * when omitted.
 */
@service({
  id: 'google.CalendarService@1.0.0',
  name: 'CalendarService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Calendar API operations service',
  serviceType: 'data',
  lifeCycle: 'singleton',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'core.RedisService@1.0.0', alias: 'redisService' },
  ],
})
class CalendarService implements Reactory.Service.IReactoryService {
  name: string = 'CalendarService';
  nameSpace: string = 'google';
  version: string = '1.0.0';
  context: Reactory.Server.IReactoryContext;

  constructor(
    _props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.context = context;
  }

  private get authService(): any {
    return this.context.getService('google.GoogleAuthService@1.0.0');
  }

  private _redisService: any;

  private get redisService(): any {
    return this._redisService || this.context.getService('core.RedisService@1.0.0');
  }

  // Bound by the Reactory service container from the `redisService` dependency alias.
  setRedisService(service: any): void {
    this._redisService = service;
  }

  private getUserId(userId?: string): string {
    return String(userId || this.context.user?._id);
  }

  private async getClient(userId?: string) {
    const uid = this.getUserId(userId);
    const authClient = await this.authService.getAuthorizedClient(uid);
    return google.calendar({ version: 'v3', auth: authClient });
  }

  private calendarListCacheKey(userId?: string): string {
    return `google:${this.getUserId(userId)}:calendar:list`;
  }

  async listCalendars(userId?: string): Promise<IGoogleCalendar[]> {
    const cacheKey = this.calendarListCacheKey(userId);
    try {
      const cached = await this.redisService.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch {}

    const calendar = await this.getClient(userId);
    const res = await calendar.calendarList.list({});
    const calendars = (res.data.items || []).map((c: any) => ({
      id: c.id,
      summary: c.summary,
      description: c.description,
      timeZone: c.timeZone,
      backgroundColor: c.backgroundColor,
      foregroundColor: c.foregroundColor,
      accessRole: c.accessRole,
      primary: c.primary,
      selected: c.selected,
    })) as IGoogleCalendar[];

    await this.redisService.set(cacheKey, JSON.stringify(calendars), CALENDAR_LIST_CACHE_TTL).catch(() => {});
    return calendars;
  }

  async getCalendar(userId: string, calendarId: string): Promise<IGoogleCalendar> {
    const calendar = await this.getClient(userId);
    const res = await calendar.calendars.get({ calendarId });
    return {
      id: res.data.id || calendarId,
      summary: res.data.summary || '',
      description: res.data.description || undefined,
      timeZone: res.data.timeZone || undefined,
    };
  }

  async createCalendar(userId: string, name: string, options: any = {}): Promise<IGoogleCalendar> {
    const calendar = await this.getClient(userId);
    const res = await calendar.calendars.insert({
      requestBody: { summary: name, ...options },
    });
    await this.redisService.del(this.calendarListCacheKey(userId)).catch(() => {});
    return {
      id: res.data.id || '',
      summary: res.data.summary || name,
    };
  }

  async deleteCalendar(userId: string, calendarId: string): Promise<void> {
    const calendar = await this.getClient(userId);
    await calendar.calendars.delete({ calendarId });
    await this.redisService.del(this.calendarListCacheKey(userId)).catch(() => {});
  }

  async listEvents(
    userId: string,
    calendarId: string,
    options: ICalendarListOptions = {}
  ): Promise<ICalendarEventList> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.list({
      calendarId,
      timeMin: options.timeMin,
      timeMax: options.timeMax,
      q: options.query,
      maxResults: options.maxResults || 100,
      pageToken: options.pageToken,
      singleEvents: options.singleEvents !== false,
      orderBy: options.orderBy || 'startTime',
      syncToken: options.syncToken,
    });

    return {
      events: (res.data.items || []) as ICalendarEvent[],
      nextPageToken: res.data.nextPageToken || undefined,
      nextSyncToken: res.data.nextSyncToken || undefined,
    };
  }

  async getEvent(userId: string, calendarId: string, eventId: string): Promise<ICalendarEvent> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.get({ calendarId, eventId });
    return res.data as ICalendarEvent;
  }

  async createEvent(userId: string, calendarId: string, event: ICalendarEventInput): Promise<ICalendarEvent> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.insert({
      calendarId,
      requestBody: event as any,
    });
    return res.data as ICalendarEvent;
  }

  async updateEvent(
    userId: string,
    calendarId: string,
    eventId: string,
    event: Partial<ICalendarEventInput>
  ): Promise<ICalendarEvent> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.update({
      calendarId,
      eventId,
      requestBody: event as any,
    });
    return res.data as ICalendarEvent;
  }

  async deleteEvent(userId: string, calendarId: string, eventId: string): Promise<void> {
    const calendar = await this.getClient(userId);
    await calendar.events.delete({ calendarId, eventId });
  }

  async moveEvent(
    userId: string,
    calendarId: string,
    eventId: string,
    destinationCalendarId: string
  ): Promise<ICalendarEvent> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.move({
      calendarId,
      eventId,
      destination: destinationCalendarId,
    });
    return res.data as ICalendarEvent;
  }

  async quickAddEvent(userId: string, calendarId: string, text: string): Promise<ICalendarEvent> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.quickAdd({ calendarId, text });
    return res.data as ICalendarEvent;
  }

  async getFreeBusy(
    userId: string,
    timeMin: string,
    timeMax: string,
    calendars: string[]
  ): Promise<IFreeBusyResponse> {
    const calendar = await this.getClient(userId);
    const res = await calendar.freebusy.query({
      requestBody: {
        timeMin,
        timeMax,
        items: calendars.map((id) => ({ id })),
      },
    });
    return res.data as IFreeBusyResponse;
  }

  async listEventInstances(
    userId: string,
    calendarId: string,
    eventId: string
  ): Promise<ICalendarEvent[]> {
    const calendar = await this.getClient(userId);
    const res = await calendar.events.instances({ calendarId, eventId });
    return (res.data.items || []) as ICalendarEvent[];
  }

  /**
   * Start, or renew, push notifications for one calendar.
   *
   * Google posts to `<GOOGLE_WEBHOOK_BASE_URL>/google/webhooks/calendar` when the
   * calendar's events change (see `routes/webhooks.ts`). Each channel gets its own
   * random token, which the route checks. A user has one channel per calendar:
   * watching again creates a new channel (Google cannot extend one), replaces the
   * record, then stops the old channel at Google, so no change is missed.
   */
  async watchEvents(userId: string, calendarId: string = 'primary'): Promise<ICalendarWatch> {
    const address = calendarPushAddress();
    const calendar = await this.getClient(userId);
    const uid = this.getUserId(userId);
    const watchedId = String(calendarId || 'primary');

    const previous: any = await GoogleWebhookChannel.findOne({
      userId: uid,
      service: 'calendar',
      calendarId: watchedId,
      active: true,
    });

    // Google allows [A-Za-z0-9-_+/=], up to 64 characters.
    const channelId = `calendar-${randomBytes(16).toString('hex')}`;
    const token = randomBytes(32).toString('hex');
    const res = await calendar.events.watch({
      calendarId: watchedId,
      requestBody: { id: channelId, type: 'web_hook', address, token },
    });

    const expiresAt = Number(res.data.expiration);
    const expiration = Number.isFinite(expiresAt) && expiresAt > 0 ? new Date(expiresAt) : undefined;
    const resourceId = String(res.data.resourceId || '');

    try {
      await GoogleWebhookChannel.findOneAndUpdate(
        { userId: uid, service: 'calendar', calendarId: watchedId },
        {
          userId: uid,
          service: 'calendar',
          calendarId: watchedId,
          channelId,
          resourceId,
          // A renewal keeps the sync token; a new watch gets one from its first
          // notification (Google sends `sync` as soon as the channel exists).
          syncCursor: previous?.syncCursor || null,
          partnerKey: (this.context?.partner as any)?.key || null,
          expiration,
          token,
          active: true,
        },
        { upsert: true, new: true },
      );
    } catch (err) {
      // Without a record the route would refuse every notification, so do not
      // leave the new channel running at Google.
      await this.stopChannelQuietly(calendar, channelId, resourceId);
      throw err;
    }

    if (previous?.channelId && previous.channelId !== channelId) {
      await this.stopChannelQuietly(calendar, previous.channelId, previous.resourceId);
    }

    return {
      calendarId: watchedId,
      channelId,
      expiration: expiration ? expiration.toISOString() : null,
      renewed: Boolean(previous),
    };
  }

  /**
   * A sync token for the calendar as it is now, for `listChangedEvents`. Google
   * gives one only at the end of a full listing, so this pages through the
   * calendar asking for nothing but the page and sync tokens.
   */
  async getEventsSyncToken(userId: string, calendarId: string = 'primary'): Promise<string> {
    const calendar = await this.getClient(userId);
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_SYNC_TOKEN_PAGES; page++) {
      const res: any = await calendar.events.list({
        calendarId,
        maxResults: 2500,
        pageToken,
        fields: 'nextPageToken,nextSyncToken',
      });
      if (res.data.nextSyncToken) return String(res.data.nextSyncToken);
      pageToken = res.data.nextPageToken || undefined;
      if (!pageToken) break;
    }
    throw Object.assign(new Error(`Google gave no sync token for calendar ${calendarId}.`), {
      code: 'GOOGLE_CALENDAR_NO_SYNC_TOKEN',
    });
  }

  /**
   * The events of a calendar that changed after `syncToken` was issued,
   * deleted ones included (`status: 'cancelled'`), and the token to use next
   * time. Keeps the first `maxEvents` (`truncated` when there were more;
   * `totalChanged` counts them all). Google drops a token it no longer accepts
   * with 410, thrown as `GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED`.
   */
  async listChangedEvents(
    userId: string,
    calendarId: string,
    syncToken: string,
    options: { maxEvents?: number } = {},
  ): Promise<ICalendarChanges> {
    const calendar = await this.getClient(userId);
    const maxEvents = Math.max(1, Number(options.maxEvents) || MAX_CALENDAR_CHANGES);
    const events: ICalendarEventChange[] = [];
    let totalChanged = 0;
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
      let res: any;
      try {
        res = await calendar.events.list({ calendarId, syncToken, pageToken, maxResults: 250 });
      } catch (err: any) {
        if (Number(err?.response?.status ?? err?.code) === 410) {
          throw Object.assign(new Error(`Google no longer accepts the sync token for calendar ${calendarId}.`), {
            code: 'GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED',
          });
        }
        throw err;
      }
      for (const item of res.data.items || []) {
        totalChanged++;
        if (events.length < maxEvents) events.push(toEventChange(item));
      }
      if (res.data.nextSyncToken) {
        return {
          events,
          totalChanged,
          truncated: totalChanged > events.length,
          nextSyncToken: String(res.data.nextSyncToken),
        };
      }
      pageToken = res.data.nextPageToken || undefined;
      if (!pageToken) break;
    }
    throw Object.assign(new Error(`Google gave no next sync token for calendar ${calendarId}.`), {
      code: 'GOOGLE_CALENDAR_NO_SYNC_TOKEN',
    });
  }

  /**
   * Stop push notifications for one calendar. A 404 from Google counts as already
   * stopped. Any other failure leaves the record active and throws, so the stop
   * can be tried again (and disconnecting still tries it).
   *
   * @returns true when a channel was stopped, false when the calendar had none.
   */
  async stopWatchingEvents(userId: string, calendarId: string = 'primary'): Promise<boolean> {
    const uid = this.getUserId(userId);
    const watchedId = String(calendarId || 'primary');
    const found: any = await GoogleWebhookChannel.find({
      userId: uid,
      service: 'calendar',
      calendarId: watchedId,
      active: true,
    });
    const channels: any[] = Array.isArray(found) ? found : [];
    if (channels.length === 0) return false;

    const calendar = await this.getClient(userId);
    for (const channel of channels) {
      await this.stopChannel(calendar, channel.channelId, channel.resourceId);
      await GoogleWebhookChannel.updateOne({ _id: channel._id }, { active: false });
    }
    return true;
  }

  private async stopChannel(calendar: any, channelId: string, resourceId: string): Promise<void> {
    try {
      await calendar.channels.stop({ requestBody: { id: channelId, resourceId } });
    } catch (err: any) {
      if (Number(err?.response?.status ?? err?.code) === 404) return;
      throw err;
    }
  }

  private async stopChannelQuietly(calendar: any, channelId: string, resourceId: string): Promise<void> {
    try {
      await this.stopChannel(calendar, channelId, resourceId);
    } catch (err) {
      logger.warn(`Could not stop Calendar channel ${channelId} at Google; it runs until it expires`, err);
    }
  }
}

export const CalendarServiceDefinition: Reactory.Service.IReactoryServiceDefinition<CalendarService> = {
  service: (props: any, context: any) => new CalendarService(props, context),
  id: 'google.CalendarService@1.0.0',
  name: 'CalendarService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Calendar API operations service',
  serviceType: 'data',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'core.RedisService@1.0.0', alias: 'redisService' },
  ],
};

export { CalendarService };
