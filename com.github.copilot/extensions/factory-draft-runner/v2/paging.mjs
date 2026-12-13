export const capacityError = (error) => ['context_length_exceeded', 'prompt_too_large', 'payload_too_large']
  .includes(error?.data?.code ?? error?.code) ||
  /maximum context length|prompt (?:is )?too (?:large|long)|payload too large/i.test(error?.message ?? '');

export function splitContext(blocks) {
  if (blocks.length > 1) {
    const middle = Math.ceil(blocks.length / 2);
    return [blocks.slice(0, middle), blocks.slice(middle)];
  }
  const [block] = blocks;
  if (!block) return null;
  const { text, offset } = block;
  let middle = Math.floor(text.length / 2);
  if (/[\uDC00-\uDFFF]/.test(text[middle] ?? '')) middle--;
  if (!middle) return null;
  const first = text.slice(0, middle);
  return [[{ ...block, text: first }], [{ ...block, text: text.slice(middle), offset: offset + Buffer.byteLength(first) }]];
}
