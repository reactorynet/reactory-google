/**
 * Helpers for Gmail push notifications.
 *
 * Gmail publishes mailbox changes to a Cloud Pub/Sub topic. The topic's push
 * subscription delivers each one to `POST /google/webhooks/pubsub` as
 * `{ message: { data, messageId, publishTime }, subscription }`, where `data` is
 * base64 JSON `{ emailAddress, historyId }`.
 */

const pushError = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * The topic Gmail publishes to, `projects/<project>/topics/<topic>`. A missing
 * or malformed topic is refused with `GOOGLE_PUBSUB_NOT_CONFIGURED` before
 * anything is asked of Google.
 */
export function gmailPushTopic(topicName: string | undefined = process.env.GOOGLE_PUBSUB_TOPIC): string {
  const topic = String(topicName || '').trim();
  if (!topic) {
    throw pushError(
      'GOOGLE_PUBSUB_NOT_CONFIGURED',
      'GOOGLE_PUBSUB_TOPIC is not set, so Gmail has no topic to publish mailbox changes to.',
    );
  }
  if (!/^projects\/[^/\s]+\/topics\/[^/\s]+$/.test(topic)) {
    throw pushError(
      'GOOGLE_PUBSUB_NOT_CONFIGURED',
      'GOOGLE_PUBSUB_TOPIC must be a full topic name: projects/<project>/topics/<topic>.',
    );
  }
  return topic;
}

/** A mailbox address as stored on a channel record and matched against notifications. */
export const normaliseMailbox = (address: unknown): string => String(address || '').trim().toLowerCase();

export interface IGmailNotification {
  emailAddress: string;
  historyId: string;
  messageId?: string;
  publishTime?: string;
  subscription?: string;
}

/**
 * Read a Gmail notification from a Pub/Sub push body. Returns null when the
 * body is not one (no message, data that is not base64 JSON, no address).
 */
export function readGmailNotification(body: any): IGmailNotification | null {
  const message = body?.message;
  if (!message || typeof message.data !== 'string' || !message.data) return null;

  let data: any;
  try {
    data = JSON.parse(Buffer.from(message.data, 'base64').toString('utf-8'));
  } catch {
    return null;
  }

  const emailAddress = normaliseMailbox(data?.emailAddress);
  if (!emailAddress) return null;

  return {
    emailAddress,
    historyId: data?.historyId != null ? String(data.historyId) : '',
    messageId: message.messageId ?? message.message_id,
    publishTime: message.publishTime ?? message.publish_time,
    subscription: typeof body.subscription === 'string' ? body.subscription : undefined,
  };
}
