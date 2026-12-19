# Finding files in Google Drive

Read this when the user names a document, spreadsheet, presentation or folder instead of
giving a link, or when you need a folder for a new file. `SearchDrive` needs the `drive`
service (`drive_readonly` is enough).

## Take the id from a link

When the user gives a link, take the id from it. You do not need to search.

| Link | Id |
|---|---|
| `docs.google.com/document/d/ID/edit` | document id |
| `docs.google.com/spreadsheets/d/ID/edit#gid=0` | spreadsheet id (the `gid` number is one sheet's `sheetId`, not the spreadsheet id) |
| `docs.google.com/presentation/d/ID/edit` | presentation id |
| `drive.google.com/drive/folders/ID` | folder id |
| `drive.google.com/file/d/ID/view` | file id |

## Writing a SearchDrive query

`query` is a Drive search expression, not plain words. A bare word such as `Budget` is
rejected by Google. Build the expression from these parts:

| Part | Finds |
|---|---|
| `name contains 'Budget'` | Names with a word that starts with "Budget". Matching is from the start of words: for a file called HelloWorld, `'Hello'` matches and `'World'` does not |
| `name = 'Q3 Budget'` | That exact name |
| `fullText contains 'invoice'` | Files whose name, description or content contains the term |
| `mimeType = 'application/vnd.google-apps.document'` | Google Docs documents |
| `mimeType = 'application/vnd.google-apps.spreadsheet'` | Google Sheets spreadsheets |
| `mimeType = 'application/vnd.google-apps.presentation'` | Google Slides presentations |
| `mimeType = 'application/vnd.google-apps.folder'` | Folders |
| `'FOLDER_ID' in parents` | Files directly inside a folder |
| `trashed = false` | Leaves out files in the trash. **Always add it**; without it, trashed files come back too |
| `modifiedTime > '2026-01-01T00:00:00'` | Files changed after a date and time (UTC) |
| `sharedWithMe = true` | Files other people shared with the user |
| `starred = true` | Starred files |

- Join parts with `and`, `or` and `not`, and group them with parentheses.
- Put values in single quotes. Escape a single quote inside a value with a backslash:
  `name contains 'Ann\'s'`. In a JSON tool argument the backslash itself is escaped:
  `"name contains 'Ann\\'s'"`.

Examples:

- A spreadsheet by name:
  `name contains 'Budget' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`
- A folder by name:
  `name = 'Reports' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
- Documents in a folder:
  `'FOLDER_ID' in parents and mimeType = 'application/vnd.google-apps.document' and trashed = false`
- Anything changed this month that mentions a term:
  `fullText contains 'renewal' and modifiedTime > '2026-12-01T00:00:00' and trashed = false`

## Reading the results

`SearchDrive` returns `files[]`, each with `id`, `name`, `mimeType`, `webViewLink`,
`modifiedTime`, `owners` and `parents`. `pageSize` sets how many come back: 20 by default,
at most 100.

- **More than one match:** list the names, last-modified dates and owners, and ask the user
  which one they mean. Do not guess, and never write to a file the user has not confirmed.
- **`nextPageToken` in the result:** more files matched than were returned. The tool cannot
  fetch the next page, so narrow the query instead.
- **No match:** try fewer letters of the first word, drop the `mimeType` part, try
  `fullText contains`, or ask the user for the link.
- **Shared drives:** files that live only in a shared drive are not searched. Ask the user
  for the link; the Docs, Sheets and Slides tools still work with its id.

## Folders for new files

`CreateGoogleDoc`, `CreateSpreadsheet` and `CreatePresentation` take a `folderId`. Find the
folder with a folder query, confirm it with the user, and pass its `id`. Creating in a
folder needs the `drive` service as well. Without a `folderId`, the file goes into the top
level of the user's My Drive.
