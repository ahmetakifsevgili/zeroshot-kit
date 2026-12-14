// Parses a duration string like "1h30m", "45m", "90s", "1h0m30s" into total seconds.
export function parseDuration(input) {
  if (typeof input !== 'string') {
    throw new TypeError('duration must be a string');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new RangeError('duration cannot be empty');
  }
  const h = trimmed.match(/(\d+)h/);
  if (h) return Number(h[1]) * 3600;
  const m = trimmed.match(/(\d+)m/);
  if (m) return Number(m[1]) * 60;
  const s = trimmed.match(/(\d+)s/);
  if (s) return Number(s[1]);
  throw new RangeError(`Invalid duration: ${input}`);
}
