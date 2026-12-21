# reactory-google — Server Module Agent Context

## What Is This Module

A comprehensive Google Workspace integration module for the Reactory platform. Provides unified access to Gmail, Google Calendar, Google Drive (Docs, Sheets, Slides), Google Contacts (People API), and Google Tasks — with OAuth 2.0 token management, multi-tenant support, push notifications, and schema-driven UI forms.

- **Module ID**: `reactory-google`
- **Namespace**: `google`
- **FQN**: `google.ReactoryGoogle@1.0.0`
- **Version**: `1.0.0`
- **Priority**: `10`
- **License**: MIT
- **Dependencies**: `googleapis`, `google-auth-library`, peer `@reactorynet/reactory-core`, `@reactory/server-core`

## Role in the Reactory Ecosystem

This module is a **server-side integration layer** within `reactory-express-server`. It is one of many modules under `src/modules/` and follows the standard `Reactory.Server.IReactoryModule` contract. It:
- Registers 12 services consumed by GraphQL resolvers, forms, workflows, and queues
- Exposes Google Workspace operations via GraphQL and REST APIs
- Provides Reactory Form definitions for client-side UIs (PWA and Native)
- Integrates with shared platform services (`core.RedisService@1.0.0`, `core.ReactoryFileService@1.0.0`, `core.ReactoryAuditService@1.0.0`, `core.UserService@1.0.0`, `reactory.QueueProvider@1.0.0`)
- Follows the same patterns as `reactory-kyc`, `reactory-slack`, `reactory-azure`, and `reactory-socialeyes` modules

## Directory Structure

```
reactory-google/
  index.ts                  # Module definition (IReactoryModule) — entry point
  package.json              # Module dependencies (googleapis, google-auth-library)
  AGENTS.md                 # This file — agent context (primary)
  CLAUDE.md                 # Symlink → AGENTS.md
  .github/
    copilot-instructions.md # Symlink → ../../AGENTS.md
  docs/
    specification.md        # Full functional specification (21 sections)
    implementation-plan.md  # 13-phase, 76-step implementation plan
  types/
    index.ts                # Re-exports all type files
    google.types.ts         # Core types (connection status, config, token interfaces)
    gmail.types.ts          # Gmail message, thread, label, draft, attachment types
    calendar.types.ts       # Calendar event, attendee, reminder types
    drive.types.ts          # Drive file, permission, revision types
    docs.types.ts           # Google Docs document, batch update types
    sheets.types.ts         # Sheets spreadsheet, grid, named range types
    slides.types.ts         # Slides presentation, outline, layout types
    contacts.types.ts       # People API contact, group types
    tasks.types.ts          # Task list, task types
    changes.types.ts        # Changes found after push notifications, changes workflow inputs
  services/
    index.ts                # Service definitions array
    GoogleService.ts        # Orchestrator — facade for all Google operations
    GoogleAuthService.ts    # OAuth 2.0 authorization code flow, token refresh, revocation
    GmailService.ts         # Gmail API v1 — messages, threads, labels, drafts, attachments
    CalendarService.ts      # Calendar API v3 — events, calendars, free/busy, ACL
    DriveService.ts         # Drive API v3 — files, folders, permissions, shared drives
    DocsService.ts          # Docs API v1 — document read/write, batch updates
    SheetsService.ts        # Sheets API v4 — cell read/write, batch updates, named ranges
    SlidesService.ts        # Slides API v1 — read outlines, create, add/delete slides, replace text
    ContactsService.ts      # People API v1 — contacts, contact groups, directory
    TasksService.ts         # Tasks API v1 — task lists, tasks
    GoogleAuditService.ts   # Google-specific audit wrapper
    GoogleChangeService.ts  # Push notification → changes since the saved point → changes workflow
  models/
    index.ts
    GoogleToken.ts          # OAuth token storage (AES-256-GCM encrypted)
    GoogleSyncState.ts      # Sync state tracking (per-user, per-service)
    GoogleWebhookChannel.ts # Push notification channel management
    GoogleAuditLog.ts       # Google API audit log
  graphql/
    index.ts
    types/
      index.ts
      auth.graphql          # Auth/token types and connection status
      gmail.graphql         # Gmail message, thread, label types
      calendar.graphql      # Calendar event, calendar types
      drive.graphql         # Drive file, folder, permission types
      docs.graphql          # Docs document types
      sheets.graphql        # Sheets spreadsheet types
      Slides.graphql        # Slides presentation, slide and layout types
      contacts.graphql      # Contact, contact group types
      tasks.graphql         # Task list, task types
    resolvers/
      index.ts
      AuthResolver.ts       # OAuth mutations, connection status queries
      GmailResolver.ts      # Gmail queries and mutations
      CalendarResolver.ts   # Calendar queries and mutations
      DriveResolver.ts      # Drive queries and mutations
      DocsResolver.ts       # Docs queries and mutations
      SheetsResolver.ts     # Sheets queries and mutations
      SlidesResolver.ts     # Slides queries and mutations
      ContactsResolver.ts   # Contacts queries and mutations
      TasksResolver.ts      # Tasks queries and mutations
  forms/
    index.ts
    GoogleAccountConnectionForm.ts  # OAuth connection/disconnection UI
    GmailComposeForm.ts             # Email compose form
    GmailInboxForm.ts               # Inbox browser form
    CalendarEventForm.ts            # Calendar event CRUD form
    CalendarViewForm.ts             # Calendar view/browse form
    DriveExplorerForm.ts            # Drive file browser form
    DocumentEditorForm.ts           # Google Docs editor form
    SpreadsheetViewForm.ts          # Sheets viewer/editor form
    ContactsManagerForm.ts          # Contact management form
    TasksManagerForm.ts             # Task management form
  routes/
    index.ts
    auth.ts                 # OAuth callback and token endpoints
    webhooks.ts             # Google Pub/Sub webhook receiver
    proxy.ts                # Attachment/file proxy routes
  workflows/
    index.ts
    GmailSyncWorkflow.ts    # Gmail sync workflow (workflow-es StepBody)
    CalendarSyncWorkflow.ts # Calendar sync workflow
    DriveSyncWorkflow.ts    # Drive sync workflow
    SendEmailWorkflow.ts    # Email sending workflow step
    CreateEventWorkflow.ts  # Calendar event creation workflow step
    GmailChangesWorkflow.yaml    # Started with a watched mailbox's changes (logs a summary)
    CalendarChangesWorkflow.yaml # Started with a watched calendar's changed events (logs a summary)
  queues/
    index.ts
    GmailSyncQueue.ts       # Gmail sync jobs (BullMQ via QueueProvider)
    CalendarSyncQueue.ts    # Calendar sync jobs
    DriveSyncQueue.ts       # Drive sync jobs
    BatchOperationQueue.ts  # Large-scale batch operations
    WebhookProcessingQueue.ts # Push notification processing
  middleware/
    index.ts
  cli/
    index.ts                # CLI commands (google:auth-status, google:list-connections, google:sync-gmail, google:sync-calendar)
  ai/
    index.ts                # Exports GOOGLE_MACROS, GOOGLE_SKILLS and GoogleWorkspacePersona
    macros/
      index.ts              # All macro definitions (GOOGLE_MACROS) and their tools (GOOGLE_TOOLS)
    persona/
      GoogleWorkspaceAssistant/
        agent.yaml          # IAIPersona YAML configuration
        GoogleWorkspacePersona.ts  # TypeScript persona definition
    skills/
      index.ts              # GOOGLE_SKILLS (ISkillDefinition[]), registered as reactor.skills
      connection/google-connection.md   # Service names, connection status, consent links, error codes
      drive/finding-drive-files.md      # Ids from links, SearchDrive query syntax, folders
      sheets/working-with-sheets.md     # A1 ranges, reading, written values, write vs append
      docs/working-with-docs.md         # Reading, plain-text writing, safe replacing
      slides/building-presentations.md  # Building a deck, layouts, editing slides
  utils/
    index.ts
    doc-text.ts             # Docs body → text (headings, lists, tables), document links
    sheet-values.ts         # Checks rows written to Sheets, spreadsheet links
    encryption.ts           # AES-256-GCM encrypt/decrypt for tokens
    scopes.ts               # Google OAuth scope constants and helpers
    rateLimiter.ts          # Per-user Google API rate limiting
    cacheKeys.ts            # Cache key builders (google:{userId}:{service}:{key})
  data/                     # Static JSON files
  i18n/
    en.json                 # English translations
```

## Services Registered

| Service FQN | Class | Purpose |
|---|---|---|
| `google.GoogleService@1.0.0` | GoogleService | Orchestrator / facade for all Google operations |
| `google.GoogleAuthService@1.0.0` | GoogleAuthService | OAuth 2.0 token management (authorize, refresh, revoke) |
| `google.GmailService@1.0.0` | GmailService | Gmail messages, threads, labels, drafts, attachments |
| `google.CalendarService@1.0.0` | CalendarService | Calendar events, calendars, free/busy, ACL |
| `google.DriveService@1.0.0` | DriveService | Drive files, folders, permissions, shared drives |
| `google.DocsService@1.0.0` | DocsService | Google Docs text, create (in folders), append, replace text, batch updates |
| `google.SheetsService@1.0.0` | SheetsService | Sheets summaries, cell read/write/append, create (in folders), batch operations |
| `google.SlidesService@1.0.0` | SlidesService | Slides outlines, create, add/delete slides, replace text |
| `google.ContactsService@1.0.0` | ContactsService | People API contacts and contact groups |
| `google.TasksService@1.0.0` | TasksService | Task lists and tasks |
| `google.GoogleAuditService@1.0.0` | GoogleAuditService | Google-specific audit logging |
| `google.GoogleChangeService@1.0.0` | GoogleChangeService | Lists what changed after a push notification and starts the changes workflow |

All services use `serviceType: 'data'` and the `@service` decorator with dependency injection via `context.getService(fqn)`.

## Data Models (Mongoose)

| Model | Collection | Purpose |
|---|---|---|
| GoogleToken | `google_tokens` | Encrypted OAuth access/refresh tokens per user |
| GoogleSyncState | `google_sync_states` | Sync cursors and state per user per service |
| GoogleWebhookChannel | `google_webhook_channels` | Push notification channels: watched labels, client, and the saved point changes are listed from |
| GoogleAuditLog | `google_audit_logs` | All Google API interaction audit records |

## Google API Coverage

| Google Service | API | Key Capabilities |
|---|---|---|
| Gmail | Gmail API v1 | Messages, Threads, Labels, Drafts, Attachments, Push Notifications |
| Calendar | Calendar API v3 | Events, Calendars, Free/Busy, ACL, Settings |
| Drive | Drive API v3 | Files, Folders, Permissions, Shared Drives, Revisions |
| Docs | Docs API v1 | Document read/write, Batch updates, Structural edits |
| Sheets | Sheets API v4 | Cell read/write, Batch updates, Named ranges, Charts |
| Slides | Slides API v1 | Presentation outlines, Create, Add/delete slides, Replace text, Batch updates |
| Contacts | People API v1 | Contacts, Contact Groups, Directory, Other Contacts |
| Tasks | Tasks API v1 | Task Lists, Tasks, Status, Due Dates |

## Shared Platform Dependencies

This module does **not** create its own Redis clients, file storage, or audit infrastructure. It consumes existing shared services:

| FQN | Purpose |
|---|---|
| `core.RedisService@1.0.0` | All caching and ephemeral state (token caches, profile caches, list caches) |
| `core.ReactoryFileService@1.0.0` | Attachment and file storage (Gmail attachments, Drive downloads) |
| `core.ReactoryAuditService@1.0.0` | Audit trail recording |
| `core.UserService@1.0.0` | User lookup and identity |
| `reactory.QueueProvider@1.0.0` | BullMQ job queue management |

## Caching Strategy

All caching uses `core.RedisService@1.0.0` with namespaced keys:
- Token data: `google:token:{userId}` (TTL: token expiry minus 1 min; dropped on reconnect, on disconnect and when Google rejects the token)
- Gmail profile: `google:{userId}:gmail:profile` (TTL: 5 min)
- Gmail labels: `google:{userId}:gmail:labels` (TTL: 10 min)
- Calendar list: `google:{userId}:calendar:list` (TTL: 5 min)
- Drive file metadata: `google:{userId}:drive:file:{fileId}` (TTL: 5 min)
- Connection status: `google:{userId}:connection:status` (TTL: 1 min)

## Environment Variables

```bash
# Required
GOOGLE_CLIENT_ID             # OAuth 2.0 client ID
GOOGLE_CLIENT_SECRET         # OAuth 2.0 client secret
GOOGLE_REDIRECT_URI          # OAuth callback URL

# Optional
GOOGLE_SERVICE_ACCOUNT_KEY   # Service account JSON key (for domain-wide delegation)
GOOGLE_PUBSUB_TOPIC          # Topic Gmail publishes mailbox changes to: projects/<project>/topics/<topic>
GOOGLE_PUBSUB_VERIFICATION_TOKEN # Token the topic's push subscription sends as ?token=; Gmail notifications are refused without it
GOOGLE_PUBSUB_SUBSCRIPTION   # Pub/Sub subscription name
GOOGLE_WEBHOOK_BASE_URL      # Public https:// address of this server; Calendar notifications go to <it>/google/webhooks/calendar
GOOGLE_GMAIL_CHANGES_WORKFLOW    # Workflow started with a mailbox's changes (default google.GmailChangesWorkflow@1.0.0; off = none)
GOOGLE_CALENDAR_CHANGES_WORKFLOW # Workflow started with a calendar's changed events (default google.CalendarChangesWorkflow@1.0.0; off = none)
GOOGLE_TOKEN_ENCRYPTION_KEY  # AES-256 key for token encryption (defaults to server secret)
GOOGLE_API_RATE_LIMIT        # Per-user rate limit (requests/sec, default: 10)
```

## Key Patterns

- **OAuth 2.0**: Authorization code flow → encrypted token storage → automatic refresh → multi-scope consent
- **Service decorator**: `@service({ id: 'google.ServiceName@1.0.0', ... })` with `deps` array
- **GraphQL**: `.graphql` type files loaded via `loadGraphQLTypeDefinitions()`, resolvers via `@resolver`/`@query`/`@mutation` decorators
- **Forms**: `Reactory.Forms.IReactoryForm` with JSON Schema + Material UI uiSchema
- **Queues**: BullMQ jobs via `reactory.QueueProvider@1.0.0` with `addJob`/`addProcessor`
- **Workflows**: `workflow-es` library with `StepBody`/`StepExecutionContext`
- **Models**: Mongoose interface → Schema → Model pattern with `google_` collection prefix
- **CLI**: Commands under `google:` namespace (auth-status, list-connections, sync-gmail, sync-calendar)

## AI Capabilities

The module registers its AI macros via the **`reactor.macros`** array on the module definition — the property the platform actually consumes (`ReactorMacroService.collectMacros`). Its persona is discovered by directory scan: the file `ai/persona/GoogleWorkspaceAssistant/agent.yaml` is loaded by `AIPersonaProvider` on startup. (A legacy `GoogleWorkspacePersona.ts` remains but is not used for discovery.)

### Persona

| Property | Value |
|---|---|
| ID | `GoogleWorkspaceAssistant` |
| Name | `Google Workspace Assistant` |
| Namespace | `google` |
| Model | `${GOOGLE_AI_STUDIO_MODEL_ID:-gemini-2.5-pro}` |
| Provider | `google` |

Specialized in managing Google Workspace operations through conversational AI. Includes a YAML definition at `ai/persona/GoogleWorkspaceAssistant/agent.yaml`.

### Macros (AI Tools)

| Tool Name | Description |
|---|---|
| `GetConnectionStatus` | Check the connection (verifies the refresh), optionally for the services a task needs |
| `GetAuthUrl` | Generate the OAuth consent URL for the current user |
| `DisconnectGoogle` | Revoke the grant and delete the stored credentials (needs approval and `confirm: true`) |
| `SendEmail` | Compose and send email via Gmail |
| `SearchEmail` | Search Gmail messages by query |
| `CreateCalendarEvent` | Create a Google Calendar event |
| `ListCalendarEvents` | List upcoming calendar events |
| `SearchDrive` | Search Google Drive with a Drive search expression (`name contains '...' and trashed = false`), `pageSize` 1–100, default 20 |
| `GetSpreadsheetInfo` | List a spreadsheet's sheets (tabs), their sizes and named ranges (auto-executes) |
| `ReadSpreadsheet` | Read the values in a Google Sheets range (auto-executes) |
| `CreateSpreadsheet` | Create a spreadsheet, optionally with named sheets and in a Drive folder |
| `WriteSpreadsheetRange` | Write rows into a range, replacing what is there (values as typed: numbers, dates, formulas) |
| `AppendSpreadsheetRows` | Add rows after a table's data (inserts rows, never overwrites) |
| `ReadGoogleDoc` | Read a document as text: headings, list items and table rows kept (auto-executes, first 50,000 characters) |
| `CreateGoogleDoc` | Create a new Google Document, optionally with text and in a Drive folder |
| `AppendToGoogleDoc` | Add text at the end of a document, on a new paragraph when the last one has text |
| `ReplaceGoogleDocText` | Replace text throughout a document; returns `occurrencesChanged` |
| `ReadPresentation` | Read a presentation's slides: title, text, speaker notes and slide ids (auto-executes) |
| `CreatePresentation` | Create a new Google Slides presentation, optionally in a Drive folder |
| `AddSlide` | Add a slide with a predefined layout and fill its title, body and speaker notes |
| `ReplacePresentationText` | Replace text across a presentation or on chosen slides; returns `occurrencesChanged` |
| `DeleteSlide` | Delete one slide (refuses ids that are not slides) |
| `ListContacts` | List or search Google Contacts |
| `CreateTask` | Create a task in Google Tasks |

All macros are `Reactory.AI.MacroToolDefinition` typed, run on the server, and use `context.getService(fqn)` to access Google services.

### Skills

Skills are markdown guides an agent loads on demand with the reactor's `searchSkills` and `readSkill` tools. The module registers them as `reactor.skills` (`GOOGLE_SKILLS` in `ai/skills/index.ts`); all are in the `google` namespace, version 1.0.0, for the `USER` and `ADMIN` roles.

| Skill id | Covers |
|---|---|
| `google.googleConnection@1.0.0` | Service names per task, `GetConnectionStatus` statuses, consent links with `GetAuthUrl`, error codes, disconnecting |
| `google.findingDriveFiles@1.0.0` | Ids from links, `SearchDrive` query syntax, choosing between matches, folders for new files |
| `google.workingWithSheets@1.0.0` | `GetSpreadsheetInfo`, A1 ranges, what `ReadSpreadsheet` returns, how written values are read, write vs append, creating |
| `google.workingWithDocs@1.0.0` | What `ReadGoogleDoc` returns, plain-text writing, appending, replacing safely, templates |
| `google.buildingPresentations@1.0.0` | Planning and building a deck, layouts, speaker notes, editing and deleting slides |

The persona's `features` tell it when to read each one, and `tools.includes` already lists `searchSkills` and `readSkill`.

## Documentation

- **Full specification**: `docs/specification.md` — 21 sections covering all APIs, data models, GraphQL schema, REST endpoints, caching, queues, workflows, forms, testing, security, configuration, deployment, and roadmap
- **Implementation plan**: `docs/implementation-plan.md` — 13 phases, 76 steps with exact file paths, code patterns, and verification criteria

## Conventions / Notes

- Follows the same module structure as `reactory-kyc`, `reactory-slack`, `reactory-azure`, `reactory-socialeyes`
- Module registration via `available.json` — never edit `src/modules/__index.ts` directly
- All Google API calls go through authenticated `googleapis` client obtained from `GoogleAuthService`
- Tokens are AES-256-GCM encrypted at rest; never stored in plaintext
- Disconnecting (`GoogleAuthService.revokeAccess`, behind the `googleDisconnectAccount` mutation (which returns `removed`, `revokedAtGoogle`, `googleEmail`; the older `googleDisconnect` answers only `true` and is deprecated), `POST /google/auth/disconnect` and the `DisconnectGoogle` tool) first stops the user's active, unexpired push channels at Google while the credentials still work (the Gmail mailbox watch with `users.stop`, each Calendar channel with `channels.stop`; a 404 counts as already stopped), then revokes the refresh token at Google (falling back to the access token), then **deletes** the `google_tokens` record, the cached access token and the user's `google_sync_states`, and deactivates the channel records. Stopping channels is best effort: when the credentials no longer work (a rejected refresh, a record left revoked) they cannot be stopped and Google keeps sending until they expire (a Gmail watch lasts at most 7 days). The audit entry records `pushChannels: { stopped, notStopped }`. It deletes the credentials even when Google rejects the revocation and reports that as `revokedAtGoogle: false`. Audit logs are kept.
- Gmail push (`gmailWatchMailbox(labelIds)` / `gmailStopWatch`, `GmailService.watchMailbox(userId, labelIds, topicName)` / `stopWatch`): the watch publishes the mailbox's changes (labels default to `INBOX`) to the Pub/Sub topic `GOOGLE_PUBSUB_TOPIC` (`projects/<project>/topics/<topic>`; refused with `GOOGLE_PUBSUB_NOT_CONFIGURED` when missing or not in that form, before anything is asked of Google). Setting it up at Google: the topic must let `gmail-api-push@system.gserviceaccount.com` publish, and its push subscription must deliver to `<public address>/google/webhooks/pubsub?token=<GOOGLE_PUBSUB_VERIFICATION_TOKEN>`. A watch lasts at most 7 days; watching again renews it. The user's one `service: 'gmail'` record keeps the mailbox address (`googleEmail`, from Gmail's profile, lower-cased), because Gmail's notifications name only the address; if the record cannot be written the watch is stopped again. `POST /google/webhooks/pubsub` is rate-limited like the Calendar route (600 a minute per address, same store) and refuses every request (403) while `GOOGLE_PUBSUB_VERIFICATION_TOKEN` is unset or the `token` does not match. Pub/Sub resends anything that is not 2xx, so a body that is not a Gmail notification and a mailbox nobody here watches are acknowledged with 204 and dropped, and a failure reading the records is 503. The record also keeps the watched labels (`labelIds`), the client the watch was made in (`partnerKey`) and the saved point (`syncCursor`, the watch's history id for a new watch; a renewal of a running watch on the same mailbox keeps it). Every active Gmail record for the mailbox (several users may watch one) gets `logWebhookEvent('gmail', change)`; after the 204, each is handed to `GoogleChangeService` (see Changes workflows). 204 even if that fails. `middleware/webhook-verification.ts` is not used by the routes.
- Calendar push (`calendarWatchEvents(calendarId)` / `calendarStopWatch(calendarId)`, `CalendarService.watchEvents` / `stopWatchingEvents`, calendar `primary` by default): `watchEvents` registers a `web_hook` channel whose address is `GOOGLE_WEBHOOK_BASE_URL` + `/google/webhooks/calendar` (refused with `GOOGLE_WEBHOOK_NOT_CONFIGURED` when the variable is unset or not `https://`, before anything is registered) and whose token is random per channel. A user has one record per calendar (`calendarId` on the record): watching again is how a channel is renewed (Google cannot extend one); it creates a new channel, replaces the record, then stops the old channel at Google, best effort. If the record cannot be written the new channel is stopped. It returns `calendarId`, `channelId`, `expiration` and `renewed`, never the token. `stopWatchingEvents` stops the calendar's active channels (a 404 counts as stopped); any other failure leaves the record active and throws. `POST /google/webhooks/calendar` is rate-limited to 600 requests a minute per source address (429 before the record is read); the middleware is `express-rate-limit` with `ReactoryRateLimitStore` (`utils/reactory-rate-limit-store.ts`), which counts through `core.RateLimiterService@1.0.0`, so every server shares the count, and lets requests through when that service cannot be reached, like the `@rateLimit` decorator. `GET /google/auth/callback` uses the same store (30 requests per 10 minutes per address). Rate-limit new public routes the same way: code scanning recognises `express-rate-limit`, not a middleware that calls the service itself. It reads Calendar's `X-Goog-*` headers (there is no body): no channel id → 400; unknown or inactive channel → 404; token or resource id not matching the record → 403 (neither retried by Google); a failure reading the record → 503 (retried). Any state but `sync` is written with `GoogleAuditService.logWebhookEvent('calendar', change)`; after the 200, every notification, `sync` included, is handed to `GoogleChangeService` (see Changes workflows), and the answer is 200 even if that fails. The record keeps the client the watch was made in (`partnerKey`) and the sync token (`syncCursor`): none for a new watch (the first notification, normally `sync`, gets one), kept on renewal. Google sends these requests without a tenant credential, so the deployment needs a route-access policy exempting `POST /google/webhooks/` from tenant auth and CORS; the `reactory` client's `routeAccess` setting has one, and it applies to requests without a client key while that client is enabled. Otherwise add it to `REACTORY_ROUTE_ACCESS`.
- A `google_tokens` record with `revokedAt` set (left by disconnects before the record was deleted) is never used: `getToken` and `refreshAccessToken` throw `GOOGLE_NOT_CONNECTED`. Reconnecting clears `revokedAt` with an explicit `$unset`; Mongoose drops a `revokedAt: undefined` from an update.
- Connection status (`getConnectionStatus(userId, { services?, verify? })`, the `googleConnectionStatus(services, verify)` query, `GET /google/auth/status?services=&verify=`): `CONNECTED` means stored and usable, even when the one-hour access token has lapsed (the next call refreshes it). `TOKEN_EXPIRED` means Google rejected the refresh token, and `REVOKED` is a record left by an older disconnect; both set `needsReconnect` and `reconnectReason`. `PARTIAL_ACCESS` means the scopes the requested `services` need are not all granted (`missingScopes`). Every status lists per-service coverage in `services`. `verify` checks the grant at Google first by refreshing the access token (`confirmGrant`), so a grant the user removed at Google, and a refresh token Google stopped honouring while the access token still works (a password change on a grant with Gmail scopes, seven days after consent for an app in testing), read `TOKEN_EXPIRED`; it skips the refresh when the grant was confirmed (connected or refreshed) in the last five minutes (`GRANT_CHECK_INTERVAL_MS`) and the access token is not due, and a network failure leaves the status as stored. Without `verify` the status reads only the database.
- When Google answers a refresh with `invalid_grant`, `refreshAccessToken` sets `refreshFailedAt` and `refreshFailureReason` on the record (only if it still holds the rejected refresh token), clears the cached token and throws `GOOGLE_RECONNECT_REQUIRED`. Later calls fail fast with that code without calling Google, until a new consent `$unset`s both fields. Network and client-configuration errors mark nothing.
- `getAuthorizedClient` returns a `UserOAuth2Client` (`utils/user-oauth-client.ts`). It holds only the access token, so two things the library would do with a refresh token go through `GoogleAuthService`. Before a request the library renews a token that expires within five minutes; its `refreshHandler` asks `getToken` for the current one (before, with no refresh token, every call in a token's last minutes failed with "No refresh token is set."). When Google answers **401** to a token that has not expired (access removed at Google, token revoked), the cached token is dropped, the record's `accessTokenExpiry` is set to now (only if it still holds that token), the audit records `access_token_rejected`, and a refresh is tried at once: a rejected grant is recorded as above and the call fails with `GOOGLE_RECONNECT_REQUIRED`; a new token is used to send the request once more (not when its body is a stream, which has been read). If another request has already replaced the token, that one is used without asking Google. If no new token can be fetched for another reason, Google's 401 is returned and the next call refreshes. A 403 is not treated as a rejected token: Google also uses it for missing scopes, permissions and rate limits. Reconnecting drops the cached token, which could otherwise be served for up to an hour.
- Scope requests (`googleAuthUrl`, `googleRequestScopes`, `GetAuthUrl`, `GET /google/auth/url`) take service keys from `GOOGLE_SCOPES` (gmail, calendar, drive, docs, sheets, slides, contacts, tasks and their `_readonly` variants, case-insensitive) or the scope URLs they contain, and always add the profile scopes. Anything else throws `GOOGLE_UNKNOWN_SCOPE` (HTTP 400 on REST). `requestAdditionalScopes` keeps the scopes already granted.
- Consent return pages: `googleAuthUrl(scopes, returnTo)`, `googleRequestScopes(scopes, returnTo)` and `GET /google/auth/url?returnTo=` take the client page the callback should return to. It is stored in the OAuth state (never read from the callback URL) and must be a path on the client application (`utils/return-path.ts` refuses schemes, `//host`, backslashes and control characters with `GOOGLE_INVALID_RETURN_PATH`, HTTP 400 on REST). The callback reads it before using the state and redirects to `REACTORY_APPLICATION_URL` + that path with `google=connected`, or `google=error&reason=...` (including `access_denied` when the user cancels). Without a return page the `GOOGLE_AUTH_SUCCESS_REDIRECT` / `GOOGLE_AUTH_FAILURE_REDIRECT` URLs apply as before.
- The interactive connection screen is the PWA client component `google.GoogleConnectionPanel@1.0.0`, shown in the profile's Connected Accounts section (`/profile?section=connections`). It verifies the status, connects or reconnects with the services the user ticks (returning to the same section), and disconnects through `googleDisconnectAccount`. `GoogleAccountConnectionForm` here is a read-only summary.
- Slides (`SlidesService`, the `googlePresentation` query, `googlePresentationCreate` / `googleSlideAdd` / `googlePresentationReplaceText` / `googleSlideDelete`, and the Slides AI tools) need the `slides` service (`presentations` scope); reading also works with `slides_readonly`. A presentation is returned as an outline: each slide's `slideId`, `index`, title-placeholder text, other text (one entry per shape and per table row), speaker notes and `skipped`. Creating with a `folderId` goes through Drive (the Slides API cannot place a file in a folder), so it needs Drive access too. `addSlide` creates the slide from a predefined layout, then reads it back and fills the placeholders it actually has (title: TITLE or CENTERED_TITLE; body: BODY, else SUBTITLE; notes: the speaker-notes shape), because placeholders depend on the theme; text with no place is reported in `unplaced`, and a failure after the slide exists names its `slideId`. `deleteSlide` refuses an id that is not one of the presentation's slides. Error codes: `GOOGLE_SLIDES_UNKNOWN_LAYOUT`, `GOOGLE_SLIDES_INVALID_INDEX`, `GOOGLE_SLIDES_EMPTY_FIND`, `GOOGLE_SLIDES_NOT_A_SLIDE`.
- Docs and Sheets writing: reading needs `docs` / `sheets` or their `_readonly` variants; writing needs `docs` / `sheets`. Creating a document or spreadsheet with a `folderId` goes through Drive (the Docs and Sheets APIs cannot place a file in a folder), so it needs Drive access too; a spreadsheet created that way gets its sheet titles afterwards, and a document's `content` is added after it exists — a failure after creation names the new file's id. `DocsService.getDocumentContent` (the `googleDocContent` query, `ReadGoogleDoc`) reads through the Docs API, so unlike `googleDocAsText` / `googleDocAsHtml` (Drive exports) it needs no Drive access; text is one line per paragraph with `#` headings, `- ` list items (indented by level) and table rows as `cell | cell`, cut to 50,000 characters by default (`truncated`, `length`). Only the document's first tab is read. `appendText` (`googleDocAppendText`) starts a new paragraph when the last one has text. `replaceText` returns `occurrencesChanged` and honours `matchCase` (`googleDocReplaceText` used to answer 0 and ignore it). Text is written as plain text. Rows written to Sheets (`updateValues`, `appendValues`, `batchUpdateValues`) must be lists of text, numbers or booleans (null is an empty cell) and are entered as typed (`USER_ENTERED`); `appendValues` inserts rows (`INSERT_ROWS`). Error codes: `GOOGLE_DOCS_EMPTY_TEXT`, `GOOGLE_DOCS_EMPTY_FIND`, `GOOGLE_SHEETS_INVALID_VALUES`. `GoogleDoc.url` is resolved from the id.
- Skills (`ai/skills`) describe the tools as they behave today: change a skill with the tool it describes. `__tests__/skills.test.ts` checks that the skills name only tools, error codes, connection statuses, service names, slide layouts and skills that exist, and runs the reactor's real `searchSkills` / `readSkill` against them. The module's `reactor` object is built before the module literal because the core `IReactoryModule` type does not list `skills`. The server build copies `*.md` (`bin/build.app.rsync`), so the `require.resolve`d files are in the build.
- `SearchDrive` and the `driveSearch` query pass their page size to `DriveService` as `maxResults` (they used to pass `pageSize`, which the service ignores, so Google returned up to 100 files). `SearchDrive` clamps it to 1–100. The query goes to Google as Drive's `q`, so it must be a search expression; a bare word is rejected. Files only in shared drives are not searched.
- The AI tools return `code` and, for authorisation errors (`GOOGLE_NOT_CONNECTED`, `GOOGLE_RECONNECT_REQUIRED`, Google's 401 and insufficient-scopes 403), `instructions` that send the agent to `GetAuthUrl`. `GetConnectionStatus` always verifies.
- Push notifications: Gmail through Pub/Sub (`POST /google/webhooks/pubsub`), Calendar through `web_hook` channels (`POST /google/webhooks/calendar`). Both end in an audit entry and, after the answer to Google, a changes workflow (below). The server has no `context.pubsub`: the `GOOGLE_WEBHOOK` event the routes used to publish went nowhere and is gone.
- Changes workflows (`GoogleChangeService`, `services/GoogleChangeService.ts`): a notification only says that something changed. For each watching user the service lists what changed since the record's `syncCursor` — Gmail with `GmailService.listMailboxChanges` (history after a history id: `messagesAdded`, `messagesDeleted`, `labelsAdded`, `labelsRemoved`, only changes touching the watched labels, up to 500 entries with `moreChanges` and the rest next time), Calendar with `CalendarService.listChangedEvents` (events changed since the sync token, deleted ones `status: 'cancelled'`, the first 500 kept with `truncated` and `totalChanged`) — moves `syncCursor` on, and starts the workflow `GOOGLE_GMAIL_CHANGES_WORKFLOW` / `GOOGLE_CALENDAR_CHANGES_WORKFLOW` names (default `google.GmailChangesWorkflow@1.0.0` / `google.CalendarChangesWorkflow@1.0.0`, which only log a summary; `off` turns the service's processing off) through `core.ReactoryWorkflowService@1.0.0` with `{ input }`, from a context for the watching user in the record's client, so the run is theirs. Inputs are in `types/changes.types.ts` and the YAML files. The cursor only moves if it still holds the value the listing started from (one `updateOne` with the old value in the filter), so concurrent notifications or servers never give the same changes to two workflows; the loser reads again from the new point (three tries, then `busy`). If the workflow cannot be started the cursor is put back, so the next notification brings the same changes. A record with no cursor gets one and starts nothing (Gmail: the notification's history id; Calendar: `getEventsSyncToken`, a full listing that asks only for tokens). Gmail answers 404 for history older than about a week (`GOOGLE_GMAIL_HISTORY_EXPIRED`) and Calendar 410 for a token it no longer accepts (`GOOGLE_CALENDAR_SYNC_TOKEN_EXPIRED`); then the workflow is started with `missedChanges: true`, empty lists, and the cursor starts again from now. A record without `partnerKey` (watches made before it was recorded), or whose user or client is gone, is skipped (`no_identity`): watching again fixes it. Each run is audited with `logChangeRun(service, userId, { outcome, workflowId, workflowInstanceId, changeCount, missedChanges })`, outcomes in `GoogleChangeOutcome`. Runs happen in the process that answered Google, after the answer; a run lost to a restart is covered by the next notification.
- Batch operations and sync use the Reactory queue system (BullMQ)
- All public operations produce audit log entries
- Multi-tenant: organization-specific Google Workspace configurations supported
- Import aliases: `@reactorynet/reactory-core`, `@reactory/server-core/*`
- Public REST routes are mounted under the module route key `/google` (see `index.ts`), so the real paths are `GET /google/auth/url`, `GET /google/auth/callback`, `POST /google/auth/disconnect`, `GET /google/auth/status`, `POST /google/webhooks/pubsub`, `POST /google/webhooks/calendar`, `GET /google/attachment`, `GET /google/drive/{download,export,thumbnail}`. (The specification's `/api/google/...` prefix is not what this server uses.)

---
This file is factual context for universal agents. Do not add system prompts or persona instructions.
