const DAY = 86_400_000, MINUTE = 60_000, HOUR = 60;
// Time geometry is expressed in minutes; short entries reserve room for a label.
const TARGET_POINTS = 24;

export const COURSE_COLOR_SLOTS = 8;
// The agenda opens at the normal Beijing day window. The grid itself may grow
// to show early or late items, but items outside this window are presented as
// pinned one-line markers until the reader scrolls to their real position.
export const DEFAULT_START = 7 * HOUR + 50;
export const DEFAULT_END = 18 * HOUR + 20;

export function layoutWeek(weekUtc, entries, assignments = []) {
  const first = weekUtc - 8 * HOUR * MINUTE;
  let start = DEFAULT_START, end = DEFAULT_END;
  const deadlines = Array.from({ length: 7 }, () => []);
  for (const assignment of assignments) {
    if (assignment.done || typeof assignment.dueAt !== 'string') continue;
    const due = Date.parse(assignment.dueAt);
    const index = Math.floor((due - first) / DAY);
    if (!Number.isInteger(index) || index < 0 || index >= 7) continue;
    deadlines[index].push({ item: assignment, point: (due - first - index * DAY) / MINUTE });
  }
  function deadlineBlock(item, point) {
    // Keep the label for an in-window deadline inside the daytime viewport.
    const from = Math.min(point, (point <= DEFAULT_END ? DEFAULT_END : 24 * HOUR) - TARGET_POINTS);
    if (from < start) start = Math.floor(from / HOUR) * HOUR;
    return { item, point, from, through: point };
  }
  const days = Array.from({ length: 7 }, (_, index) => {
    const midnight = first + index * DAY, next = midnight + DAY;
    const date = new Date(weekUtc + index * DAY).toISOString().slice(0,10);
    const day = { date, untimed: [], timed: [] };
    for (const item of entries) {
      if (item.kind === 'task' && item.done && (item.allDay || item.start == null || !(item.end > item.start))) continue;
      if (item.start == null) {
        if (item.date === date) day.untimed.push(item);
        continue;
      }
      const finish = item.end > item.start ? item.end : item.start + 1;
      if (item.start >= next || finish <= midnight) continue;
      if (item.allDay) { day.untimed.push(item); continue; }
      if (item.kind === 'task' && !(item.end > item.start)) {
        if (item.start >= midnight) day.timed.push(deadlineBlock(item, (item.start - midnight) / MINUTE));
        continue;
      }
      const from = (Math.max(midnight, item.start) - midnight) / MINUTE;
      const through = (Math.min(next, finish) - midnight) / MINUTE;
      if (from < start) start = Math.floor(from / HOUR) * HOUR;
      day.timed.push({ item, from, through });
    }
    for (const { item, point } of deadlines[index]) day.timed.push(deadlineBlock(item, point));
    day.timed = arrangeDay(day.timed, date);
    markPins(day.timed);
    for (const block of day.timed) {
      if (block.visualEnd > end) end = Math.ceil(block.visualEnd / HOUR) * HOUR;
    }
    return day;
  });
  return { start, end, defaultStart: DEFAULT_START, defaultEnd: DEFAULT_END, days };
}

function markPins(blocks) {
  for (const block of blocks) {
    if (block.point !== undefined) {
      if (block.point < DEFAULT_START) block.pin = 'early';
      else if (block.point > DEFAULT_END) block.pin = 'late';
    } else if (block.through <= DEFAULT_START) {
      block.pin = 'early';
    } else if (block.from >= DEFAULT_END) {
      block.pin = 'late';
    }
  }
}

// Official rows carry a local opaque key derived from the course code.
export function courseIdentity(item) {
  if (item?.courseKey) return `key:${item.courseKey}`;
  const code = item?.courseCode ?? item?.code;
  if ((typeof code === 'string' && code.trim()) || typeof code === 'number') {
    const text = String(code).trim();
    if (text) return `code:${text}`;
  }
  return `title:${String(item?.title ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()}`;
}

export function hashCourseIdentity(identity) {
  let hash = 0x811c9dc5;
  for (const char of String(identity)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Pick a theme slot for a course identity: start at its stable hash slot and
 * linearly probe while the palette has room; once all slots are taken, keep
 * the stable hash so the same course never changes color.
 */
export function assignCourseSlot(identity, taken) {
  const preferred = hashCourseIdentity(identity) % COURSE_COLOR_SLOTS;
  if (taken.size >= COURSE_COLOR_SLOTS) return preferred;
  let slot = preferred;
  for (let step = 0; step < COURSE_COLOR_SLOTS && taken.has(slot); step += 1) {
    slot = (slot + 1) % COURSE_COLOR_SLOTS;
  }
  return taken.has(slot) ? preferred : slot;
}

function arrangeDay(blocks, date) {
  // Exact original start/end (not the day-clipped window) groups courses that
  // are taught in the same time slot. Same title is not required: two courses
  // meeting at the same time stack, different teachers or rooms included.
  const groups = new Map();
  for (const block of blocks) {
    const { item } = block;
    if (item.kind !== 'course') continue;
    if (!Number.isFinite(item.start) || !Number.isFinite(item.end) || item.end <= item.start) continue;
    const key = `${date}|${item.start}|${item.end}`;
    const group = groups.get(key);
    if (group) group.push(block);
    else groups.set(key, [block]);
  }

  const units = [];
  const stacked = new Set();
  for (const [stackKey, members] of groups) {
    if (members.length < 2) continue;
    members.sort(compareMembers);
    members.forEach((block, stackIndex) => {
      block.visualEnd = block.through;
      block.stackKey = stackKey;
      block.stackIndex = stackIndex;
      block.stackCount = members.length;
      stacked.add(block);
    });
    const head = members[0];
    units.push({
      stackKey,
      members,
      from: head.from,
      through: head.through,
      visualEnd: head.through,
      // A stack keeps its real vertical range; when rows would be too short
      // the timeline shows one "N stacked" entry instead of shrinking text.
      compact: (head.through - head.from) / members.length < TARGET_POINTS
    });
  }
  for (const block of blocks) {
    if (stacked.has(block)) continue;
    // Deadline hit targets stay usable at midnight without moving the point itself.
    block.visualEnd = block.point !== undefined ? block.from + TARGET_POINTS
      : block.item.end > block.item.start ? block.through : Math.min(24 * HOUR, block.from + TARGET_POINTS);
    units.push(block);
  }
  units.sort((a, b) => a.from - b.from || b.through - a.through || compareText(unitKey(a), unitKey(b)));
  layoutDay(units);
  return units;
}

function compareMembers(a, b) {
  return compareText(String(a.item.title ?? ''), String(b.item.title ?? ''))
    || compareText(String(a.item.id ?? ''), String(b.item.id ?? ''));
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unitKey(unit) {
  return unit.members ? `stack:${unit.stackKey}` : `item:${unit.item?.id ?? ''}`;
}

function layoutDay(units) {
  let cluster = [], clusterEnd = -Infinity;
  for (const unit of units) {
    if (unit.from >= clusterEnd) {
      layoutCluster(cluster);
      cluster = [];
      clusterEnd = -Infinity;
    }
    cluster.push(unit);
    clusterEnd = Math.max(clusterEnd, unit.visualEnd);
  }
  layoutCluster(cluster);
}

function layoutCluster(units) {
  if (!units.length) return;
  // Courses and everything else are laid out as separate lane families so a
  // course column never shares a lane with an event, even when the event
  // starts earlier. Both families still participate in the same cluster.
  const isCourse = (unit) => Boolean(unit.members) || unit.item?.kind === 'course';
  const courses = units.filter(isCourse);
  const others = units.filter((unit) => !isCourse(unit));
  const courseLanes = assignLanes(courses);
  const otherLanes = assignLanes(others);
  const lanes = courseLanes + otherLanes;
  for (const unit of courses) publishLanes(unit, 0, lanes);
  for (const unit of others) publishLanes(unit, courseLanes, lanes);
}

function assignLanes(units) {
  const ends = [];
  for (const unit of units) {
    const free = ends.findIndex(value => value <= unit.from);
    unit.lane = free < 0 ? ends.length : free;
    ends[unit.lane] = unit.visualEnd;
  }
  return ends.length;
}

function publishLanes(unit, offset, lanes) {
  unit.lane += offset;
  unit.lanes = lanes;
  if (!unit.members) return;
  for (const member of unit.members) {
    member.lane = unit.lane;
    member.lanes = lanes;
  }
}
