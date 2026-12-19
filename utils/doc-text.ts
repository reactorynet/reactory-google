/**
 * Plain-text views of a Google Docs document, built from the Docs API body.
 *
 * Kept out of DocsService so the service module exports only the service
 * (tests find the service class as the module's first exported function).
 */

export const DOCUMENT_MIME_TYPE = 'application/vnd.google-apps.document';

/** Longest text ReadGoogleDoc and `getDocumentContent` return by default. */
export const DEFAULT_DOC_TEXT_LIMIT = 50000;

export const documentUrl = (documentId: string): string =>
  `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`;

/** The text one paragraph element shows: a text run, a person chip or a link chip. */
const elementText = (element: any): string => {
  if (typeof element?.textRun?.content === 'string') return element.textRun.content;
  if (typeof element?.autoText?.content === 'string') return element.autoText.content;
  const person = element?.person?.personProperties;
  if (person) return person.name || person.email || '';
  const link = element?.richLink?.richLinkProperties;
  if (link) return link.title || link.uri || '';
  return '';
};

/**
 * A paragraph as one line: its text without the closing newline, with line
 * breaks inside it kept. Headings start with `#` marks and list items with
 * `- `, indented by nesting level, so the structure survives as text.
 */
export function paragraphLine(paragraph: any): string {
  const text = (paragraph?.elements ?? [])
    .map(elementText)
    .join('')
    .replace(/\n$/, '')
    .replace(/\u000b/g, '\n');

  const style: string = paragraph?.paragraphStyle?.namedStyleType ?? '';
  const heading = /^HEADING_([1-6])$/.exec(style);
  if (text && heading) return `${'#'.repeat(Number(heading[1]))} ${text}`;
  if (text && style === 'TITLE') return `# ${text}`;
  if (paragraph?.bullet) {
    const level = Number(paragraph.bullet.nestingLevel) || 0;
    return `${'  '.repeat(level)}- ${text}`;
  }
  return text;
}

/**
 * The lines of a run of structural elements: one per paragraph, and one per
 * table row with the cells joined by ` | ` (rows with no text are left out).
 */
export function contentLines(content: any[] | undefined | null): string[] {
  const lines: string[] = [];
  for (const element of content ?? []) {
    if (element?.paragraph) {
      lines.push(paragraphLine(element.paragraph));
    } else if (element?.table) {
      for (const row of element.table.tableRows ?? []) {
        const cells: string[] = (row?.tableCells ?? []).map((cell: any) =>
          contentLines(cell?.content).filter(Boolean).join(' / '),
        );
        if (cells.some((cell) => cell.trim() !== '')) lines.push(cells.join(' | '));
      }
    } else if (element?.tableOfContents) {
      lines.push(...contentLines(element.tableOfContents.content));
    }
  }
  return lines;
}

/** The document's body as text, one line per paragraph. */
export function documentText(document: any): string {
  return contentLines(document?.body?.content).join('\n').replace(/\n+$/, '');
}

/** The text of the body's last paragraph, or '' when it is empty or not a paragraph. */
export function lastParagraphText(document: any): string {
  const content: any[] = document?.body?.content ?? [];
  const last = content[content.length - 1];
  if (!last?.paragraph) return '';
  return (last.paragraph.elements ?? []).map(elementText).join('').replace(/\n$/, '');
}
