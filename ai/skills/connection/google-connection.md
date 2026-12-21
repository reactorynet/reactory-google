# Connecting Google and fixing permission errors

Read this when a Google tool fails with a connection or permission error, before a task
that needs a Google service the user may not have granted, or when the user asks to
connect, reconnect or disconnect their Google account.

## Service names

Google tools work as the user's own Google account. The account has to be connected, and
the user has to have granted each service a task uses. Tools take **service names**, never
scope URLs:

| Task | Service to check and request |
|---|---|
| Search or send email (`SearchEmail`, `SendEmail`) | `gmail` |
| Calendar events (`ListCalendarEvents`, `CreateCalendarEvent`) | `calendar` |
| Find files (`SearchDrive`) | `drive` (`drive_readonly` is enough to search) |
| Read or write documents | `docs` (`docs_readonly` is enough to read) |
| Read or write spreadsheets | `sheets` (`sheets_readonly` is enough to read) |
| Read or change presentations | `slides` (`slides_readonly` is enough to read) |
| Create a document, spreadsheet or presentation **in a folder** (`folderId`) | `drive` as well |
| Contacts (`ListContacts`) | `contacts` |
| Tasks (`CreateTask`) | `tasks` |

Any other name fails with `GOOGLE_UNKNOWN_SCOPE`.

## Check before a task

Call `GetConnectionStatus` with the services the task needs, for example
`{ "services": ["sheets", "drive"] }`. It checks the connection with Google (at most once
every five minutes), so it notices access the user removed at Google.

| `status` | Meaning | What to do |
|---|---|---|
| `CONNECTED` | Connected, and every service you asked about is granted | Go ahead |
| `PARTIAL_ACCESS` | Connected, but some services you asked about are not granted. The message names them; `services[]` has `granted` per service | Get a link for the missing services (below) |
| `TOKEN_EXPIRED` | Google no longer accepts the stored grant (`needsReconnect: true`) | Get a link for the services the task needs |
| `REVOKED` | Left behind by an older disconnect (`needsReconnect: true`) | Get a link for the services the task needs |
| `DISCONNECTED` | Never connected, or disconnected | Get a link for the services the task needs |

- `CONNECTED` holds even when the one-hour access token has lapsed: the next call
  refreshes it. Do not ask the user to reconnect for that.
- The check compares exact permissions. A user who granted only `sheets_readonly` shows
  `sheets` as not granted. For a task that only reads, try the read tool anyway before
  asking the user to grant more.
- `googleEmail` in the result is the Google account in use. Mention it when the user may
  have several accounts.

## Get the user a link

1. Call `GetAuthUrl` with `services` set to what the task needs. Google keeps the
   permissions the user already granted and adds the new ones.
2. Give the user the `url` from the result as a link. Say which services it asks for
   and why, and ask them to come back when they have finished.
3. When they say they are done, call `GetConnectionStatus` again with the same services,
   then retry the task.

Never write a consent URL yourself; only use the one `GetAuthUrl` returns. Users can also
connect, choose services and disconnect from **Connected Accounts** on their profile page.

## When a tool fails

Failed tools return `success: false`, an `error` message, often a `code`, and for
connection problems `instructions`. When `instructions` are present, follow them.

| Code or error | Meaning | What to do |
|---|---|---|
| `GOOGLE_NOT_CONNECTED` | No Google account is connected | `GetAuthUrl` for the services the task needs |
| `GOOGLE_RECONNECT_REQUIRED` | Google rejected the stored grant. Every Google call fails at once until the user reconnects | `GetAuthUrl`; do not retry the tool first |
| `403` with "insufficient authentication scopes" | The connection lacks the permission for this service | `GetAuthUrl` with that service |
| `401` | Google rejected the access token and no new one could be used (a rejected grant comes back as `GOOGLE_RECONNECT_REQUIRED` instead) | `GetConnectionStatus`; if `needsReconnect`, `GetAuthUrl`; otherwise retry once |
| `403` with any other message, or `404` | The file does not exist, or this Google account cannot open it | Not a connection problem: reconnecting will not help. Check the id, or ask the user to share the file with the connected account |
| `429` | Too many requests | Wait before trying again; do not retry in a loop |
| `GOOGLE_UNKNOWN_SCOPE` | A service name is wrong | Use a name from the table above |

## Disconnecting

- Only disconnect when the user asks to. Disconnecting never fixes an error;
  reconnecting through `GetAuthUrl` does.
- First tell them that every Google tool will stop working until they connect again, and
  ask them to confirm. Then call `DisconnectGoogle` with `confirm: true`.
- `removed: false` means nothing was connected.
- `revokedAtGoogle: false` means the stored credentials were deleted but Google did not
  confirm the revocation. Pass on the link from the message so the user can remove the app
  from their Google Account themselves.
