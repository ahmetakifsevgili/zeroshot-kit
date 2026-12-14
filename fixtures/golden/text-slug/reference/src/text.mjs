const TURKISH_MAP = {
  Ç: 'c',
  ç: 'c',
  Ğ: 'g',
  ğ: 'g',
  İ: 'i',
  ı: 'i',
  Ö: 'o',
  ö: 'o',
  Ş: 's',
  ş: 's',
  Ü: 'u',
  ü: 'u',
};

export function normalizeWhitespace(text) {
  return String(text).trim().replace(/\s+/g, ' ');
}

export function slugify(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  return text
    .replace(/[ÇçĞğİıÖöŞşÜü]/g, (ch) => TURKISH_MAP[ch])
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
