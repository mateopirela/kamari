/**
 * Reads the text out of a knowledge-base file, one string per page.
 * Server only (route handlers and scripts/import-manuals.ts): no "@/..."
 * imports here, so the script can load this file directly.
 */
import { extractText, getDocumentProxy } from "unpdf";

/** Characters kept per page: a dense manual page is about 5,000. */
const MAX_PAGE_CHARS = 20_000;
const TEXT_PAGE_CHARS = 3_000;

const clean = (s: string) =>
  s
    // Postgres text cannot hold a NUL; other control characters are noise.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_PAGE_CHARS);

const isPdf = (body: Uint8Array) =>
  body[0] === 0x25 && body[1] === 0x50 && body[2] === 0x44 && body[3] === 0x46; // %PDF

const isText = (fileName: string, contentType: string) =>
  /\.(txt|md|markdown)$/i.test(fileName) || contentType.startsWith("text/");

/** Splits plain text into page-sized pieces at paragraph breaks. */
function paginate(text: string): string[] {
  const pages: string[] = [];
  let page = "";
  for (const para of text.split(/\n\s*\n/)) {
    if (page && page.length + para.length > TEXT_PAGE_CHARS) {
      pages.push(page);
      page = "";
    }
    page += (page ? "\n\n" : "") + para;
    while (page.length > MAX_PAGE_CHARS) {
      pages.push(page.slice(0, MAX_PAGE_CHARS));
      page = page.slice(MAX_PAGE_CHARS);
    }
  }
  if (page) pages.push(page);
  return pages;
}

export interface DocText {
  /** Text of each page, in order; "" for a page with no text (a scan, a drawing). */
  pages: string[];
}

/**
 * The text of a PDF or plain-text file. Null when the file is a kind this app
 * stores but cannot read (an image, a Word file). Throws on a damaged PDF.
 */
export async function readDocText(
  body: Uint8Array,
  fileName: string,
  contentType: string,
): Promise<DocText | null> {
  if (isPdf(body)) {
    // pdf.js takes ownership of the buffer it is given: hand it a copy.
    const pdf = await getDocumentProxy(new Uint8Array(body));
    const { text } = await extractText(pdf, { mergePages: false });
    return { pages: text.map(clean) };
  }
  if (isText(fileName, contentType))
    return { pages: paginate(new TextDecoder().decode(body)).map(clean) };
  return null;
}

/** Rows for public.doc_pages; pages without text are left out. */
export const pageRows = (docId: string, pages: string[]) =>
  pages.flatMap((content, i) => (content ? [{ doc_id: docId, page: i + 1, content }] : []));
