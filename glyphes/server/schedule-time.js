'use strict';

function wallClock(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
}

function nextDue(due, repeat, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, firstDue = due) {
  const day = 86400000;
  const date = new Date(wallClock(due, timeZone));
  const first = new Date(wallClock(firstDue, timeZone));
  date.setUTCHours(first.getUTCHours(), first.getUTCMinutes(), first.getUTCSeconds(), 0);
  if (repeat === 'daily') date.setUTCDate(date.getUTCDate() + 1);
  else if (repeat === 'weekly') date.setUTCDate(date.getUTCDate() + 7);
  else if (repeat === 'monthly') {
    // The 31st becomes the last day of a shorter month, then the 31st again.
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 2, 0)).getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + 1, Math.min(first.getUTCDate(), lastDay));
  }
  else if (repeat === 'weekdays') { do date.setUTCDate(date.getUTCDate() + 1); while ([0, 6].includes(date.getUTCDay())); }
  else return null;

  // Check both offsets around a DST transition. Use the first occurrence
  // during a fall overlap and advance by the gap for a missing spring time.
  const target = date.getTime();
  const candidates = [target - day, target + day].map(t => target - (wallClock(t, timeZone) - t));
  const exact = candidates.filter(t => wallClock(t, timeZone) === target);
  return exact.length ? Math.min(...exact) : Math.max(...candidates);
}

module.exports = { nextDue };
