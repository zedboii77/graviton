export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) {
    return '0';
  }
  if (n < 1000) {
    return String(Math.round(n));
  }
  if (n < 1_000_000) {
    const val = (n / 1000).toFixed(1).replace(/\.0$/, '');
    return `${val}K`;
  }
  const val = (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
  return `${val}M`;
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  }
  const totalSeconds = Math.round(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${mins}m`;
  }
  return `${mins}m ${secs}s`;
}

/** Compact age for tight rows: "now", "5m", "3h", "2d". */
export function formatShortAge(ts: number): string {
  return formatRelativeTime(ts).replace('just now', 'now').replace(/ ago$/, '');
}

export function formatRelativeTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) {
    return '—';
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) {
    return 'just now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

function pickByteUnit(bytes: number): { unit: (typeof BYTE_UNITS)[number]; divisor: number } {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let idx = 0;
  let divisor = 1;
  while (idx < BYTE_UNITS.length - 1 && safe >= divisor * 1024) {
    divisor *= 1024;
    idx += 1;
  }
  return { unit: BYTE_UNITS[idx], divisor };
}

function formatScaledValue(val: number): string {
  if (val >= 100) return String(Math.round(val));
  if (val >= 10) return val.toFixed(1).replace(/\.0$/, '');
  return val.toFixed(1).replace(/\.0$/, '');
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const { unit, divisor } = pickByteUnit(bytes);
  return `${formatScaledValue(bytes / divisor)} ${unit}`;
}

export function formatBytePair(usedBytes: number, totalBytes: number): string {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return formatByteSize(usedBytes);
  }
  const safeUsed = Math.max(0, Number.isFinite(usedBytes) ? usedBytes : 0);
  const { unit, divisor } = pickByteUnit(totalBytes);
  const usedInTotalUnit = safeUsed / divisor;
  if (unit === 'B' || usedInTotalUnit >= 0.1 || safeUsed === 0) {
    const usedText = unit === 'B' ? String(Math.round(usedInTotalUnit)) : formatScaledValue(usedInTotalUnit);
    const totalText = unit === 'B' ? String(Math.round(totalBytes)) : formatScaledValue(totalBytes / divisor);
    return `${usedText} / ${totalText} ${unit}`;
  }
  return `${formatByteSize(safeUsed)} / ${formatByteSize(totalBytes)}`;
}
