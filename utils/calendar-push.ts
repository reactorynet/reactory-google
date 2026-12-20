import { timingSafeEqual } from 'crypto';

/**
 * Helpers for Google Calendar push notifications.
 *
 * Calendar sends a notification as a POST with an empty body; everything is in
 * `X-Goog-*` headers. The module mounts its routes at `/google`, so Calendar
 * channels are registered with `<GOOGLE_WEBHOOK_BASE_URL>/google/webhooks/calendar`.
 */

/** Path of the Calendar notification route, as served by the module. */
export const CALENDAR_PUSH_PATH = '/google/webhooks/calendar';

const pushError = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * The address Google should send Calendar notifications to. Google only delivers
 * to HTTPS addresses, so a missing or non-HTTPS `GOOGLE_WEBHOOK_BASE_URL` is
 * refused with `GOOGLE_WEBHOOK_NOT_CONFIGURED` before anything is registered.
 */
export function calendarPushAddress(baseUrl: string | undefined = process.env.GOOGLE_WEBHOOK_BASE_URL): string {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) {
    throw pushError(
      'GOOGLE_WEBHOOK_NOT_CONFIGURED',
      'GOOGLE_WEBHOOK_BASE_URL is not set, so Calendar notifications have nowhere to go.',
    );
  }
  if (!/^https:\/\//i.test(base)) {
    throw pushError(
      'GOOGLE_WEBHOOK_NOT_CONFIGURED',
      'GOOGLE_WEBHOOK_BASE_URL must be an https:// address; Google does not send notifications over plain HTTP.',
    );
  }
  return `${base}${CALENDAR_PUSH_PATH}`;
}

export interface ICalendarNotification {
  channelId: string;
  token: string;
  resourceId: string;
  /** `sync` right after a channel is created, then `exists` or `not_exists`. */
  resourceState: string;
  messageNumber?: number;
}

const header = (headers: Record<string, unknown>, name: string): string => {
  const value = headers[name];
  return String(Array.isArray(value) ? value[0] : value ?? '').trim();
};

/** Read a Calendar notification from the request headers (lower-cased by Node). */
export function readCalendarNotification(headers: Record<string, unknown>): ICalendarNotification {
  const messageNumber = Number(header(headers, 'x-goog-message-number'));
  return {
    channelId: header(headers, 'x-goog-channel-id'),
    token: header(headers, 'x-goog-channel-token'),
    resourceId: header(headers, 'x-goog-resource-id'),
    resourceState: header(headers, 'x-goog-resource-state'),
    messageNumber: Number.isFinite(messageNumber) && messageNumber > 0 ? messageNumber : undefined,
  };
}

/** Compare two channel tokens in constant time. Empty tokens never match. */
export function channelTokensMatch(expected: string | undefined, provided: string | undefined): boolean {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
