export function normalizeWhitespace(text) {
  return String(text).trim().replace(/\s+/g, ' ');
}
