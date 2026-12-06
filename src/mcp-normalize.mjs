/**
 * Normalization helpers shared by the Host bridge and the stdio MCP server.
 * Both sides still validate independently on their own side of the pipe; this
 * module only keeps the exact duplicate helpers in one place.
 */

import { localMidnight } from './calendar.mjs';
import { sanitizeText } from './public-fetch.mjs';
import { DATE_RE, MAX_EPOCH, MAX_WARNINGS, TIME_RE } from './campus-contract.mjs';

export function exactDate(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!DATE_RE.test(text)) return null;
  try {
    localMidnight(text);
    return text;
  } catch {
    return null;
  }
}

export function clockText(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  return TIME_RE.test(text) ? text : null;
}

export function epochValue(raw) {
  return Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_EPOCH ? raw : null;
}

export function warningList(raw, accept = null) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const warnings = [];
  for (const value of raw) {
    const text = sanitizeText(value, 160);
    if (!text || seen.has(text) || (accept && !accept(text))) continue;
    seen.add(text);
    warnings.push(text);
    if (warnings.length >= MAX_WARNINGS) break;
  }
  return warnings;
}
