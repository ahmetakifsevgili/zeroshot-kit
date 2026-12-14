// Parses a duration string like "1h30m", "45m", "90s", "1h0m30s" into total seconds.
const DURATION_RE = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;

export function parseDuration(input) {
  if (typeof input !== 'string') {
    throw new TypeError('duration must be a string');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new RangeError('duration cannot be empty');
  }
  const match = DURATION_RE.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3])) {
    throw new RangeError(`Invalid duration: ${input}`);
  }
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = match[2] ? Number(match[2]) : 0;
  const seconds = match[3] ? Number(match[3]) : 0;
  return hours * 3600 + minutes * 60 + seconds;
}
