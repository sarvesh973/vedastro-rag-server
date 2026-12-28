// Unit tests for the home-daily engine.
//
// Tests the DETERMINISTIC parts only: tara / moonHouse formulas, rule
// selection, response validation, length limits. The AI path and the
// Firestore cache are covered end-to-end by the endpoint test harness.
//
// Runs with Node's built-in test runner. From repo root:
//   node --test lib/home-daily.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

// Silence the ayanamsa-correction banner in test runs. The real
// correction fires on first require of @prisri/jyotish from the engine;
// we don't need it printed for every "node --test" invocation.
const _origLog = console.log;
console.log = () => {};

const {
  NAKSHATRAS, SIGNS,
  computeTara, moonHouseFromRashi,
  pickRule, validateResponse, fallbackLines,
  LIMITS,
} = require('./home-daily');

console.log = _origLog;

test('tara: Moon in own birth star is 1 (Janma)', () => {
  // birth Rohini = idx 3. now Rohini = idx 3.
  assert.equal(computeTara(3, 3), 1);
});

test('tara: next nakshatra is 2 (Sampat)', () => {
  assert.equal(computeTara(3, 4), 2);
});

test('tara: wraps every 9 nakshatras', () => {
  // 9 forward from Rohini (3) is Magha (9)+3=12 = Hasta. Tara should be 1 again.
  assert.equal(computeTara(3, 12), 1);
});

test('tara: handles backwards wrap across index 0', () => {
  // birth Revati (26), now Ashwini (0) — 1 step forward → Sampat
  assert.equal(computeTara(26, 0), 2);
});

test('moonHouseFromRashi: Moon in own sign → house 1', () => {
  // birth Taurus (1), now Taurus (1).
  assert.equal(moonHouseFromRashi(1, 1), 1);
});

test('moonHouseFromRashi: Moon one sign ahead → house 2', () => {
  assert.equal(moonHouseFromRashi(1, 2), 2);
});

test('moonHouseFromRashi: wraps backwards', () => {
  // birth Pisces (11), now Aries (0) → 1 sign ahead → house 2
  assert.equal(moonHouseFromRashi(11, 0), 2);
});

test('moonHouseFromRashi: 8th house case matters for the rule', () => {
  // birth Taurus (1), now Sagittarius (8) → 7 ahead → house 8
  assert.equal(moonHouseFromRashi(1, 8), 8);
});

test('pickRule: birth_star wins when Moon is in natal nakshatra', () => {
  const r = pickRule({
    birthNakshatra: 'Rohini', moonNakshatraNow: 'Rohini',
    isFullMoonWindow: false, isNewMoonWindow: false,
    moonHouseFromRashi: 4, tara: 1,
  });
  assert.equal(r.name, 'birth_star');
});

test('pickRule: full_moon beats house_8', () => {
  const r = pickRule({
    birthNakshatra: 'Rohini', moonNakshatraNow: 'Anuradha',
    isFullMoonWindow: true, isNewMoonWindow: false,
    moonHouseFromRashi: 8, tara: 4,
  });
  assert.equal(r.name, 'full_moon');
});

test('pickRule: house_8 beats tara classification', () => {
  const r = pickRule({
    birthNakshatra: 'Rohini', moonNakshatraNow: 'Anuradha',
    isFullMoonWindow: false, isNewMoonWindow: false,
    moonHouseFromRashi: 8, tara: 4, // tara 4 is favourable but 8th house wins
  });
  assert.equal(r.name, 'house_8');
});

test('pickRule: favourable tara picks tara_favourable', () => {
  for (const t of [2, 4, 6, 8, 9]) {
    const r = pickRule({
      birthNakshatra: 'Rohini', moonNakshatraNow: 'Anuradha',
      isFullMoonWindow: false, isNewMoonWindow: false,
      moonHouseFromRashi: 3, tara: t,
    });
    assert.equal(r.name, 'tara_favourable', `tara=${t}`);
  }
});

test('pickRule: challenging tara picks tara_challenging', () => {
  for (const t of [1, 3, 5, 7]) {
    const r = pickRule({
      birthNakshatra: 'Rohini', moonNakshatraNow: 'Mrigashira',
      isFullMoonWindow: false, isNewMoonWindow: false,
      moonHouseFromRashi: 3, tara: t,
    });
    assert.equal(r.name, 'tara_challenging', `tara=${t}`);
  }
});

test('pickRule: generic when birth data missing', () => {
  const r = pickRule({
    birthNakshatra: null, moonNakshatraNow: 'Anuradha',
    isFullMoonWindow: false, isNewMoonWindow: false,
    moonHouseFromRashi: null, tara: null,
  });
  assert.equal(r.name, 'generic');
});

test('validateResponse: English headline too long rejected', () => {
  const r = validateResponse({
    headline: 'A'.repeat(LIMITS.english.headline + 1),
    lines: ['a', 'b', 'c'],
    checkableLine: 0,
    mulankToday: 'ok',
    factsUsed: ['x'],
  }, 'english');
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => e.includes('headline too long')));
});

test('validateResponse: Hindi uses tighter headline limit', () => {
  // String long enough in characters that English would accept but Hindi
  // (45-char limit) rejects.
  const text = 'A'.repeat(50);
  const en = validateResponse({
    headline: text, lines: ['a', 'b', 'c'], checkableLine: 0, mulankToday: 'ok', factsUsed: [],
  }, 'english');
  const hi = validateResponse({
    headline: text, lines: ['a', 'b', 'c'], checkableLine: 0, mulankToday: 'ok', factsUsed: [],
  }, 'hindi');
  assert.equal(en.ok, true);
  assert.equal(hi.ok, false);
});

test('validateResponse: must be exactly 3 lines', () => {
  const r = validateResponse({
    headline: 'ok', lines: ['a', 'b'], checkableLine: 0, mulankToday: 'ok', factsUsed: [],
  }, 'english');
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => e.includes('lines must be exactly 3')));
});

test('validateResponse: checkableLine must be 0, 1, or 2', () => {
  const r = validateResponse({
    headline: 'ok', lines: ['a', 'b', 'c'], checkableLine: 3, mulankToday: 'ok', factsUsed: [],
  }, 'english');
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => e.includes('checkableLine')));
});

test('validateResponse: grapheme-count doesn\'t double-count surrogates', () => {
  // A 60-char headline made of emoji would fail if we used length (UTF-16
  // code units) because each emoji is 2 code units. Array.from counts
  // code points — so 60 emojis = 60 characters.
  const headline = '🙏'.repeat(60);
  const r = validateResponse({
    headline, lines: ['a', 'b', 'c'], checkableLine: 0, mulankToday: 'ok', factsUsed: [],
  }, 'english');
  assert.equal(r.ok, true);
});

test('fallbackLines: every rule has English copy', () => {
  for (const rule of ['birth_star', 'full_moon', 'new_moon', 'house_8', 'tara_favourable', 'tara_challenging', 'generic']) {
    const f = fallbackLines({ name: rule }, 'english');
    assert.ok(f.headline, `${rule}: headline`);
    assert.equal(f.lines.length, 3, `${rule}: 3 lines`);
    assert.ok(f._fallback, `${rule}: flagged fallback`);
  }
});

test('fallbackLines: every rule has Hindi and Hinglish copy', () => {
  for (const lang of ['hindi', 'hinglish']) {
    for (const rule of ['birth_star', 'full_moon', 'new_moon', 'house_8', 'tara_favourable', 'tara_challenging', 'generic']) {
      const f = fallbackLines({ name: rule }, lang);
      assert.ok(f.headline, `${lang} ${rule}: headline`);
      assert.equal(f.lines.length, 3, `${lang} ${rule}: 3 lines`);
    }
  }
});

test('fallbackLines: fits the language\'s own limits', () => {
  for (const lang of ['english', 'hindi', 'hinglish']) {
    const limits = LIMITS[lang];
    for (const rule of ['birth_star', 'full_moon', 'new_moon', 'house_8', 'tara_favourable', 'tara_challenging', 'generic']) {
      const f = fallbackLines({ name: rule }, lang);
      assert.ok(Array.from(f.headline).length <= limits.headline, `${lang}/${rule} headline fits`);
      f.lines.forEach((l, i) => {
        assert.ok(Array.from(l).length <= limits.line, `${lang}/${rule} line ${i} fits`);
      });
      assert.ok(Array.from(f.mulankToday).length <= limits.mulank, `${lang}/${rule} mulank fits`);
    }
  }
});

test('NAKSHATRAS has 27 entries', () => {
  assert.equal(NAKSHATRAS.length, 27);
});

test('SIGNS has 12 entries', () => {
  assert.equal(SIGNS.length, 12);
});
