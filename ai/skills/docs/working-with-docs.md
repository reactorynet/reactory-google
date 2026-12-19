# Working with Google Docs

Read this before reading a document for the user, or before creating one or changing one.
Reading needs the `docs` service (`docs_readonly` is enough); writing needs `docs`;
creating in a folder needs `drive` as well.

## Steps

1. **Find the document.** Take the id from a link, or use `SearchDrive` with
   `mimeType = 'application/vnd.google-apps.document' and trashed = false` (see the
   `findingDriveFiles` skill). Confirm the file with the user when the name is ambiguous.
2. **Read it.** `ReadGoogleDoc` before changing anything, so you know what is there and
   what the end of the document looks like.
3. **Choose the tool.** `CreateGoogleDoc` for a new document, `AppendToGoogleDoc` to add
   at the end, `ReplaceGoogleDocText` to change wording that is already there.
4. **Say what will change.** The write tools ask for approval; tell the user the text and
   where it goes first.
5. **Check, then share the link.** Read the document again when the result matters.

## Reading

`ReadGoogleDoc` returns `title`, `url`, `text`, `length` and `truncated`. `text` is a
reading view of the document:

- One line per paragraph.
- The title and headings start with `#`: `# ` for the title and level-1 headings, `## ` for
  level 2, and so on.
- List items, numbered or not, start with `- `, indented two spaces per level.
- A table row is its cells joined with ` | `. Several paragraphs in one cell are joined
  with ` / `.
- People chips show the person's name or email, and link chips their title or address.
- Images, drawings, footnotes, headers and footers are not included.
- Only the document's first tab is read. If the user mentions other tabs, tell them you can
  see only the first one.
- At most 50,000 characters come back. When `truncated` is true, `length` is the full size.
  Tell the user you have read only the first part.

The `#`, `- ` and ` | ` marks are not in the document. Never use them in `findText`.

## Writing is plain text

`content` (in `CreateGoogleDoc`) and `text` (in `AppendToGoogleDoc`) are plain text:

- Each new line starts a new paragraph.
- Markdown is typed as it is: `**bold**`, `# Heading` and `| table |` appear literally.
  Do not use them.
- For headings, write a short line on its own. For a list, start lines with `• ` or with
  numbers. These are plain text, not Docs headings or lists.
- If the user needs headings, bold text, tables or images, tell them these tools write text
  only, and that they can format the document in Google Docs afterwards.

## AppendToGoogleDoc

- Adds `text` at the end of the document. It starts a new paragraph when the last
  paragraph already has text (`newParagraph: true` in the result).
- New paragraphs copy the style of the paragraph they follow. If the document ends with a
  heading or a list item, the added text becomes a heading or list item too. Check the end
  of `ReadGoogleDoc`'s text, and warn the user when that will happen.
- There is no tool for inserting text in the middle of a document. To add words inside a
  paragraph, replace a unique phrase there with the phrase plus the new words.

## ReplaceGoogleDocText

- Replaces **every** match in the document, including in tables. Returns
  `occurrencesChanged`; `0` means nothing matched and nothing changed.
- Matching ignores case unless `matchCase` is true. It also matches inside longer words:
  replacing `cat` changes `category` too. Use a longer, unique piece of text, and
  `matchCase: true` for names and placeholders.
- `findText` must match the document's characters exactly, including spacing,
  punctuation, and curly or straight quotes. Copy it from `ReadGoogleDoc`'s text.
- Before replacing, count the matches in the text you read and tell the user how many will
  change. An empty `replaceText` deletes the matches.
- To fill a template, replace each placeholder in turn, such as `{{client}}` or
  `[DATE]`, with `matchCase: true`.

## CreateGoogleDoc

- Takes `title`, optional `content` and optional `folderId`. Returns `documentId`, `title`
  and `url`.
- If an error says the document *was created* and names its `documentId`, the document
  exists but its text was not added. Add the text with `AppendToGoogleDoc`; do not create
  another document.

## What these tools cannot do

They cannot apply formatting or paragraph styles, insert images or tables, add comments or
suggestions, insert text at a chosen position, delete a section (other than by replacing
its exact text with nothing), or work with any tab but the first. Tell the user rather than
working around it.
