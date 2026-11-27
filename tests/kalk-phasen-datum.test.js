// 27.11.2026 (Henry/Laurin, Meckesheim 8 + 12): Backend-Subventionsphasen sind die Wahrheit für den
// Zeitpunkt der 1. Mieterhöhung im Kunden-Kalkulator — auch wenn ein (altes) Mietsteigerungs-Datum
// gepflegt ist. Vorher sprang die Mieter-Miete bei WE 8 (Datum 11/2022) und WE 12 (Datum 07/1996,
// Mietbindung 72 Mo) schon in Monat 1, die Subvention schrumpfte auf 4.657 bzw. 3.715 € statt der
// garantierten 13.195 bzw. 17.338 € — Einfacher Rechner und Kunden-Kalkulator widersprachen sich.
const test = require('node:test');
const assert = require('node:assert');
const { loadKalk } = require('./_loader.js');

const { Kalk } = loadKalk();
const basis = { stellplatzKp: 8000, stellplatzMiete: 40, mietsteigerungsModus: 'sprung', steigerungProz: 0.2, gebaeudeAnteil: 0.85, afaSatz: 0.0278, hausverwaltung: 30, mietverwaltung: 30, marktwertProQm: 3200 };
const km = (r, jahr) => Math.round(r.cf[jahr - 1].kaltmieteMo * 100) / 100;

test('WE 8 Meckesheim: Datum 11/2022 (überfällig) + Backend-Phasen 36/36 → Erhöhung erst in Monat 37, Subvention voll', () => {
  const inp = Object.assign(Kalk.getDefaults(), basis, {
    kaufpreis: 175500, qm: 70.99, kaltmiete: 539, hausgeld: 35.5, marktmieteEurQm: 11.5,
    subventionPhasen: [{ mo: 237.16, monate: 36 }, { mo: 129.36, monate: 36 }], subventionMo: 183.26, subventionMonate: 72,
    letzteMietsteigerung: '2022-11-01', monateSeitMieterhoehung: 49,
  });
  const r = Kalk.recalc(inp);
  assert.strictEqual(km(r, 1), 539); assert.strictEqual(km(r, 2), 539); assert.strictEqual(km(r, 3), 539);
  assert.ok(Math.abs(km(r, 4) - 646.8) < 0.01, 'Jahr 4 = 539 × 1,2 = 646,80, ist ' + km(r, 4));
  assert.ok(Math.abs(r.mietsubventionGesamt - 13195) < 2, 'Subvention gesamt = 237,16×36 + 129,36×36 ≈ 13.195, ist ' + r.mietsubventionGesamt);
});

test('WE 12 Meckesheim: Mietbindung (Phase 1 = 72 Mo) → Mieter-Miete 6 Jahre konstant, dann Sprung', () => {
  const inp = Object.assign(Kalk.getDefaults(), basis, {
    kaufpreis: 158400, qm: 75.23, kaltmiete: 430, hausgeld: 37.62, marktmieteEurQm: 11,
    subventionPhasen: [{ mo: 189.2, monate: 72 }, { mo: 103.2, monate: 36 }], subventionMo: 160.54, subventionMonate: 108,
    letzteMietsteigerung: '1996-07-15', monateSeitMieterhoehung: 364,
  });
  const r = Kalk.recalc(inp);
  for (let j = 1; j <= 6; j++) assert.strictEqual(km(r, j), 430, 'Jahr ' + j + ' muss 430 bleiben');
  assert.strictEqual(km(r, 7), 516);
  assert.ok(Math.abs(r.mietsubventionGesamt - 17338) < 2, 'Subvention gesamt ≈ 17.338, ist ' + r.mietsubventionGesamt);
});

test('Ohne Backend-Phasen bleibt die Datums-Logik unverändert (Regression)', () => {
  const inp = Object.assign(Kalk.getDefaults(), basis, { kaufpreis: 175500, qm: 70.99, kaltmiete: 539, hausgeld: 35.5, marktmieteEurQm: 11.5, subventionPhasen: [], subventionMo: 0, subventionMonate: 0, letzteMietsteigerung: '2022-11-01', monateSeitMieterhoehung: 49 });
  const r = Kalk.recalc(inp);
  assert.ok(km(r, 1) > 539, 'überfällige Erhöhung ohne Subventionsphasen greift wie bisher ab Monat 1, ist ' + km(r, 1));
});
