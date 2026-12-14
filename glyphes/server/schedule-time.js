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
  const hour = new Date(wallClock(firstDue, timeZone));
  date.setUTCHours(hour.getUTCHours(), hour.getUTCMinutes(), hour.getUTCSeconds(), 0);
  if (repeat === 'daily') date.setUTCDate(date.getUTCDate() + 1);
  else if (repeat === 'weekly') date.setUTCDate(date.getUTCDate() + 7);
  else if (repeat === 'monthly') date.setUTCMonth(date.getUTCMonth() + 1);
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
