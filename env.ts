/**
 * The environment variables this module uses, shown on the `/environment` page.
 * Set `secret: true` for a value that must never be shown.
 */
const env = [
  {
    key: 'GOOGLE_CLIENT_ID',
    description: 'Client id of the Google OAuth application.',
  },
  {
    key: 'GOOGLE_CLIENT_SECRET',
    description: 'Client secret of the Google OAuth application.',
    secret: true,
  },
  {
    key: 'GOOGLE_REDIRECT_URI',
    description: 'URL Google sends users back to after they connect their account.',
  },
  {
    key: 'GOOGLE_TOKEN_ENCRYPTION_KEY',
    description: 'Key used to encrypt stored Google access tokens.',
    secret: true,
  },
  {
    key: 'GOOGLE_AUTH_SUCCESS_REDIRECT',
    description: 'Page to open after a Google account is connected. Built from REACTORY_APPLICATION_URL when not set.',
  },
  {
    key: 'GOOGLE_AUTH_FAILURE_REDIRECT',
    description: 'Page to open when a Google account cannot be connected. Built from REACTORY_APPLICATION_URL when not set.',
  },
  {
    key: 'GOOGLE_WEBHOOK_BASE_URL',
    description: 'Public https:// address of this server (no trailing path). Calendar notifications are sent to <this address>/google/webhooks/calendar; watching a calendar fails without it.',
  },
  {
    key: 'GOOGLE_PUBSUB_TOPIC',
    description: 'Cloud Pub/Sub topic Gmail publishes mailbox changes to, as projects/<project>/topics/<topic>. Its push subscription must deliver to <public address>/google/webhooks/pubsub?token=<GOOGLE_PUBSUB_VERIFICATION_TOKEN>. Watching a mailbox fails without it.',
  },
  {
    key: 'GOOGLE_PUBSUB_VERIFICATION_TOKEN',
    description: 'Token the Pub/Sub push subscription sends (?token=) with Gmail notifications. Gmail notifications are refused when it is not set.',
    secret: true,
  },
  {
    key: 'GOOGLE_GMAIL_CHANGES_WORKFLOW',
    description: 'Workflow started, as the watching user, with what changed in a watched mailbox, as namespace.Name@version. Set off to start none.',
    defaultValue: 'google.GmailChangesWorkflow@1.0.0',
  },
  {
    key: 'GOOGLE_CALENDAR_CHANGES_WORKFLOW',
    description: 'Workflow started, as the watching user, with the events that changed in a watched calendar, as namespace.Name@version. Set off to start none.',
    defaultValue: 'google.CalendarChangesWorkflow@1.0.0',
  },
  {
    key: 'GOOGLE_CLOUD_PROJECT_ID',
    description: 'Google Cloud project id used by the workspace assistant.',
  },
  {
    key: 'GOOGLE_AI_STUDIO_API_KEY',
    description: 'Google AI Studio API key used by the AI agents.',
    secret: true,
  },
  {
    key: 'GOOGLE_AI_STUDIO_BASE_URL',
    description: 'Base URL of the Google AI API for the workspace assistant.',
  },
  {
    key: 'GOOGLE_AI_STUDIO_PROJECT_ID',
    description: 'Google Cloud project id used with Google AI Studio.',
  },
  {
    key: 'GOOGLE_AI_STUDIO_MODEL_ID',
    description: 'Gemini model the AI agents use.',
    defaultValue: 'gemini-2.5-pro',
  },
  {
    key: 'REACTORY_APPLICATION_URL',
    description: 'Public URL of the web application. Used to send users back after they sign in to an external service.',
  },
  {
    key: 'APP_DATA_ROOT',
    description: 'Root folder for application data and CDN content that the server reads and writes. REACTORY_DATA is used when this is not set.',
  },
];

export default env;
