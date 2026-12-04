const DAY = 86_400_000, MINUTE = 60_000, HOUR = 60;
const POINT_TARGET = 24;

export function layoutWeek(weekUtc, entries) {
  const first = weekUtc - 8 * HOUR * MINUTE;
  let start = 8 * HOUR, end = 22 * HOUR;
  const days = Array.from({ length: 7 }, (_, index) => {
    const midnight = first + index * DAY, next = midnight + DAY;
    const date = new Date(weekUtc + index * DAY).toISOString().slice(0,10);
    const day = { date, untimed: [], timed: [] };
    for (const item of entries) {
      if (item.start == null) {
        if (item.date === date) day.untimed.push(item);
        continue;
      }
      if (item.kind === 'deadline') {
        if (item.start < midnight || item.start >= next) continue;
        const point = (item.start - midnight) / MINUTE;
        const from = Math.min(point, 24 * HOUR - POINT_TARGET);
        start = Math.min(start, Math.floor(from / HOUR) * HOUR);
        day.timed.push({ item, from, through: point, point });
        continue;
      }
      const finish = Math.max(item.end ?? item.start, item.start + 1);
      if (item.start >= next || finish <= midnight) continue;
      if (item.allDay) { day.untimed.push(item); continue; }
      const from = (Math.max(midnight, item.start) - midnight) / MINUTE;
      const through = (Math.min(next, finish) - midnight) / MINUTE;
      start = Math.min(start, Math.floor(from / HOUR) * HOUR);
      end = Math.max(end, Math.ceil(through / HOUR) * HOUR);
      day.timed.push({ item, from, through });
    }
    day.timed.sort((a,b)=>a.from-b.from || b.through-a.through);
    let cluster = [], lanes = [], clusterEnd = -1;
    function finishCluster() {
      for (const block of cluster) block.lanes = lanes.length;
      cluster = []; lanes = []; clusterEnd = -1;
    }
    for (const block of day.timed) {
      if (block.from >= clusterEnd) finishCluster();
      // Short entries get a readable hit target without obscuring adjacent entries.
      block.visualEnd = Math.min(24 * HOUR, Math.max(block.through, block.from + POINT_TARGET));
      const free = lanes.findIndex(value => value <= block.from);
      block.lane = free < 0 ? lanes.length : free;
      lanes[block.lane] = block.visualEnd;
      clusterEnd = Math.max(clusterEnd, block.visualEnd);
      end = Math.max(end, Math.ceil(block.visualEnd / HOUR) * HOUR);
      cluster.push(block);
    }
    finishCluster();
    return day;
  });
  return { start, end, days };
}
