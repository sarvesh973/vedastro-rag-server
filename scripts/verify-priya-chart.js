#!/usr/bin/env node
// Verify the Priya reference chart (the one all mocks and §12 of the
// engineering prompt lean on) against this repo's actual ephemeris.
//
// Runs @prisri/jyotish with the in-tree Lahiri correction applied, for
// the same input the mocks name: 25 March 1996, 04:17 local time,
// Varanasi (25.3176 N, 82.9739 E). Prints every expected value side by
// side with what the ephemeris actually produces, with a PASS/FAIL per
// row at 0.1° tolerance.
//
// Nothing here writes to Firestore, hits the network, or costs money.
// A clean PASS locks the test values as the TDD gate for the
// dynamic-content work. A FAIL means the mocks are wrong — update them,
// not the ephemeris.

const { getKundli, Observer } = require('@prisri/jyotish');
const { applyAyanamsaCorrection } = require('../lib/ayanamsa-correction');
const { DateTime } = require('luxon');
const geoTz = require('geo-tz');

// Patch the library's Lahiri ayanamsa BEFORE any chart is computed.
// Same call, same order, as index.js at startup.
const ayFix = applyAyanamsaCorrection();
console.log(
  `[ayanamsa] ${ayFix.applied ? 'CORRECTED' : 'not applied'}: ${ayFix.reason}` +
  (ayFix.errorArcsec !== null ? ` (epoch error ${ayFix.errorArcsec.toFixed(3)}")` : ''),
);
console.log();

// ── Priya's birth data ─────────────────────────────────────────────
const BIRTH = {
  year: 1996, month: 3, day: 25,
  hour: 4, minute: 17,
  lat: 25.3176, lon: 82.9739,
  place: 'Varanasi, India',
};

// Resolve the timezone the same way calculateChart does: geo-tz over
// the birth coords, so the birth date's own offset is applied.
const zones = geoTz.find(BIRTH.lat, BIRTH.lon);
const tzName = (zones && zones[0]) || 'Asia/Kolkata';
const localDt = DateTime.fromObject(
  { year: BIRTH.year, month: BIRTH.month, day: BIRTH.day, hour: BIRTH.hour, minute: BIRTH.minute },
  { zone: tzName },
);
if (!localDt.isValid) throw new Error('Invalid birth datetime');
const dob = localDt.toUTC().toJSDate();

console.log(`Birth: ${BIRTH.day}/${BIRTH.month}/${BIRTH.year} ${BIRTH.hour}:${String(BIRTH.minute).padStart(2, '0')} ${tzName}`);
console.log(`Place: ${BIRTH.place} (${BIRTH.lat}, ${BIRTH.lon})`);
console.log(`UTC:   ${dob.toISOString()}`);
console.log();

const observer = new Observer(BIRTH.lat, BIRTH.lon, 0);
const chart = getKundli(dob, observer);

// ── Expected values (from the current mocks + §12 of the prompt) ───
// Degrees are degrees-in-sign. Tolerance is 0.1° per the prompt.
const EXPECTED = {
  lagnaD1: 'Aquarius',
  moon: { sign: 'Taurus', degree: 17.4, nakshatra: 'Rohini', houseFromLagna: 4 },
  jupiter: { sign: 'Sagittarius', degree: 21.4, houseFromLagna: 11 },
  venus: { sign: 'Aries', degree: 26.5, houseFromLagna: 3 },
  rahu: { sign: 'Virgo', degree: 24.2, houseFromLagna: 8 },
  ketu: { sign: 'Pisces', degree: 24.2, houseFromLagna: 2 },
  secondHouseGrahas: ['Sun', 'Mars', 'Mercury', 'Saturn', 'Ketu'],
  jupiterMahadashaStartYear: 2025,
  jupiterMahadashaEndYear: 2041,
  mulank: 7, // 2 + 5
  lagnaD9: 'Scorpio',
  lagnaD10: 'Pisces',
};

const TOL_DEG = 0.1;

// ── Report helpers ─────────────────────────────────────────────────
let fails = 0;
function row(label, expected, actual, ok) {
  const mark = ok ? '✅' : '❌';
  if (!ok) fails++;
  console.log(`${mark} ${label.padEnd(30)} expected: ${String(expected).padEnd(28)} actual: ${actual}`);
}
function eq(label, expected, actual) {
  row(label, expected, actual, String(expected) === String(actual));
}
function near(label, expected, actual) {
  const d = typeof actual === 'number' ? Math.abs(actual - expected) : NaN;
  row(label, `${expected}° ±${TOL_DEG}`, typeof actual === 'number' ? `${actual.toFixed(2)}°` : String(actual), d <= TOL_DEG);
}
function arrEq(label, expected, actual) {
  const e = [...expected].sort().join(',');
  const a = [...(actual || [])].sort().join(',');
  row(label, `[${expected.join(',')}]`, `[${actual ? actual.join(',') : ''}]`, e === a);
}

// Helper: find which house (1-based from Lagna) a planet sits in.
function houseOf(planet) {
  const idx = chart.houses.findIndex(h => h.planets.includes(planet));
  return idx >= 0 ? idx + 1 : null;
}

// Helper: degree-in-sign of a planet.
function degInSign(planet) {
  const p = chart.planets[planet];
  return p ? p.longitude % 30 : null;
}

// ── 1. Lagna D1 ────────────────────────────────────────────────────
console.log('── D1 Rashi chart ───────────────────────────────────────');
eq('Lagna (D1)', EXPECTED.lagnaD1, chart.ascendant.rashiName);

// ── 2. Moon ────────────────────────────────────────────────────────
const moon = chart.planets.Moon;
eq('Moon sign', EXPECTED.moon.sign, moon.rashiName);
near('Moon degree-in-sign', EXPECTED.moon.degree, degInSign('Moon'));
eq('Moon nakshatra', EXPECTED.moon.nakshatra, moon.nakshatra);
eq('Moon house from Lagna', EXPECTED.moon.houseFromLagna, houseOf('Moon'));

// ── 3. Other key planets ───────────────────────────────────────────
for (const key of ['jupiter', 'venus', 'rahu', 'ketu']) {
  const name = key.charAt(0).toUpperCase() + key.slice(1);
  const p = chart.planets[name];
  const exp = EXPECTED[key];
  if (!p) { row(`${name} (missing)`, exp.sign, 'not-found', false); continue; }
  eq(`${name} sign`, exp.sign, p.rashiName);
  near(`${name} degree-in-sign`, exp.degree, degInSign(name));
  eq(`${name} house from Lagna`, exp.houseFromLagna, houseOf(name));
}

// ── 4. 2nd-house stack (the First Insight headline fact) ───────────
const house2 = chart.houses[1]; // index 1 = 2nd house
const stack = house2 ? house2.planets.filter(p => !['Uranus', 'Neptune', 'Pluto'].includes(p)) : [];
arrEq('Grahas in 2nd house', EXPECTED.secondHouseGrahas, stack);

// ── 5. Jupiter mahadasha window ────────────────────────────────────
console.log();
console.log('── Dasha ────────────────────────────────────────────────');
const jupMaha = (chart.dasha.mahadashas || []).find(m => m.planet === 'Jupiter');
if (!jupMaha) {
  row('Jupiter mahadasha', 'present', 'not-found', false);
} else {
  const startY = new Date(jupMaha.startTime).getUTCFullYear();
  const endY = new Date(jupMaha.endTime).getUTCFullYear();
  eq('Jupiter mahadasha start year', EXPECTED.jupiterMahadashaStartYear, startY);
  eq('Jupiter mahadasha end year',   EXPECTED.jupiterMahadashaEndYear,   endY);
  console.log(`   (full window: ${new Date(jupMaha.startTime).toISOString().slice(0, 10)} → ${new Date(jupMaha.endTime).toISOString().slice(0, 10)})`);
}

// ── 6. Divisional-chart Lagnas ─────────────────────────────────────
console.log();
console.log('── Divisional chart Lagnas ──────────────────────────────');
eq('Lagna D9 (Navamsha)',  EXPECTED.lagnaD9,  chart.vargas?.d9?.ascendant?.rashiName);
eq('Lagna D10 (Dasamsa)',  EXPECTED.lagnaD10, chart.vargas?.d10?.ascendant?.rashiName);

// ── 7. Mulank ──────────────────────────────────────────────────────
console.log();
console.log('── Numerology ───────────────────────────────────────────');
// Birth day's digit sum reduced to 1-9 (Anka Jyotish, day-only form).
let n = BIRTH.day;
while (n > 9) n = String(n).split('').reduce((s, d) => s + Number(d), 0);
eq('Mulank (day-sum)', EXPECTED.mulank, n);

// ── Summary ────────────────────────────────────────────────────────
console.log();
console.log('─────────────────────────────────────────────────────────');
if (fails === 0) {
  console.log('✅ All Priya reference values match the ephemeris within tolerance.');
  console.log('   The mocks and §12 of the engineering prompt can be locked as TDD gate.');
  process.exit(0);
} else {
  console.log(`❌ ${fails} mismatch(es). Update the mocks and §12 — not the ephemeris.`);
  process.exit(1);
}
