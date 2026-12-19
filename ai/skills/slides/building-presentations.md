# Building and editing Google Slides presentations

Read this before creating a presentation or changing one. Reading needs the `slides`
service (`slides_readonly` is enough); changing needs `slides`; creating in a folder needs
`drive` as well.

## A new presentation

1. **Plan the deck in the conversation first.** List each slide's layout, title, body
   lines and speaker notes, and agree the outline with the user. Every write tool asks
   for approval, so settle the content before the first call.
2. **`CreatePresentation`** with the title (and a `folderId` if the user wants it in a
   folder). The result has `presentationId`, `url` and `slides[]`. Google adds one empty
   title slide; its id is `slides[0].slideId`.
3. **`AddSlide` for each slide, in order.** Leave out `insertionIndex` to add at the end.
   Start with your own title slide, using the `TITLE` layout: `title` is the title and
   `body` becomes the subtitle.
4. **Delete Google's empty first slide** with `DeleteSlide`, using the id from step 2,
   once your slides are in.
5. **`ReadPresentation`** to check the result, then give the user the link.

## Layouts and text

| Layout | Takes |
|---|---|
| `TITLE_AND_BODY` (the default) | `title` and `body` |
| `TITLE` | `title`; `body` goes into the subtitle |
| `TITLE_ONLY`, `SECTION_HEADER`, `MAIN_POINT` | `title` only |
| `BLANK` | Neither title nor body |
| `CAPTION_ONLY`, `TITLE_AND_TWO_COLUMNS`, `SECTION_TITLE_AND_DESCRIPTION`, `ONE_COLUMN_TEXT`, `BIG_NUMBER` | Depends on the theme |

- Placeholders depend on the presentation's theme. When a layout has nowhere to put a part,
  `AddSlide` returns it in `unplaced` and that text is not added. Add the slide again with
  a layout that has the part, or tell the user.
- Only one body box is filled. `TITLE_AND_TWO_COLUMNS` therefore gets text in one column
  only; use two slides, or `TITLE_AND_BODY`.
- In `body`, each line becomes its own paragraph, shown as a bullet in most themes.
- Keep slides short: up to about six lines of a dozen words. Longer text can overflow the
  box. Put detail in `notes` (speaker notes) instead.
- If an error says the slide *was added* and names its `slideId`, the slide exists without
  its text. Delete it (after confirming) and add it again, or tell the user.

## Changing a presentation

1. **`ReadPresentation` first.** Each slide has `slideId`, `index` (from 0), `title`,
   `text[]` (one entry per other shape, and one per table row with cells joined by ` | `),
   `notes` and `skipped` (hidden when presenting).
2. **Change wording** with `ReplacePresentationText`. It replaces every match across the
   presentation, including speaker notes and tables, or only on the slides in `slideIds`.
   Matching ignores case unless `matchCase` is true, and matches inside longer words. It
   returns `occurrencesChanged`; `0` means nothing matched and nothing changed. Copy
   `findText` from the slide's text, never with the ` | ` marks.
3. **Rewrite a slide:** add the new version with `AddSlide` at the slide's `index`, then
   delete the old one with `DeleteSlide`.
4. **Delete a slide** only after the user has confirmed which one; name it by its number
   and title. `DeleteSlide` accepts only a slide id from `ReadPresentation`.
5. **Indexes shift** after every add or delete. Read the presentation again before using an
   index a second time.

## What these tools cannot do

They cannot add images, charts, shapes or tables, change colours, fonts or themes, move
slides, or show or hide slides. Tell the user, and suggest they finish those parts in
Google Slides.
