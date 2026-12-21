import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import logger from '@reactory/server-core/logging';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import { channelTokensMatch, readCalendarNotification } from '../utils/calendar-push';
import { readGmailNotification } from '../utils/gmail-push';
import { ReactoryRateLimitStore } from '../utils/reactory-rate-limit-store';

const router = express.Router();

/**
 * Calendar notifications come from Google's addresses with no client key, and
 * each one reads a channel record. They are counted per source address through
 * `core.RateLimiterService` (see `ReactoryRateLimitStore`), so every server
 * shares the count. The limit is generous because all of a deployment's
 * channels are delivered from Google's addresses.
 */
export const CALENDAR_NOTIFICATION_LIMIT = { windowMs: 60 * 1000, limit: 600 };

const calendarNotificationLimiter = rateLimit({
  ...CALENDAR_NOTIFICATION_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  store: new ReactoryRateLimitStore('google:webhooks:calendar:'),
  message: 'Too many Calendar notifications; retry shortly.',
});

/**
 * Gmail notifications arrive from Pub/Sub's addresses with no client key, and
 * each one reads the channel records. Counted per source address through
 * `core.RateLimiterService`, like Calendar notifications.
 */
export const PUBSUB_NOTIFICATION_LIMIT = { windowMs: 60 * 1000, limit: 600 };

const pubsubNotificationLimiter = rateLimit({
  ...PUBSUB_NOTIFICATION_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  store: new ReactoryRateLimitStore('google:webhooks:pubsub:'),
  message: 'Too many Gmail notifications; retry shortly.',
});

/**
 * Hand a notification to `GoogleChangeService` after Google has its answer.
 * Listing the changes and starting a workflow take several calls to Google, and
 * Google retries a slow answer; the saved point on each record means a run that
 * fails here is caught up by the next notification.
 */
function processAfterAnswer(context: any, label: string, run: (changeService: any) => Promise<unknown>): void {
  let changeService: any;
  try {
    changeService = context?.getService?.('google.GoogleChangeService@1.0.0');
  } catch (err) {
    logger.error(`${label}: GoogleChangeService could not be created; the changes are not processed`, err);
    return;
  }
  if (!changeService) {
    logger.warn(`${label}: GoogleChangeService is not available; the changes are not processed`);
    return;
  }
  Promise.resolve()
    .then(() => run(changeService))
    .catch((err) => logger.error(`${label}: the changes could not be processed`, err));
}

/**
 * POST /google/webhooks/pubsub
 * Gmail push notifications, delivered by the push subscription of the topic
 * `GmailService.watchMailbox` registers. The body is
 * `{ message: { data, messageId, publishTime }, subscription }`, `data` being
 * base64 JSON `{ emailAddress, historyId }`.
 *
 * The subscription's endpoint must carry `?token=<GOOGLE_PUBSUB_VERIFICATION_TOKEN>`;
 * without that variable every notification is refused (403). Pub/Sub retries
 * any answer that is not 2xx, so a body that is not a Gmail notification and
 * a mailbox nobody here watches are acknowledged with 204 and dropped, and a
 * failure reading the channel records is 503. Each active Gmail channel for the
 * mailbox gets an audit entry; after the answer, `GoogleChangeService` lists the
 * mailbox's changes for each and starts the Gmail changes workflow. A failure
 * there still answers 204.
 */
router.post('/pubsub', pubsubNotificationLimiter, async (req: Request, res: Response) => {
  const expectedToken = process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN;
  if (!expectedToken) {
    logger.warn('Gmail notification refused: GOOGLE_PUBSUB_VERIFICATION_TOKEN is not set');
    return res.status(403).send();
  }
  const providedToken = req.query.token ?? req.headers['x-goog-channel-token'];
  if (!channelTokensMatch(expectedToken, typeof providedToken === 'string' ? providedToken : undefined)) {
    logger.warn('Gmail notification refused: missing or wrong verification token');
    return res.status(403).send();
  }

  const notification = readGmailNotification(req.body);
  if (!notification) {
    return res.status(204).send();
  }

  let channels: any[];
  try {
    const found: any = await GoogleWebhookChannel.find({
      service: 'gmail',
      googleEmail: notification.emailAddress,
      active: true,
    });
    channels = Array.isArray(found) ? found : [];
  } catch (err) {
    logger.error('Gmail notification: could not read the channel records', err);
    // Pub/Sub retries anything that is not 2xx.
    return res.status(503).send();
  }

  const context = (req as any).context;
  for (const channel of channels) {
    try {
      const change = {
        service: 'gmail',
        userId: String(channel.userId),
        emailAddress: notification.emailAddress,
        historyId: notification.historyId,
        messageId: notification.messageId,
        publishTime: notification.publishTime,
      };
      const auditService = context?.getService?.('google.GoogleAuditService@1.0.0');
      if (auditService) await auditService.logWebhookEvent('gmail', { ...change, subscription: notification.subscription });
    } catch (err) {
      // The notification was valid; a failure here must not make Pub/Sub resend it.
      logger.error('Error recording a Gmail notification:', err);
    }
  }

  res.status(204).send();

  for (const channel of channels) {
    processAfterAnswer(context, `Gmail notification for user ${channel.userId}`, (changeService) =>
      changeService.processMailboxNotification(channel, notification),
    );
  }
});

/**
 * POST /google/webhooks/calendar
 * Google Calendar push notifications, for channels made by
 * `CalendarService.watchEvents`. Calendar sends no body: the channel id, the
 * channel's token, the resource id and the resource state are `X-Goog-*` headers.
 *
 * The channel must be one of ours, active, with the same token and resource id;
 * otherwise 404 or 403, which Google does not retry. A change is written to the
 * audit log; after the answer, `GoogleChangeService` lists the events that
 * changed and starts the Calendar changes workflow. `sync` (sent once when a
 * channel is created) is not audited; it only gets the channel a sync token.
 * Over the rate limit the answer is 429, before the record is read.
 */
router.post('/calendar', calendarNotificationLimiter, async (req: Request, res: Response) => {
  const notification = readCalendarNotification(req.headers as Record<string, unknown>);
  if (!notification.channelId) {
    return res.status(400).send();
  }

  let channel: any;
  try {
    channel = await GoogleWebhookChannel.findOne({ channelId: notification.channelId, service: 'calendar' });
  } catch (err) {
    logger.error('Calendar notification: could not read the channel record', err);
    // 503 is retried by Google.
    return res.status(503).send();
  }

  if (!channel || !channel.active) {
    return res.status(404).send();
  }

  if (
    !channelTokensMatch(channel.token, notification.token) ||
    (channel.resourceId && channel.resourceId !== notification.resourceId)
  ) {
    logger.warn(`Calendar notification refused for channel ${notification.channelId}: token or resource id does not match`);
    return res.status(403).send();
  }

  const context = (req as any).context;
  if (notification.resourceState !== 'sync') {
    try {
      const change = {
        service: 'calendar',
        userId: String(channel.userId),
        calendarId: channel.calendarId,
        channelId: channel.channelId,
        resourceState: notification.resourceState,
        messageNumber: notification.messageNumber,
      };
      const auditService = context?.getService?.('google.GoogleAuditService@1.0.0');
      if (auditService) await auditService.logWebhookEvent('calendar', change);
    } catch (err) {
      // The notification was valid; a failure here must not make Google resend it.
      logger.error('Error recording a Calendar notification:', err);
    }
  }

  res.status(200).send();

  processAfterAnswer(context, `Calendar notification for channel ${channel.channelId}`, (changeService) =>
    changeService.processCalendarNotification(channel, String(notification.resourceState || '')),
  );
});

/**
 * GET /google/webhooks/pubsub
 * Handle Google verification challenge (used by some webhook setups).
 */
router.get('/pubsub', (req: Request, res: Response) => {
  const challenge = req.query['hub.challenge'];
  if (challenge) {
    return res.status(200).send(challenge);
  }
  return res.status(200).json({ status: 'ok' });
});

export default router;
