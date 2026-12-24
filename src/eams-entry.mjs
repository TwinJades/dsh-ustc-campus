/**
 * Structural helpers for EAMS entry pages (course table, exams, training plan).
 *
 * Newer entry pages return HTTP 200 at `/for-std/...` without the old
 * `/info/<id>` redirect and embed the internal student/program IDs in inline
 * scripts.  Those scripts may also mention login paths or phrases in comments,
 * so IDs and login state are read from parsed scripts/DOM instead of matching
 * raw HTML text.
 */
import { load } from './html.mjs';

const MAX_STUDENT_ID_DIGITS = 20;
const MAX_PROGRAM_ID_DIGITS = 12;
const NON_VISIBLE_TAGS = new Set(['script', 'style', 'noscript', 'template']);
const LOGIN_TEXT = /统一身份认证|统一认证|用户登录|账号登录/i;
const LOGIN_TITLE = /登录|统一身份认证|统一认证|\blog\s*in\b|\bsign\s*in\b/i;
const LOGIN_LOCATION = /ucas-sso\/login|passport\.ustc\.edu\.cn\/login/i;

function docOf(source) {
  return typeof source === 'string' ? load(source) : source;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function startsRegex(out) {
  const trimmed = out.replace(/\s+$/, '');
  if (!trimmed) return true;
  const previous = trimmed.at(-1);
  if ('([{,;:=!&|?+-*%^~<>'.includes(previous)) return true;
  const word = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
  return Boolean(word && ['return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'yield', 'await']
    .includes(word[1]));
}

/** Remove JS comments while keeping string and regex literals intact, so comments cannot forge IDs. */
function stripJsComments(source) {
  let out = '';
  let quote = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      out += char;
      if (char === '\\' && index + 1 < source.length) {
        index += 1;
        out += source[index];
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 1;
      out += ' ';
      continue;
    }
    if (char === '/' && startsRegex(out)) {
      out += char;
      let inClass = false;
      for (index += 1; index < source.length; index += 1) {
        const regexChar = source[index];
        out += regexChar;
        if (regexChar === '\\' && index + 1 < source.length) {
          index += 1;
          out += source[index];
        } else if (regexChar === '[') {
          inClass = true;
        } else if (regexChar === ']') {
          inClass = false;
        } else if ((regexChar === '/' && !inClass) || regexChar === '\n' || regexChar === '\r') {
          break;
        }
      }
      continue;
    }
    out += char;
  }
  return out;
}

function inlineScripts($) {
  return $('script:not([src])')
    .toArray()
    .map((element) => stripJsComments($(element).text()));
}

function assignedIds(scripts, names, maxDigits) {
  const pattern = new RegExp(
    String.raw`(?:^|[^A-Za-z0-9_$.])(?:(?:var|let|const)\s+)?(?:window\.)?(?:${names.map(escapeRegExp).join('|')})\s*=\s*['"]?(\d{1,${maxDigits}})['"]?(?=\s*(?:[;,\n\r]|$))`,
    'g'
  );
  const ids = new Set();
  for (const script of scripts) {
    for (const match of script.matchAll(pattern)) ids.add(match[1]);
  }
  return ids;
}

function singleId(ids) {
  if (ids.size === 0) return { id: null, conflict: false };
  if (ids.size === 1) return { id: [...ids][0], conflict: false };
  return { id: null, conflict: true };
}

/** Student ID from inline script variables or the current course-table info path. */
export function extractStudentId(source) {
  const $ = docOf(source);
  const scripts = inlineScripts($);
  const ids = assignedIds(scripts, ['dataId', 'studentId'], MAX_STUDENT_ID_DIGITS);
  const infoPath = new RegExp(
    String.raw`/for-std/course-table/info/(\d{1,${MAX_STUDENT_ID_DIGITS}})(?![0-9])`,
    'g'
  );
  for (const script of scripts) {
    for (const match of script.matchAll(infoPath)) ids.add(match[1]);
  }
  return singleId(ids);
}

/** Training-plan module ID from the `programId` inline script variable. */
export function extractProgramId(source) {
  const $ = docOf(source);
  return singleId(assignedIds(inlineScripts($), ['programId'], MAX_PROGRAM_ID_DIGITS));
}

function hasPasswordInput($) {
  for (const element of $('input').toArray()) {
    if (String($(element).attr('type') ?? '').trim().toLowerCase() === 'password') return true;
  }
  return false;
}

function visibleTextMatches($, pattern) {
  let matched = false;
  const walk = (node) => {
    if (matched || !node) return;
    if (node.type === 'text') {
      if (pattern.test(node.data)) matched = true;
      return;
    }
    if (NON_VISIBLE_TAGS.has(String(node.name ?? '').toLowerCase())) return;
    for (const child of node.children ?? []) {
      walk(child);
      if (matched) return;
    }
  };
  walk($.root()[0]);
  return matched;
}

function attributeMatches($, pattern) {
  for (const element of $('[href], [action], [src]').toArray()) {
    for (const name of ['href', 'action', 'src']) {
      const value = $(element).attr(name);
      if (typeof value === 'string' && pattern.test(value)) return true;
    }
  }
  return false;
}

/** True for a real login document; script and comment text is never considered. */
export function looksLikeLoginHtml(source) {
  if (!source) return false;
  const $ = docOf(source);
  if (hasPasswordInput($)) return true;
  const title = $('title').first().text();
  if (title && LOGIN_TITLE.test(title)) return true;
  return visibleTextMatches($, LOGIN_TEXT)
    || visibleTextMatches($, LOGIN_LOCATION)
    || attributeMatches($, LOGIN_LOCATION);
}
