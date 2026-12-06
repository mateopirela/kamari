/** Pure chunking/provenance rules shared by uploads and offline backfills.
 * Token sizes use a conservative UTF-8-byte/3 estimate, not Voyage's tokenizer.
 * Unpdf cannot recover layout: only detectable text blocks/headings are kept.
 */
export const CHUNK_VERSION = "manual-sections-v1";
export const EMBEDDING_MODEL = "voyage-4-large";
export const DIMENSIONS = 1024;
export const normalizeCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const estimatedTokens = (s: string) => Math.ceil(new TextEncoder().encode(s).length / 3);

export interface SourcePage { page: number; text: string; page_label: string | null }
export interface ManualSection { ordinal: number; section_path: string[]; pages: SourcePage[] }
export interface ManualChunk {
  ordinal: number; section_ordinal: number; content: string; codes: string[];
}

export function extractCodes(text: string): string[] {
  return [...new Set((text.match(/[A-Za-z0-9]+(?:[-./][A-Za-z0-9]+)*/g) ?? [])
    .filter((s) => /\d/.test(s) && /[a-z-]/i.test(s) && s.length <= 30)
    .map(normalizeCode).filter((s) => s.length >= 2))].slice(0, 128);
}

function pageLabel(text: string): string | null {
  const head = text.slice(0, 220);
  return (head.match(/(?:^|\n)\s*(?:Page\s+)?([A-Z]\d+|\d+\s*-\s*\d+)\s*(?:\n|$)/)?.[1]
    ?? head.match(/^\s*(\d{1,3})(?=\s|[A-Z])/)?.[1]
    ?? head.match(/(?:^|\n)\s*(\d{1,3})\s*(?:\n|$)/)?.[1]
    ?? text.slice(-80).match(/(?:^|\n)\s*(\d+\s*-\s*\d+)\s*$/)?.[1]
    ?? null)?.replace(/\s/g, "") ?? null;
}

const heading = (s: string) => s.length < 120 && (
  /^#{1,6}\s+\S/.test(s) || /^(?:chapter|section)\s+[\dA-Z]/i.test(s) ||
  /^\d+(?:\.\d+)+\s+[A-Z]/.test(s) || /^[A-Z][A-Z /&:()-]{5,}$/.test(s)
);

export function chunkManual(pages: string[], title: string): {
  sections: ManualSection[]; chunks: ManualChunk[];
} {
  const sections: ManualSection[] = [];
  const chunks: ManualChunk[] = [];
  let path = [title.slice(0, 200)];
  let blocks: SourcePage[] = [];
  let size = 0;
  function flush() {
    if (!blocks.length) return;
    const ordinal = sections.length;
    const source: SourcePage[] = [];
    for (const block of blocks) {
      const last = source[source.length - 1];
      if (last?.page === block.page) last.text += `\n\n${block.text}`;
      else source.push({ ...block });
    }
    sections.push({ ordinal, section_path: [...path], pages: source });
    const prefix = path.join(" > ") + "\n\n";
    let child: string[] = [];
    let overlap = "";
    const emit = () => {
      if (!child.length) return;
      const body = child.join("\n\n");
      const content = prefix + (overlap ? `${overlap}\n\n` : "") + body;
      chunks.push({
        ordinal: chunks.length, section_ordinal: ordinal, content, codes: extractCodes(content),
      });
      // Overlap never crosses a parent boundary; source text is not modified.
      overlap = body.slice(-300);
      child = [];
    };
    for (const block of blocks) {
      if (child.length && estimatedTokens(prefix + overlap + child.join("\n\n") + block.text) > 800)
        emit();
      child.push(block.text);
    }
    emit();
    blocks = [];
    size = 0;
  }
  pages.forEach((text, i) => {
    // Detectable tables and numbered procedures stay intact up to the parent
    // bound, even when that makes a child larger than the target token size.
    // Flattened PDF layout cannot be reconstructed by this text-only parser.
    for (const paragraph of text.split(/\n\s*\n/).filter((s) => s.trim())) {
      const parts: string[] = [];
      let rest = paragraph;
      const structured = /\|.*\||(?:^|\n)\s*\d+[.)]\s/.test(paragraph);
      const bound = structured ? 9500 : 1500;
      while (rest.length > bound) {
        let at = rest.lastIndexOf("\n", bound);
        if (at < bound / 2) at = rest.lastIndexOf(" ", bound);
        if (at < bound / 2) at = bound;
        parts.push(rest.slice(0, at));
        rest = rest.slice(at).replace(/^\s+/, "");
      }
      if (rest.trim()) parts.push(rest);
      for (const part of parts) {
        const firstLine = part.split("\n")[0].trim();
        if (heading(firstLine)) {
          flush();
          const level = Math.min(6, firstLine.match(/^(#+)/)?.[1].length ??
            firstLine.match(/^\d+(?:\.\d+)+/)?.[0].split(".").length ?? 1);
          path = [path[0], ...path.slice(1, level), firstLine.replace(/^#+\s*/, "")];
        }
        if (size + part.length > 10000) flush();
        blocks.push({ page: i + 1, text: part, page_label: pageLabel(text) });
        size += part.length + 2;
      }
    }
  });
  flush();
  return { sections, chunks };
}
