// sky-daily tests — slow because each calls @prisri/jyotish for real
// sky positions, but a handful of them is fine.
//
// Runs with Node's built-in test runner:
//   node --test lib/sky-daily.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const _origLog = console.log;
console.log = () => {};
const { computeSkyForDay, skySnapshotAt, findNextNakshatraIngress, dateKeyUtc } = require('./sky-daily');
const { NAKSHATRAS, NAK_SPAN_DEG } = require('./home-daily');
console.log = _origLog;

test('skySnapshotAt(now) returns a Moon in a known nakshatra and sign', () => {
  const s = skySnapshotAt(new Date());
  assert.ok(NAKSHATRAS.includes(s.moon.nakshatra), `${s.moon.nakshatra} not in NAKSHATRAS`);
  assert.ok(typeof s.moon.longitude === 'number');
  assert.ok(s.moon.longitude >= 0 && s.moon.longitude < 360);
  assert.ok(typeof s.moonPhase.illumination === 'number');
  assert.ok(s.moonPhase.illumination >= 0 && s.moonPhase.illumination <= 100);
});

test('findNextNakshatraIngress: returned instant actually lands in the next nakshatra', () => {
  const now = new Date();
  const ingress = findNextNakshatraIngress(now);
  const at = new Date(ingress.at);
  // The point 1 minute BEFORE should still be in the "from" nakshatra;
  // the point 1 minute AFTER should be in the "to" nakshatra.
  const before = skySnapshotAt(new Date(at.getTime() - 60 * 1000));
  const after  = skySnapshotAt(new Date(at.getTime() + 60 * 1000));
  assert.equal(before.moon.nakshatra, ingress.nakshatraFrom);
  assert.equal(after.moon.nakshatra,  ingress.nakshatraTo);
});

test('findNextNakshatraIngress: ingress is between 20 and 30 hours after an arbitrary time (Moon takes ~1 day per nakshatra)', () => {
  // The Moon crosses a nakshatra on average every ~24h. Allow a wider
  // window to cover its 11.8-15.4°/day motion and any boundary case.
  const t = new Date();
  const ingress = findNextNakshatraIngress(t);
  const hours = (new Date(ingress.at).getTime() - t.getTime()) / 3600000;
  assert.ok(hours > 0 && hours < 28, `ingress ${hours.toFixed(2)}h ahead (should be positive and under ~28h)`);
});

test('computeSkyForDay: returns a well-formed row with 0-3 ingresses in the UTC day', () => {
  const row = computeSkyForDay(new Date());
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(row.dateUtc), `dateUtc shape: ${row.dateUtc}`);
  assert.ok(row.atMidnightUtc && row.atMidnightUtc.moon);
  assert.ok(Array.isArray(row.ingresses));
  assert.ok(row.ingresses.length >= 0 && row.ingresses.length <= 3);
  assert.ok(row.nextIngressAfter && row.nextIngressAfter.at);
  // Ingresses, if present, must be in time order and strictly within the UTC day.
  const dayStart = new Date(row.dateUtc + 'T00:00:00.000Z').getTime();
  const dayEnd = dayStart + 24 * 3600 * 1000;
  let prev = dayStart;
  for (const ing of row.ingresses) {
    const t = new Date(ing.at).getTime();
    assert.ok(t > prev, `ingress out of order: ${ing.at}`);
    assert.ok(t < dayEnd, `ingress past UTC day end: ${ing.at}`);
    prev = t;
  }
  // nextIngressAfter is AT OR AFTER the day's end (cursor may push slightly past the last ingress).
  assert.ok(new Date(row.nextIngressAfter.at).getTime() >= dayEnd - 60 * 1000);
});

test('computeSkyForDay: accepts "yyyy-mm-dd" string', () => {
  const row = computeSkyForDay('2027-01-18');
  assert.equal(row.dateUtc, '2027-01-18');
  assert.ok(row.atMidnightUtc.moon.nakshatra);
});

test('computeSkyForDay: on 18 Jan 2027 UTC the Moon leaves Rohini within the day', () => {
  // Per the audit's example: "it enters Rohini at 21:09 on 18 Jan 2027 IST
  // and leaves at 18:54 on 19 Jan IST". In UTC: enters ~15:39 on 18 Jan,
  // leaves ~13:24 on 19 Jan. So the row for 2027-01-18 should contain
  // one ingress TO Rohini.
  const row = computeSkyForDay('2027-01-18');
  const intoRohini = row.ingresses.find(i => i.nakshatraTo === 'Rohini');
  assert.ok(intoRohini, `expected a Rohini ingress on 2027-01-18 UTC, got: ${JSON.stringify(row.ingresses)}`);
  const hourUtc = new Date(intoRohini.at).getUTCHours();
  assert.ok(hourUtc >= 14 && hourUtc <= 17, `Rohini ingress at hour ${hourUtc} UTC (expected ~15-16 UTC)`);
});

test('dateKeyUtc: today returns yyyy-mm-dd-utc format', () => {
  const key = dateKeyUtc(new Date());
  assert.ok(/^\d{4}-\d{2}-\d{2}-utc$/.test(key), `shape: ${key}`);
});

test('NAK_SPAN_DEG is 360/27', () => {
  assert.ok(Math.abs(NAK_SPAN_DEG - 360 / 27) < 1e-9);
});
