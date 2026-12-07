export function formatYouthTimeText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(text);
  return match ? `${match[1]} ${match[2]}` : text;
}

export function formatYouthTimeWindow(start, end) {
  const from = formatYouthTimeText(start);
  const to = formatYouthTimeText(end);
  if (!from || !to || from === to) return from || to;
  return from.slice(0, 10) === to.slice(0, 10) ? `${from} – ${to.slice(11)}` : `${from} – ${to}`;
}

export function formatYouthQuota(
  item,
  { seriesFallback = '各场次为准', unlimitedFallback = '不限', includeUnitInRatio = true } = {}
) {
  if (!item) return '';
  if (item.isSeries) return seriesFallback;
  const unit = item.unit === 'team' ? '队' : '人';
  const parts = [];
  if (item.enrollmentRatio) {
    parts.push(`报名 ${item.enrollmentRatio}${includeUnitInRatio ? unit : ''}`);
  } else {
    if (Number.isSafeInteger(item.enrolledCount)) parts.push(`报名 ${item.enrolledCount}${unit}`);
    if (Number.isSafeInteger(item.capacity)) parts.push(`上限 ${item.capacity}${unit}`);
  }
  if (Number.isSafeInteger(item.remainingSlots) && item.remainingSlots >= 0) {
    parts.push(`余 ${item.remainingSlots}${unit}`);
  }
  if (!parts.length && item.unlimited === true) parts.push(unlimitedFallback);
  return parts.join(' · ');
}
