// GET /api/stammdaten/:weId — kombinierte Stammdaten für eine Wohneinheit:
//   - Wohneinheit (KP, qm, Kaltmiete, Lage)
//   - Verknüpfte Stellplätze (Kaufpreis + Miete aus altem Stellplatz-Feld ODER aus Mietvertrag)
//   - Aktive Kalkulations-Stammdaten-Zeile (Status=Aktiv), falls vorhanden
//
// PUT /api/stammdaten/:weId — Update oder Create der Kalkulations-Stammdaten für diese WE
//   - Body: { status, hausverwaltung, hausgeldRuecklage, mietverwaltungDefault,
//              mietzuschuss, mietzuschussMonate, afaGutachten, wertsteigerung,
//              vermietungsModus, kappungsgrenze, indexmiete, notizen }
//   - Wenn schon ein Aktiv-Datensatz existiert: dieser wird aktualisiert.
//   - Wenn nur Entwurf existiert: dieser wird aktualisiert.
//   - Wenn keiner existiert: neuer wird angelegt mit Quelle = 'App-Edit {Datum}'.
//   - Beim Setzen von status=Aktiv wird ein anderer Aktiv-Datensatz für dieselbe WE auf Archiviert
//     gesetzt (Schutz vor Doppel-Aktiv).
//   - Nur Admins dürfen schreiben.

const { verifySession, requireSafeOrigin, isExtern } = require('../_lib/auth');
const { externPreis, loadProvisionPct, externDarfSehen, externExklusivIds, ladeExternProfil, loadExternKonditionen, externDarfObjekt } = require('../_lib/extern');
const { airtable, listAll } = require('../_lib/airtable');
const { readBody, methodNotAllowed, sendError } = require('../_lib/http');
const { aggregateStellplaetze, linkIds } = require('../_lib/stellplatz');
const { weStellplatzBedarf } = require('../_lib/mappers');
// 07.09.2026 — Varianten (möbliert): ID-Form "<weId>~<stammId>", siehe _lib/we-variante.js
const { parseWeId, loadVariante, applyVariante } = require('../_lib/we-variante');
// 09.10.2026 — Einbauküche im Verkauf (Küchen-KP + Küchenmiete), siehe _lib/kueche.js
const { kuecheEigentum, buildKueche } = require('../_lib/kueche');
const {
  TABLES,
  WE_FIELDS,
  STELLPLATZ_FIELDS,
  MIETVERTRAG_FIELDS,
  KALK_STAMMDATEN_FIELDS,
  KALK_STATUS_AKTIV,
  KALK_STATUS_ENTWURF,
  KALK_STATUS_ARCHIV,
} = require('../_lib/tables');

const { istPartnerEinheit } = require('../_lib/tables'); // 02.11.2026: Mike/Immoheld-Einheiten nirgends zeigen
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = parseFloat(v);
  return isFinite(n) ? n : null;
}

function firstStringFromLink(v) {
  if (!Array.isArray(v) || v.length === 0) return null;
  const x = v[0];
  if (x && typeof x === 'object' && x.id) return x.id;
  if (typeof x === 'string') return x;
  return null;
}

// Liefert das Stellplatz-Datenobjekt für die App (kombiniert).
// Feldlisten der Bulk-Loads — identisch für Einzel-GET und Batch (loadPreloadedTables).
const STPL_LIST_FIELDS = [
  STELLPLATZ_FIELDS.TITEL,
  STELLPLATZ_FIELDS.WE_LINK,
  STELLPLATZ_FIELDS.TYP,
  STELLPLATZ_FIELDS.MIETKOSTEN,
  STELLPLATZ_FIELDS.KAUFPREIS,
];
const MV_LIST_FIELDS = [
  MIETVERTRAG_FIELDS.WE_LINK,
  MIETVERTRAG_FIELDS.STELLPLATZ_LINK,
  MIETVERTRAG_FIELDS.NEU_VERMIETETER_STELLPLATZ,
  MIETVERTRAG_FIELDS.KALTMIETE,
  MIETVERTRAG_FIELDS.STELLPLATZMIETE,
  MIETVERTRAG_FIELDS.STATUS_LOOKUP,
  MIETVERTRAG_FIELDS.VERTRAGSBEGINN,
  MIETVERTRAG_FIELDS.GUELTIG_AB,
  MIETVERTRAG_FIELDS.VERTRAGSART,
  MIETVERTRAG_FIELDS.VERTRAGSENDE,
  MIETVERTRAG_FIELDS.ZUSATZ_MIETE, // 09.10.2026 — Küchenzuschlag des mietbestimmenden Vertrags
];

// 09.09.2026 (Henry): Die drei Tabellen-Scans (Stellplatz, Mietvertrag, Kalk-Stammdaten)
// EINMAL laden — für den Batch-Endpoint /api/stammdaten/liste. Vorher machte die
// WE-Liste ~50 parallele Einzel-GETs, jeder mit drei kompletten Tabellen-Scans →
// Airtable-Rate-Limit (5 req/s) → 429 → Zeilen „Stammdaten nicht ladbar".
async function loadPreloadedTables() {
  const [stplRecs, mvRecs, kalkRecs] = await Promise.all([
    listAll(TABLES.STELLPLATZ, { fields: STPL_LIST_FIELDS }, 2000),
    listAll(TABLES.MIETVERTRAG, { fields: MV_LIST_FIELDS }, 5000),
    listAll(TABLES.KALK_STAMMDATEN, { fields: Object.values(KALK_STAMMDATEN_FIELDS) }, 1000),
  ]);
  return { stplRecs, mvRecs, kalkRecs };
}

// preRecs (optional): vorgeladene Stellplatz-Records (Batch) — spart den Tabellen-Scan.
async function loadStellplaetzeForWE(weId, preRecs) {
  try {
    // Audit-Notiz Iter 49 (19.05.2026): serverseitiger Filter über filterByFormula auf
    // RECORD_ID() des verknüpften WE-Links wäre der saubere Weg — Airtable's
    // filterByFormula referenziert Felder aber über Field-NAMEN, nicht Field-IDs.
    // Die Field-Namen werden im Code nicht geführt (würden Drift verursachen wenn umbenannt).
    // Bis ein Mapping (oder ein Reverse-Lookup auf der WE-Tabelle) ergänzt ist, bleibt der
    // clientseitige Filter. Skalierungsrisiko vermerkt im Backlog (§7/§8 QA-Report).
    const recs = Array.isArray(preRecs) ? preRecs : await listAll(TABLES.STELLPLATZ, {
      fields: STPL_LIST_FIELDS,
    }, 2000);

    const matched = recs.filter(r => {
      const link = (r.fields && r.fields[STELLPLATZ_FIELDS.WE_LINK]) || [];
      if (!Array.isArray(link)) return false;
      return link.some(x => {
        const id = (x && typeof x === 'object' && x.id) ? x.id : x;
        return id === weId;
      });
    });

    // byId = ALLE Stellplatz-Datensätze (Quelle der Wahrheit für KP + Miete — auch solche, die nur
    // über einen Mietvertrag, aber nicht über die WE verknüpft sind). weLinked = nur die WE-verknüpften.
    const byId = {};
    recs.forEach(r => {
      const f = r.fields || {};
      const typObj = f[STELLPLATZ_FIELDS.TYP];
      byId[r.id] = {
        titel: f[STELLPLATZ_FIELDS.TITEL] || '',
        typ: (typObj && typeof typObj === 'object') ? typObj.name : (typObj || ''),
        kaufpreis: num(f[STELLPLATZ_FIELDS.KAUFPREIS]) || 0,
        mieteMo: num(f[STELLPLATZ_FIELDS.MIETKOSTEN]) || 0, // alte Spalte, falls befüllt
      };
    });
    const weLinked = matched.map(r => Object.assign({ id: r.id }, byId[r.id]));
    return { weLinked, byId };
  } catch (e) {
    console.error('loadStellplaetzeForWE failed:', e.message);
    return { weLinked: [], byId: {} };
  }
}

// Liefert alle Mietvertrag-relevanten Infos für eine WE in einem Pass:
//   - Stellplatzmiete-Summe (aggregiert über verknüpfte Mietverträge)
//   - Vermietungs-Status (vermietet=true, wenn mind. 1 Vertrag mit dieser WE existiert,
//     der nicht offensichtlich archiviert ist)
//   - Letzte Mietsteigerung (Datum) — nimmt das jüngste VERTRAGSBEGINN-Datum,
//     fallback auf das jüngste GUELTIG_AB-Datum (Iter 41.13).
//     Begründung: Stichprobe 18.05.2026 — Vertragsbeginn zu 97,9 % gefüllt,
//     'Anpassung gültig ab' nur zu 58 %. Bei jeder Erhöhung wird laut SOP-E §3.3
//     ein neuer Vertragsdatensatz mit entsprechendem Vertragsbeginn angelegt.
//
// Iter 44 (19.05.2026): Stellplatzmiete pro-rata zur Stellplatz-Verknüpfung.
// Wenn der zweite Parameter `weStpIds` (Array von Stellplatz-Record-IDs der WE)
// übergeben wird, prüfen wir pro Mietvertrag, wie viele der vertraglich verlinkten
// Stellplätze noch zur WE gehören. Beispiel Wess 5: Vertrag = 100 € für [stp1, stp2],
// WE hat nur noch stp1 → Anteil 1/2, effektive Stellplatzmiete = 50 €.
// preRecs (optional): vorgeladene Mietvertrag-Records (Batch) — spart den Tabellen-Scan.
async function loadMietvertragInfoForWE(weId, weStpIds, preRecs) {
  try {
    const recs = Array.isArray(preRecs) ? preRecs : await listAll(TABLES.MIETVERTRAG, {
      fields: MV_LIST_FIELDS,
    }, 5000);

    let stplMietsummeNominal = 0; // Summe ohne Filter — für Debug/Diff (Backward-Compat)
    let vertraegeMitStellplatz = 0;
    let jungsteMietsteigerung = null; // YYYY-MM-DD — letzte vergangene/aktuelle Erhöhung
    let jungsterVertragsbeginn = null; // YYYY-MM-DD — letzter vergangener Vertragsbeginn
    let aktuelleKaltmiete = null; // €/Mo — aus Vertrag mit jüngstem Datum ≤ heute
    let aktuelleKaltmieteDatum = null; // YYYY-MM-DD — zugehöriges Datum
    let aktuelleVertragsart = null; // Vertragsart des Vertrags mit der aktuellen Kaltmiete (z.B. 'Indexmietvertrag')
    let aktuelleZusatzMiete = 0; // €/Mo — „Miete für zusätzl. Bestandteile" (Küchenzuschlag) desselben Vertrags
    let vertragVorhanden = false;
    let neuStpIds = []; // Stellplatz-IDs aus "NEU: Vermieteter Stellplatz" der NICHT-archivierten Verträge
    let kuendigungZum = null; // frühestes künftiges Vertragsende eines aktiven Vertrags (= Mieter zieht aus, bekannt)
    const zukunftsvertraege = []; // [{ datum, kaltmiete, quelle }] mit Datum > heute
    const useProRata = Array.isArray(weStpIds);
    const heuteISO = new Date().toISOString().slice(0, 10);

    // Iter-4 Fix (Henry-Bug WE4, 21.05.2026): Stellplatzmiete wurde bisher über
    // ALLE aktiven Mietverträge der WE aufaddiert. Bei einer typischen Mieter-
    // Geschichte (Erstvertrag 2018 → Erhöhungsvertrag 2024) lagen damit zwei
    // Stellplatzmieten zur selben Garage im Aggregat → Summe doppelt. Henry hat
    // das manuell durch Löschen der alten Stellplatzmiete gefixt; jetzt im Code:
    // pro Stellplatz-Record gewinnt der jüngste Vertrag. Pro-rata-Logik (mehrere
    // Stellplätze im selben Vertrag) bleibt erhalten.
    //
    // Datenstruktur: stpId → { miete: €/Mo, datum: YYYY-MM-DD, vertragId }
    const jungsteStplMieteByPlatz = new Map();

    recs.forEach(r => {
      const f = r.fields || {};
      const weLink = f[MIETVERTRAG_FIELDS.WE_LINK] || [];
      const linked = Array.isArray(weLink) && weLink.some(x => {
        const id = (x && typeof x === 'object' && x.id) ? x.id : x;
        return id === weId;
      });
      if (!linked) return;

      const statusLookup = f[MIETVERTRAG_FIELDS.STATUS_LOOKUP];
      const statusName = Array.isArray(statusLookup)
        ? (statusLookup[0] && typeof statusLookup[0] === 'object' ? statusLookup[0].name : statusLookup[0])
        : (statusLookup && typeof statusLookup === 'object' ? statusLookup.name : statusLookup);
      const istArchiviert = typeof statusName === 'string' && /archiv/i.test(statusName);

      vertragVorhanden = true;
      // NEU 04.06.2026: Stellplätze des aktiven (nicht archivierten) Vertrags sammeln + bekannte Kündigung erfassen.
      if (!istArchiviert) {
        neuStpIds = neuStpIds.concat(linkIds(f[MIETVERTRAG_FIELDS.NEU_VERMIETETER_STELLPLATZ]));
        const vertragsende = f[MIETVERTRAG_FIELDS.VERTRAGSENDE] || null; // YYYY-MM-DD
        if (vertragsende && vertragsende >= heuteISO && (!kuendigungZum || vertragsende < kuendigungZum)) {
          kuendigungZum = vertragsende; // Mieter zieht zu bekanntem künftigen Datum aus -> Neuvermietung steht an
        }
      }
      const stpl = f[MIETVERTRAG_FIELDS.STELLPLATZ_LINK];
      const stplMiete = num(f[MIETVERTRAG_FIELDS.STELLPLATZMIETE]) || 0;
      const gueltigRaw = f[MIETVERTRAG_FIELDS.GUELTIG_AB] || null;
      const beginnRaw  = f[MIETVERTRAG_FIELDS.VERTRAGSBEGINN] || null;
      const datumFuerStpl = gueltigRaw || beginnRaw || '0000-00-00';

      if (stpl && stplMiete > 0 && !istArchiviert) {
        const stplArr = Array.isArray(stpl) ? stpl : [];
        const vertragStpIds = stplArr.map(x => (x && typeof x === 'object' && x.id) ? x.id : x);
        // Bei Pro-rata: nur Stellplätze, die noch zur WE verknüpft sind.
        const relevanteStpIds = useProRata && vertragStpIds.length > 0
          ? vertragStpIds.filter(id => weStpIds.includes(id))
          : vertragStpIds;

        if (relevanteStpIds.length > 0) {
          // Anteilige Miete pro Stellplatz im Vertrag (volle Stellplatzmiete
          // / Anzahl im Vertrag — egal ob noch zur WE oder nicht). So bleibt
          // die Pro-rata-Mathematik konsistent zum alten Verhalten.
          const proStpMiete = stplMiete / vertragStpIds.length;
          relevanteStpIds.forEach(stpId => {
            const cur = jungsteStplMieteByPlatz.get(stpId);
            if (!cur || datumFuerStpl > cur.datum) {
              jungsteStplMieteByPlatz.set(stpId, {
                miete: proStpMiete,
                datum: datumFuerStpl,
                vertragId: r.id,
              });
            }
          });
        }
        stplMietsummeNominal += stplMiete;
        vertraegeMitStellplatz += 1;
      }
      const gueltig = f[MIETVERTRAG_FIELDS.GUELTIG_AB] || null;
      const beginn = f[MIETVERTRAG_FIELDS.VERTRAGSBEGINN] || null;
      const kaltmiete = num(f[MIETVERTRAG_FIELDS.KALTMIETE]);
      // Iter 76 (21.05.2026): Schenki legt bei einer einvernehmlich vereinbarten
      // Mieterhöhung einen neuen Mietvertrag-Datensatz mit GUELTIG_AB (oder
      // VERTRAGSBEGINN) in der Zukunft an. Wir trennen daher zwischen
      //  - vergangenen/aktuellen Verträgen → tragen zu jungsteMietsteigerung +
      //    aktuelleKaltmiete bei
      //  - zukünftigen Verträgen → werden als geplante Erhöhung gesammelt.
      const datumPrimary = gueltig || beginn; // GUELTIG_AB hat Vorrang
      if (istArchiviert) {
        return; // archivierte Verträge nicht für Datums-/Kaltmiete-Erkennung
      }
      if (datumPrimary && datumPrimary > heuteISO) {
        // Zukünftiger Vertrag → potenziell geplante Erhöhung
        if (kaltmiete && kaltmiete > 0) {
          zukunftsvertraege.push({
            datum: datumPrimary,
            kaltmiete,
            quelle: gueltig ? 'gueltig-ab' : 'vertragsbeginn',
          });
        }
      } else {
        // Vergangener/aktueller Vertrag
        if (gueltig && gueltig <= heuteISO && (!jungsteMietsteigerung || gueltig > jungsteMietsteigerung)) {
          jungsteMietsteigerung = gueltig;
        }
        if (beginn && beginn <= heuteISO && (!jungsterVertragsbeginn || beginn > jungsterVertragsbeginn)) {
          jungsterVertragsbeginn = beginn;
        }
        // Aktuelle Kaltmiete = die mit dem jüngsten Datum ≤ heute
        if (datumPrimary && kaltmiete && kaltmiete > 0
            && (!aktuelleKaltmieteDatum || datumPrimary > aktuelleKaltmieteDatum)) {
          aktuelleKaltmiete = kaltmiete;
          aktuelleKaltmieteDatum = datumPrimary;
          aktuelleVertragsart = f[MIETVERTRAG_FIELDS.VERTRAGSART] || null;
          aktuelleZusatzMiete = num(f[MIETVERTRAG_FIELDS.ZUSATZ_MIETE]) || 0;
        }
      }
    });

    // Iter 76: Geplante Erhöhung = frühestes zukünftiges Datum (wenn mehrere
    // gepflegt, ist das die nächste, die greift). Kaltmiete muss > aktuelle
    // Kaltmiete sein, sonst Pflegelücke / Tippfehler.
    zukunftsvertraege.sort((a, b) => a.datum.localeCompare(b.datum));
    let geplanteErhoehung = null;
    if (zukunftsvertraege.length > 0) {
      const naechste = zukunftsvertraege[0];
      const referenzMiete = aktuelleKaltmiete || 0;
      if (naechste.kaltmiete > referenzMiete + 0.01) {
        geplanteErhoehung = {
          datum: naechste.datum,
          kaltmiete: naechste.kaltmiete,
          quelle: 'mietvertrag-' + naechste.quelle,
        };
      }
    }

    // Iter-4 Fix (WE4-Bug): Stellplatzmiete-Summe nur aus dem jeweils JÜNGSTEN
    // Mietvertrag pro Stellplatz. Bei einer typischen WE mit nur einem aktiven
    // Vertrag identisch zum alten Verhalten. Bei zwei Verträgen (alt + neu) auf
    // denselben Stellplatz greift jetzt der jüngere — kein Aufaddieren mehr.
    const stplMietsumme = Array.from(jungsteStplMieteByPlatz.values())
      .reduce((s, x) => s + x.miete, 0);

    // QA-Fix 2026-05-23 (Edgar-Doc Bug 6+7+8): Vorher hatte jungsterVertragsbeginn
    // Vorrang vor jungsteMietsteigerung. ROOT-CAUSE: Bei einem Bestandsmieter
    // mit Vertragsbeginn 2025 und KEINER dokumentierten Erhöhung wurde
    // letzteMietsteigerung = 2025 → monateSeit = 0 → Chart zeigt nächste
    // Erhöhung erst in 3 Jahren. Edgar's Beobachtung „in vielen Fällen
    // bei Bruchsal".
    // Jetzt: echte Anpassung (jungsteMietsteigerung) hat ABSOLUTEN Vorrang.
    // Vertragsbeginn ist NUR Vermutung wenn er > 3 Jahre zurückliegt — dann
    // ist es plausibel dass „letzte Erhöhung war damals". Bei neuerem Vertrag
    // ohne dokumentierte Anpassung: letzteMietsteigerung = null → Frontend
    // setzt monateSeit = 36 (sofort Sprung möglich) statt 0.
    const heute = new Date();
    const drei = new Date(heute.getFullYear() - 3, heute.getMonth(), heute.getDate()).toISOString().slice(0, 10);
    const beginnPlausibel = jungsterVertragsbeginn && jungsterVertragsbeginn < drei;
    const letzteEchte = jungsteMietsteigerung || (beginnPlausibel ? jungsterVertragsbeginn : null);
    return {
      stellplatzMietsumme: stplMietsumme,
      neuStellplatzIds: neuStpIds,
      kuendigungBekannt: !!kuendigungZum,
      kuendigungZum,
      stellplatzMietsummeNominal: stplMietsummeNominal,
      stellplatzMieteProRata: useProRata && stplMietsummeNominal !== stplMietsumme,
      stellplatzMieteJuengsterCount: jungsteStplMieteByPlatz.size,
      vertraegeMitStellplatz,
      vertragVorhanden,
      letzteMietsteigerung: letzteEchte,
      letzteMietsteigerungIstAnpassung: !!jungsteMietsteigerung,
      letzteMietsteigerungIstVertragsbeginn: !jungsteMietsteigerung && beginnPlausibel,
      jungsterVertragsbeginn,
      jungsteMietsteigerung,
      aktuelleKaltmiete,
      aktuelleKaltmieteDatum,
      // Indexmietvertrag-Erkennung (Henry 14.08.2026): Vertragsart des aktuell
      // mietbestimmenden Vertrags — steuert in computeAutoSubvention den Index-Pfad.
      // Robust gegen beide Select-Formate (REST liefert String, andere Pfade {name}).
      aktuelleVertragsart,
      aktuelleZusatzMiete,
      istIndexvertrag: /index/i.test(String((aktuelleVertragsart && aktuelleVertragsart.name) || aktuelleVertragsart || '')),
      geplanteErhoehung,
      zukunftsvertraegeCount: zukunftsvertraege.length,
    };
  } catch (e) {
    console.error('loadMietvertragInfoForWE failed:', e.message);
    return {
      stellplatzMietsumme: 0,
      neuStellplatzIds: [],
      kuendigungBekannt: false,
      kuendigungZum: null,
      stellplatzMietsummeNominal: 0,
      stellplatzMieteProRata: false,
      vertraegeMitStellplatz: 0,
      vertragVorhanden: false,
      letzteMietsteigerung: null,
      jungsterVertragsbeginn: null,
      aktuelleKaltmiete: null,
      aktuelleKaltmieteDatum: null,
      aktuelleZusatzMiete: 0,
      geplanteErhoehung: null,
      zukunftsvertraegeCount: 0,
    };
  }
}

// Findet die Kalkulations-Stammdaten-Zeile für eine WE.
// Priorität: erst aktiv, dann entwurf, dann keinen.
// preRecs (optional): vorgeladene Kalk-Stammdaten-Records (Batch) — spart den Tabellen-Scan.
async function loadKalkStammdatenForWE(weId, preRecs) {
  try {
    const recs = Array.isArray(preRecs) ? preRecs : await listAll(TABLES.KALK_STAMMDATEN, {
      fields: Object.values(KALK_STAMMDATEN_FIELDS),
    }, 1000);

    const matched = recs.filter(r => {
      const link = (r.fields && r.fields[KALK_STAMMDATEN_FIELDS.WOHNEINHEIT]) || [];
      if (!Array.isArray(link)) return false;
      return link.some(x => {
        const id = (x && typeof x === 'object' && x.id) ? x.id : x;
        return id === weId;
      });
    });

    if (matched.length === 0) return null;

    // Priorisierung: erst Aktiv, dann Entwurf, dann Archiviert.
    const byStatus = { Aktiv: [], Entwurf: [], Archiviert: [] };
    matched.forEach(r => {
      const s = r.fields && r.fields[KALK_STAMMDATEN_FIELDS.STATUS];
      const name = s && typeof s === 'object' ? s.name : s || '';
      if (byStatus[name]) byStatus[name].push(r);
    });
    const pick = byStatus.Aktiv[0] || byStatus.Entwurf[0] || byStatus.Archiviert[0];
    return pick;
  } catch (e) {
    console.error('loadKalkStammdatenForWE failed:', e.message);
    // FS-3A (Edgar 26.05.2026): Schema-Drift (422 Field-missing) NICHT silent
    // schlucken — sonst sieht der Vertriebler nur „Keine Stammdaten gepflegt"
    // statt der eigentlichen Ursache. Heute Vormittag (HG_INFLATION) +
    // 18:51 (Vereinbarte-Erhöhung) waren genau dieser Fall.
    // Andere Fehler (Netzwerk, Auth) bleiben silent → Frontend zeigt
    // „kein Stammdatensatz".
    if (e && e.message && /Could not find a field with name or ID/i.test(e.message)) {
      throw e;
    }
    return null;
  }
}

function kalkStammRecordToApi(rec) {
  if (!rec) return null;
  const f = rec.fields || {};
  const statusObj = f[KALK_STAMMDATEN_FIELDS.STATUS];
  const status = statusObj && typeof statusObj === 'object' ? statusObj.name : statusObj || null;
  const vermObj = f[KALK_STAMMDATEN_FIELDS.VERMIETUNGS_MODUS];
  const vermietungsModus = vermObj && typeof vermObj === 'object' ? vermObj.name : vermObj || null;
  const kappObj = f[KALK_STAMMDATEN_FIELDS.KAPPUNGSGRENZE];
  const kappungsgrenze = kappObj && typeof kappObj === 'object' ? kappObj.name : kappObj || null;
  // 19.07.2026 (Henry): Zustand read-only für den Extern-Rechner (Musterberechnung-Zeile)
  const zustObj = f[KALK_STAMMDATEN_FIELDS.ZUSTAND];
  const zustand = zustObj && typeof zustObj === 'object' ? zustObj.name : zustObj || null;
  return {
    id: rec.id,
    status,
    zustand,
    bezeichnung:           f[KALK_STAMMDATEN_FIELDS.BEZEICHNUNG] || null,
    hausverwaltung:        num(f[KALK_STAMMDATEN_FIELDS.HAUSVERWALTUNG]),
    hausgeldRuecklage:     num(f[KALK_STAMMDATEN_FIELDS.HAUSGELD_RUECKLAGE]),
    mietverwaltungDefault: num(f[KALK_STAMMDATEN_FIELDS.MIETVERWALTUNG_DEF]),
    mietzuschuss:          num(f[KALK_STAMMDATEN_FIELDS.MIETZUSCHUSS]),
    mietzuschussMonate:    num(f[KALK_STAMMDATEN_FIELDS.MIETZUSCHUSS_MONATE]),
    // 2026-06-28: Schalter „9 Jahre subventionieren" für Sonderfälle (Marktheidenfeld).
    langeSubvention:       !!f[KALK_STAMMDATEN_FIELDS.LANGE_SUBVENTION],
    // 2026-08-16 (Henry/Spechtweg): Laufzeit-Deckel für die Auto-Subvention in Monaten.
    subvMaxMonate:         num(f[KALK_STAMMDATEN_FIELDS.SUBV_MAX_MONATE]),
    // 27.11.2026 (Henry/Meckesheim WE 12): Mietbindung — 1. Erhöhung erst nach N Monaten.
    mietbindungMonate:     num(f[KALK_STAMMDATEN_FIELDS.MIETBINDUNG_MONATE]),
    // 2026-08-16 (Henry/Spechtweg): Prognose Indexanpassung p.a. (leer = 2,0 %).
    indexPrognosePa:       num(f[KALK_STAMMDATEN_FIELDS.INDEX_PROGNOSE_PCT]),
    // 06.07.2026 (Henry) — WE für externe Vertriebler freigegeben (Opt-in).
    externFreigabe:        !!f[KALK_STAMMDATEN_FIELDS.EXTERN_FREIGABE],
    // 23.10.2026 (Henry/Kitzingen) — nur externer Vertrieb / Rechner-Hinweise (read-only Input-Felder).
    nurExtern:             !!f[KALK_STAMMDATEN_FIELDS.NUR_EXTERN],
    mietverwaltungHinweis: (f[KALK_STAMMDATEN_FIELDS.MIETVERWALTUNG_HINWEIS] || '').toString().trim() || null,
    afaWorstCasePct:       num(f[KALK_STAMMDATEN_FIELDS.AFA_WORST_CASE_PCT]),
    // 24.10.2026 (Henry/Sparkasse Freiburg) — Links für den Rechner + AfA-Freitext (read-only Input-Felder).
    linkDatenraumExtern:          (f[KALK_STAMMDATEN_FIELDS.LINK_DATENRAUM_EXTERN] || '').toString().trim() || null,
    linkWohnungsunterlagenExtern: (f[KALK_STAMMDATEN_FIELDS.LINK_WOHNUNGSUNTERLAGEN_EXTERN] || '').toString().trim() || null,
    afaHinweis:                   (f[KALK_STAMMDATEN_FIELDS.AFA_HINWEIS] || '').toString().trim() || null,
    // 04.10.2026 (Henry) — Exklusiv-Kontingent: Vertriebler-IDs, die die Einheit als
    // einzige Externe sehen (leer = alle Externen). Für Extern-Sessions wird die Liste in
    // buildWeDetail durch das Flag externExklusivFuerMich ersetzt (keine fremden IDs).
    externExklusiv:        externExklusivIds(f),
    // 04.10.2026 (Henry) — Einheiten-Abschlag für Externe (leer = Standard 2 %); verlässt den
    // Server für Extern-Sessions nicht (sonst wäre der interne Preis rückrechenbar).
    externAbschlag:        num(f[KALK_STAMMDATEN_FIELDS.EXTERN_ABSCHLAG]),
    // 08.07.2026 (Henry) — WG-/Rendite-Objekt. Steuert die WG-Ansicht + Kaufpreis-Anker
    // (siehe computeMarktpreisGemittelt: bei wgKonzept fällt der Vergleichsmarktpreis raus).
    wgKonzept:             !!f[KALK_STAMMDATEN_FIELDS.WG_KONZEPT],
    afaGutachten:          num(f[KALK_STAMMDATEN_FIELDS.AFA_GUTACHTEN]),
    wertsteigerung:        num(f[KALK_STAMMDATEN_FIELDS.WERTSTEIGERUNG]),
    vermietungsModus,
    kappungsgrenze,
    indexmiete:            num(f[KALK_STAMMDATEN_FIELDS.INDEXMIETE]),
    letzteMietsteigerung:  f[KALK_STAMMDATEN_FIELDS.LETZTE_MIETSTEIGERUNG] || null,
    grEst:                 num(f[KALK_STAMMDATEN_FIELDS.GRESt]),
    gebaeudeAnteil:        num(f[KALK_STAMMDATEN_FIELDS.GEBAEUDE_ANTEIL]),
    // QA-Fix 2026-05-24 (Edgar): Hausgeld-Inflation komplett deaktiviert.
    // Backend liefert immer 0 — Airtable-Feld bleibt physisch, wird aber
    // nicht mehr ausgewertet.
    hgInflation:           0,
    notizen:               f[KALK_STAMMDATEN_FIELDS.NOTIZEN] || '',
    quelle:                f[KALK_STAMMDATEN_FIELDS.QUELLE] || '',
    // Iter 41.9 — Henry-Feedback 17.05.2026:
    mieteBeiVerkauf:       num(f[KALK_STAMMDATEN_FIELDS.MIETE_BEI_VERKAUF]),
    // 28.06.2026 (Edgar) — angenommene Stellplatzmiete bei Verkauf (Pendant zu MBV).
    stellplatzMieteBeiVerkauf: num(f[KALK_STAMMDATEN_FIELDS.STELLPLATZ_MIETE_BEI_VERKAUF]),
    // 09.10.2026 (Henry/Spechtweg) — Einbauküche im Verkauf (separat im KV) + Küchenmiete-Override
    kuecheKp:              num(f[KALK_STAMMDATEN_FIELDS.KUECHE_KP]),
    kuecheMieteBeiVerkauf: num(f[KALK_STAMMDATEN_FIELDS.KUECHE_MIETE_BEI_VERKAUF]),
    marktpreisImmoscout:   num(f[KALK_STAMMDATEN_FIELDS.MARKTPREIS_IS]),
    marktpreisHomeday:     num(f[KALK_STAMMDATEN_FIELDS.MARKTPREIS_HD]),
    marktmiete:            num(f[KALK_STAMMDATEN_FIELDS.MARKTMIETE]),
    // Iter 41.17 — Lookup „Miet-status (ist)" aus WE. Roher Wert wird in
    // resolveVermietungsstatus() normalisiert.
    weVermietungsstatusRaw: f[KALK_STAMMDATEN_FIELDS.WE_VERMIETUNGSSTATUS] || null,
    // geplanteErhoehungDatum/Kaltmiete entfernt (Edgar 26.05.2026): die zwei
    // Stammdaten-Override-Felder wurden physisch in Airtable gelöscht. Default-
    // Pfad läuft jetzt ausschließlich über die Mietvertrag-Tabelle
    // (vermietung.geplanteErhoehung) — siehe computeAutoSubvention.
    // Iter-4 (21.05.2026) — vom Backend zurückgeschriebene Auto-Subv (Vergleichswerte
    // für Idempotenz-Check beim Write-back).
    autoSubvMo:    num(f[KALK_STAMMDATEN_FIELDS.AUTO_SUBV_MO]),
    autoSubvTotal: num(f[KALK_STAMMDATEN_FIELDS.AUTO_SUBV_TOTAL]),
    // Renovierungsbonus (Carve-out, 2026-06-21): manueller Override € pro WE.
    renovierungsbonusOverride: num(f[KALK_STAMMDATEN_FIELDS.RENOVIERUNGSBONUS]),
  };
}

// Iter-4 (21.05.2026) — Write-back der Auto-Subv-Werte nach Airtable.
//
// Hintergrund: Die Airtable-KP-Vorschlag-Formel kann nur auf gespeicherte Felder
// zugreifen. Bisher kannte sie nur den manuellen `Mietzuschuss` — die per
// computeAutoSubvention() im Backend errechnete Story war für Airtable unsichtbar.
// Henrys Beobachtung: „Alle Einheiten mit Mietsubvention haben nicht gepasst" — weil
// der KP-Vorschlag die Subv-Story nicht eingepreist hat.
//
// Lösung: Nach jeder Subv-Berechnung schreibt das Backend Phase-1-Rate und Total
// in zwei dedizierte Airtable-Felder. Die KP-Vorschlag-Formel kann sie dann nutzen.
//
// Idempotenz: Wir schreiben nur, wenn sich Werte signifikant geändert haben
// (>5 €/Mo bei Mo-Wert ODER >50 € beim Total), um Schreiboperationen bei jedem
// Endpoint-Aufruf zu vermeiden. Fire-and-forget — die Response wartet nicht drauf,
// Fehler werden geloggt aber nicht hochgereicht.
function maybeWriteBackAutoSubv(kalkApi, subv) {
  if (!kalkApi || !kalkApi.id) return; // kein Stammdaten-Record vorhanden
  // Bei "kein-spielraum" / "leer" / "unter-mindestschwelle" → 0 schreiben, wenn nicht schon 0
  const neuMo    = (subv && typeof subv.mo === 'number' && isFinite(subv.mo))           ? Math.round(subv.mo * 100) / 100        : 0;
  const neuTotal = (subv && typeof subv.totalEur === 'number' && isFinite(subv.totalEur)) ? Math.round(subv.totalEur * 100) / 100 : 0;
  const altMo    = kalkApi.autoSubvMo    || 0;
  const altTotal = kalkApi.autoSubvTotal || 0;
  const moDiff    = Math.abs(neuMo - altMo);
  const totalDiff = Math.abs(neuTotal - altTotal);
  // Schwellen: 5 €/Mo bzw. 50 € Total. Wenn beide unter Schwelle → nicht schreiben.
  if (moDiff < 5 && totalDiff < 50) return;
  // Fire-and-forget: kein await, kein throw nach oben.
  airtable('update', TABLES.KALK_STAMMDATEN, {
    recordId: kalkApi.id,
    fields: {
      [KALK_STAMMDATEN_FIELDS.AUTO_SUBV_MO]:    neuMo,
      [KALK_STAMMDATEN_FIELDS.AUTO_SUBV_TOTAL]: neuTotal,
    }
  }).catch(e => {
    console.warn(`[stammdaten] Auto-Subv-Writeback fehlgeschlagen für ${kalkApi.id}: ${e.message}`);
  });
}

// Iter 41.17 (18.05.2026) — Vermietungs-Status aus dem WE-Lookup ableiten.
// Erwartete Werte aus der Wohneinheit-Tabelle: "vermietet" oder "leerstehend"
// (bzw. Varianten wie "leer", "frei"). Lookups kommen aus Airtable typischerweise
// als Array; Single-Selects (auch via Lookup) werden vom airtable-Wrapper bereits
// auf .name reduziert. Wir nehmen den ersten nicht-leeren Eintrag.
// Rückgabe: 'vermietet' | 'leer' | null (wenn Lookup leer/unklar → Fallback).
function resolveVermietungsstatusFromLookup(rawVal) {
  if (rawVal == null) return null;
  let v = rawVal;
  if (Array.isArray(v)) v = v.find(x => x != null && x !== '') || null;
  if (v == null) return null;
  if (typeof v === 'object' && v.name) v = v.name;
  const s = String(v).toLowerCase().trim();
  if (!s) return null;
  if (s.startsWith('vermiet')) return 'vermietet';
  if (s.startsWith('leer') || s.startsWith('frei') || s.includes('leerstehend')) return 'leer';
  return null;
}

// --- Iter 41.10: 2-Phasen-Mietsubvention (Edgar/Henry-Modell 18.05.2026) ---
// --- Iter 62/63 (20.05.2026): Marktmiete-Cap statt P2-Streichung + Tag-1-Erhöhung ---
//
// Logik:
// - Käufer sieht ab Tag 1 die konstante Käufer-Miete = MbV + X über bis zu 6 Jahre.
// - X = Käufer-Aufschlag pro Monat. Ideal: X = MbV × ((1+Kapp)² − 1), gedeckelt durch
//   die Marktmiete (rechtl. Erhöhungslimit) und durch den Subv-Cap (€).
// - Phase 1 läuft (36 − Mo seit letzter Erhöhung) Monate. Subv P1/Mo = X.
//   (Mieter zahlt MbV; B&B legt X drauf, sodass Käufer MbV + X sieht.)
// - Phase 2 läuft 36 Monate, sofern es überhaupt legalen Markt-Spielraum gibt
//   (Marktmiete > MbV). Iter 62: Die alte 10-%-Schwelle, die Phase 2 strich, wenn
//   die Käufer-Miete nach P1 zu nah an Markt war, wurde entfernt. Stattdessen wird
//   die Mieter-Erhöhung in Phase 2 auf min(MbV × (1+Kapp), Marktmiete) gedeckelt
//   und die Subv für Phase 2 entsprechend reduziert. Das hält die Käufer-Miete
//   über die vollen 72 Monate konstant auf MbV + X.
//   (Mieter wird in P2 legal erhöht; Subv P2/Mo = X − (Mieter-Erhöhung).)
// - Cap = max(5.000 €, qm × 150 €/qm). Override per Stammdaten möglich (heute nicht).
// - Wenn (P1-Subv + P2-Subv) > Cap, wird X so reduziert, dass die Summe genau dem
//   Cap entspricht. Käufer-Miete bleibt 6 Jahre konstant, nur niedriger als ideal.
// - Iter 63: Wenn die letzte Mietsteigerung > 36 Monate her ist und keine Erhöhung
//   vor Verkauf gemacht wurde, wird die erste Erhöhung beim Käufer ab Tag 1
//   eingerechnet — d.h. der Mieter zahlt ab Tag 1 schon MbV × (1+Kapp) (durch
//   Marktmiete gedeckelt). Danach laufen die 2 regulären Subv-Zyklen (72 Mo). Der
//   neue Mieter-Tag-1-Wert wird im Output als `kaltmieteAdjustiert` zurückgegeben.
// - Manueller Mietzuschuss in Stammdaten hat Vorrang vor der Auto-Berechnung
//   (wird als einzige Phase ausgewiesen).
// - Vermietungsmodus ≠ 'Bestand' (Neuvermietung, Index, leer) → keine Subvention.
function parseKappPct(kappRaw) {
  if (typeof kappRaw === 'string') {
    const m = kappRaw.match(/(\d+([.,]\d+)?)/);
    if (m) return parseFloat(m[1].replace(',', '.')) / 100;
  }
  if (typeof kappRaw === 'number') {
    return kappRaw > 1 ? kappRaw / 100 : kappRaw;
  }
  return 0;
}

function computeAutoSubvention(kalkApi, vermietung, weQm) {
  const empty = { phasen: [], totalEur: 0, mo: 0, monate: 0, quelle: 'keine', erlaeuterung: '' };

  if (!kalkApi) return Object.assign({}, empty, { quelle: 'keine-stammdaten' });

  // Manueller Mietzuschuss vs. Auto-Berechnung.
  // num() liefert null für leere Felder und 0 für eine explizit eingetragene Null —
  // diese Unterscheidung ist hier entscheidend (Henry, 28.05.2026):
  //   • beide Felder leer        → Auto-Berechnung (unten)
  //   • Höhe ODER Monate = 0      → Subvention bewusst deaktiviert, KEINE Auto-Berechnung
  //   • beide > 0                 → manueller Override
  //   • nur eines gepflegt        → Pflegelücke, klare Warnung, keine Phase, kein Auto
  // QA-Fix 2026-05-23 (Audit-BB-1) bleibt erhalten: keine „0 €/Mo über X Monate"-Story.
  const manMo  = kalkApi.mietzuschuss;
  const manMon = kalkApi.mietzuschussMonate;
  const moSet  = manMo != null;
  const monSet = manMon != null;

  // Explizite 0 in einem der Felder → Subvention bewusst aus. Vorher verhielt sich
  // die 0 wie „leer" und die Auto-Subvention lief trotzdem weiter (Henrys Bug).
  if ((moSet && manMo === 0) || (monSet && manMon === 0)) {
    return Object.assign({}, empty, {
      quelle: 'manuell-deaktiviert',
      erlaeuterung: 'Mietzuschuss in Stammdaten auf 0 gesetzt — keine Subvention (Auto-Berechnung bewusst deaktiviert).'
    });
  }
  // Beide gepflegt (und > 0, da 0 oben abgefangen) → manueller Override → eine Phase.
  if (moSet && monSet) {
    return {
      phasen: [{ mo: manMo, monate: manMon, label: 'Manuell (Override)' }],
      totalEur: Math.round(manMo * manMon),
      mo: manMo, monate: manMon, quelle: 'manuell',
      erlaeuterung: 'Manuell gepflegter Mietzuschuss in Stammdaten hat Vorrang.'
    };
  }
  // Genau eines gepflegt → Pflegelücke. Klare Warnung, keine Phase, KEIN Auto-Fallback.
  if (moSet || monSet) {
    return Object.assign({}, empty, {
      quelle: 'manuell-unvollstaendig',
      erlaeuterung: 'Mietzuschuss in Stammdaten unvollständig — bitte beide Felder pflegen (Höhe + Laufzeit in Monaten), beide leer lassen (Auto-Berechnung) oder 0 eintragen (keine Subvention).'
    });
  }

  // Vermietungsmodus checken
  const modus = (kalkApi.vermietungsModus || '').toLowerCase();
  if (modus !== 'bestand') {
    // Iter 41.16: Quelle-Label klarer differenziert
    let quelleLabel = 'auto-neuvermietung';
    let erlText = 'Keine Mietsubvention bei Neuvermietung — Du übernimmst einen frischen Mietvertrag zur aktuellen Marktmiete.';
    if (modus.includes('leer') || modus.includes('frei')) {
      quelleLabel = 'auto-leerstand';
      erlText = 'Keine Mietsubvention bei Leerstand — wir vermieten die Wohnung für Dich frisch, bevor Du sie übernimmst.';
    } else if (!modus) {
      quelleLabel = 'auto-modus-fehlt';
      erlText = 'Vermietungs-Modus in Stammdaten nicht gepflegt — keine Subvention berechnet.';
    }
    return Object.assign({}, empty, {
      quelle: quelleLabel,
      erlaeuterung: erlText,
    });
  }

  const mbvRaw = kalkApi.mieteBeiVerkauf;
  if (!mbvRaw || mbvRaw <= 0) return Object.assign({}, empty, { quelle: 'auto-mbv-fehlt', erlaeuterung: 'Miete bei Verkauf in Stammdaten fehlt.' });

  const kappPct = parseKappPct(kalkApi.kappungsgrenze);
  if (!kappPct || kappPct <= 0) return Object.assign({}, empty, { quelle: 'auto-kappung-fehlt', erlaeuterung: 'Kappungsgrenze in Stammdaten fehlt.' });

  // Iter 65 (20.05.2026): kalkApi.marktmiete enthält jetzt €/qm, nicht mehr €/Mo
  // absolut. Für die Subv-Berechnung wird der absolute Wert (€/Mo) gebraucht
  // → mit WE.qm multiplizieren.
  const marktmieteEurQm = kalkApi.marktmiete || 0;
  const marktmiete = marktmieteEurQm > 0 && weQm > 0 ? marktmieteEurQm * weQm : 0;

  // Iter-2 Fix (21.05.2026, SK1): Edge-Case „MbV gepflegt, Marktmiete fehlt".
  // Vorher lief der Code mit marktmiete=0 ungekappt durch — xMaxMarkt fiel auf
  // xIdealOhneMarkt zurück, Phase 2 rechnete mit voller MbV×Kapp²-Steigerung und
  // erzeugte eine optimistische Subv-Story, die rechtlich nicht belastbar war.
  // Ab jetzt: Ohne gepflegte Marktmiete keine Subv-Berechnung — Status-Card warnt
  // („Marktmiete pflegen"), und die Phase-2-Story bleibt aus. Der Vertriebler
  // wird nicht mehr ungewollt zu einem Reservierungs-Klick verführt, der auf
  // einer Pflegelücke beruht.
  // 22.09.2026: Indexmietverträge brauchen keine Marktmiete mehr (Ziel = Indexpfad).
  if (marktmiete <= 0 && !(vermietung && vermietung.istIndexvertrag)) {
    return Object.assign({}, empty, {
      quelle: 'auto-marktmiete-fehlt',
      erlaeuterung: 'Marktmiete in Stammdaten fehlt — ohne Marktanker keine seriöse Subventions-Story berechenbar. Bitte Marktmiete (€/qm) pflegen.',
    });
  }

  // Phase-1-Laufzeit aus letzter Mietsteigerung
  const letzte = (vermietung && vermietung.letzteMietsteigerung) || kalkApi.letzteMietsteigerung;
  let monateSeitRaw = null; // null = unbekannt → konservativ 0 Mo verstrichen
  if (letzte) {
    const datum = new Date(letzte);
    const heute = new Date();
    monateSeitRaw = Math.max(0, (heute.getFullYear() - datum.getFullYear()) * 12 + (heute.getMonth() - datum.getMonth()));
  }

  // --- Indexmietverträge (Henry 14.08.2026, Regel geändert 22.09.2026) -----------
  // Bei Indexmietverträgen greift die Kappungs-Stufenlogik nicht — die Miete steigt
  // jährlich mit dem VPI. HENRY-REGEL 22.09.2026: Das Subventionsziel ist NICHT die
  // Marktmiete, sondern die Miete, die der Indexvertrag in 6 Jahren organisch erreicht
  // (MbV × (1 + Prognose)^6) — egal ob das über, unter oder genau auf der Marktmiete
  // liegt. Die Subvention füllt je Vertragsjahr die Lücke zu diesem Ziel und läuft mit
  // der 6. Indexanpassung auf null aus (keine Klippe nach Monat 72). Standard-Prognose
  // 3,0 % p.a. (Feld „Index-Prognose % p.a." überschreibt). Phasen unter 20 €/Mo
  // entfallen (Mini-Subventions-Regel 14.08.2026).
  if (vermietung && vermietung.istIndexvertrag) {
    const INDEX_PROGNOSE_PA = (kalkApi.indexPrognosePa > 0 && kalkApi.indexPrognosePa < 0.15)
      ? kalkApi.indexPrognosePa : 0.03;
    const INDEX_PROGNOSE_STR = (INDEX_PROGNOSE_PA * 100).toFixed(1).replace('.', ',');
    const INDEX_MIN_PHASE_EUR = 20;
    // 2026-08-16 (Henry): Laufzeit-Deckel aus den Stammdaten (z.B. 48 = 4 Jahre).
    // 2026-09-23 (Henry, WE 133): Werte ÜBER 72 verlängern den Zielhorizont — 84 = Ziel nach
    // 7 Jahren (MbV × (1+p)^7) mit 7 Jahresphasen. Werte ≤ 72 bleiben ein reiner Deckel.
    const idxDeckel = kalkApi.subvMaxMonate > 0 ? Math.round(kalkApi.subvMaxMonate) : null;
    const INDEX_ZIEL_JAHRE = idxDeckel && idxDeckel > 72 ? Math.min(10, Math.round(idxDeckel / 12)) : 6;
    const zielMiete = Math.round(mbvRaw * Math.pow(1 + INDEX_PROGNOSE_PA, INDEX_ZIEL_JAHRE) * 100) / 100;
    const zielMieteEurQm = weQm > 0 ? Math.round((zielMiete / weQm) * 100) / 100 : null;
    const gesamtMax = idxDeckel ? Math.min(INDEX_ZIEL_JAHRE * 12, idxDeckel) : 72;
    // Erste Indexanpassung frühestens 12 Monate nach der letzten Anpassung.
    const seit = monateSeitRaw === null ? 0 : Math.min(monateSeitRaw, 11);
    const p1 = Math.max(1, 12 - seit);
    const phasenIdx = [];
    let restMonate = gesamtMax;
    let totalIdx = 0;
    for (let k = 0; k < INDEX_ZIEL_JAHRE && restMonate > 0; k++) {
      const mieteK = mbvRaw * Math.pow(1 + INDEX_PROGNOSE_PA, k);
      const moK = Math.round((zielMiete - mieteK) * 100) / 100;
      if (moK < INDEX_MIN_PHASE_EUR) break;
      const monateK = Math.min(k === 0 ? p1 : 12, restMonate);
      phasenIdx.push({ mo: moK, monate: monateK, label: 'Jahr ' + (k + 1) + ' (Indexmiete, Prognose +' + INDEX_PROGNOSE_STR + ' % p.a.)' });
      totalIdx += moK * monateK;
      restMonate -= monateK;
    }
    if (!phasenIdx.length) {
      return Object.assign({}, empty, {
        quelle: 'auto-index-marktnah',
        erlaeuterung: 'Indexmietvertrag — die Lücke zur in 6 Jahren erreichbaren Indexmiete liegt unter 20 €/Mo; keine Subvention. Die Miete entwickelt sich mit dem Verbraucherpreisindex weiter.',
        marktmieteEurQm,
        marktmieteAbs: Math.round(marktmiete * 100) / 100,
        istIndexvertrag: true,
        indexPrognosePct: INDEX_PROGNOSE_PA * 100,
        zielMiete,
        zielMieteEurQm,
      });
    }
    // €-Cap wie im Standardmodell (Iter-4-Formel); bei Überschreiten werden die
    // hintersten Phasen gekürzt/gestrichen — die frühe Subv-Story bleibt intakt.
    const capIdx = Math.max(5000, (weQm || 0) * 200, mbvRaw * 18);
    let capGreiftIdx = false;
    while (totalIdx > capIdx && phasenIdx.length) {
      capGreiftIdx = true;
      const last = phasenIdx[phasenIdx.length - 1];
      const ueberhang = totalIdx - capIdx;
      const kuerzMonate = Math.ceil(ueberhang / last.mo);
      if (kuerzMonate >= last.monate) { totalIdx -= last.mo * last.monate; phasenIdx.pop(); }
      else { last.monate -= kuerzMonate; totalIdx -= last.mo * kuerzMonate; }
    }
    const gesamtMonateIdx = phasenIdx.reduce((s, p) => s + p.monate, 0);
    return {
      phasen: phasenIdx,
      totalEur: Math.round(totalIdx),
      mo: gesamtMonateIdx > 0 ? Math.round((totalIdx / gesamtMonateIdx) * 100) / 100 : 0,
      monate: gesamtMonateIdx,
      quelle: 'auto-index-prognose',
      erlaeuterung: `Indexmietvertrag: Ziel ist die Miete, die der Vertrag in ${INDEX_ZIEL_JAHRE} Jahren bei +${INDEX_PROGNOSE_STR} % p.a. erreicht (${zielMiete.toLocaleString('de-DE', { minimumFractionDigits: 2 })} €/Mo). Die Subvention füllt je Vertragsjahr die Lücke dorthin auf und sinkt mit jeder Indexanpassung; die Käufer-Einnahme bleibt konstant auf diesem Zielwert und läuft ohne Sprung in die reguläre Indexmiete über.` + (idxDeckel && idxDeckel <= 72 ? ` Subventionslaufzeit auf ${gesamtMax} Monate gedeckelt.` : '') + (capGreiftIdx ? ' €-Cap greift — hintere Phasen gekürzt.' : '') + ' Phasen unter 20 €/Mo entfallen.',
      capEur: capIdx,
      capGreift: capGreiftIdx,
      marktmieteEurQm,
      marktmieteAbs: Math.round(marktmiete * 100) / 100,
      istIndexvertrag: true,
      indexPrognosePct: INDEX_PROGNOSE_PA * 100,
      zielMiete,
      zielMieteEurQm,
      zielJahre: INDEX_ZIEL_JAHRE,
      gesamtMonate: gesamtMonateIdx,
      gesamtJahre: Math.round((gesamtMonateIdx / 12) * 10) / 10,
    };
  }

  // --- Iter 63 (20.05.2026): Tag-1-Erhöhung wenn letzte Mietsteigerung > 36 Monate ---
  // Wenn die letzte Erhöhung mehr als 3 Jahre her ist und vor Verkauf nichts mehr
  // angepasst wurde, hebt B&B die Mieter-Miete schon vor Übergabe auf MbV × (1+Kapp)
  // (durch Marktmiete gedeckelt). Der Mieter zahlt diesen Wert ab Tag 1. Danach läuft
  // der reguläre 2-Phasen-Zyklus (72 Monate) gegen die neue Basis.
  //
  // --- Iter 70 (21.05.2026): Vereinbarte Mieterhöhung hat Vorrang ---
  // Wenn in den Stammdaten eine bereits einvernehmlich mit dem Mieter abgeschlossene
  // Erhöhung gepflegt ist (Felder „Vereinbarte Erhöhung — gültig ab" + „— neue Kaltmiete"),
  // und das Datum max. 12 Monate in der Zukunft oder bis zu 1 Monat in der Vergangenheit
  // liegt, ersetzt diese die rechnerische Iter-63-Annahme. Wir simulieren die Vereinbarung
  // als „ab Tag 1 wirksam" — pragmatische Vereinfachung, weil die Übergabe typischerweise
  // in diesem Zeitfenster stattfindet. Bei Datum > 12 Mo in der Zukunft: nur Notiz, keine
  // rechnerische Wirkung (Verkäufer trägt das Risiko der Lücke).
  let mbv = mbvRaw;
  let monateSeit = monateSeitRaw;
  let tag1Erhoehung = false;
  let tag1Anhebung = 0; // €/Mo, um den die Mieter-Miete vor Verkauf erhöht wird
  let tag1Quelle = null; // 'iter63-annahme' | 'vereinbarung'
  let vereinbarungInfo = null; // { datum, monateBisErhoehung, kaltmiete, anwendbar }

  // (1) Vereinbarung prüfen — Quellen-Priorität:
  //   (a) Stammdaten-Override (Felder „Vereinbarte Erhöhung — gültig ab / neue Kaltmiete"):
  //       Edgar kann manuell überschreiben.
  //   (b) Mietvertrag (Schenki legt bei unterschriebener Erhöhung einen neuen
  //       Mietvertrag mit GUELTIG_AB in der Zukunft an — Default-Workflow).
  //   Wenn (a) gepflegt: schlägt (b).
  // Edgar 26.05.2026: stammdaten-override-Pfad entfernt — die zwei Felder
  // (Vereinbarte Erhöhung — gültig ab / neue Kaltmiete) wurden in Airtable
  // gelöscht. Default-Workflow läuft jetzt ausschließlich über den Mietvertrag.
  let geplDatumRaw = null;
  let geplKaltmiete = null;
  let geplQuelle = null; // 'mietvertrag'
  if (vermietung && vermietung.geplanteErhoehung) {
    geplDatumRaw = vermietung.geplanteErhoehung.datum;
    geplKaltmiete = vermietung.geplanteErhoehung.kaltmiete;
    geplQuelle = 'mietvertrag';
  }

  if (geplDatumRaw && geplKaltmiete && geplKaltmiete > 0) {
    const geplDate = new Date(geplDatumRaw);
    if (!isNaN(geplDate.getTime())) {
      const heute = new Date();
      // Monate bis zur Erhöhung (negativ = Vergangenheit)
      const monateBisErhoehung = (geplDate.getFullYear() - heute.getFullYear()) * 12
        + (geplDate.getMonth() - heute.getMonth());
      // Iter-4 Fix (21.05.2026, WE7-Bug): Bedingung war "geplKaltmiete > mbvRaw + 0.01".
      // Das war zu strikt: Henry pflegt häufig MbV = die geplante Erhöhungsmiete (die,
      // die der Käufer langfristig kriegt). Wenn dann der Mietvertrag mit gleicher
      // Kaltmiete als zukünftige Erhöhung gepflegt ist (z.B. WE7: MbV=740, MV=740 ab
      // 1.8.26), liefen beide Werte exakt parallel — Code sagte „nicht anwendbar" und
      // fiel auf Tag-1-Annahme zurück (Mieter angeblich auf 846 €/Mo) — falsch.
      // Lösung: ≥ statt > (mit Toleranz). Wenn Henrys MbV die geplante Erhöhung ist,
      // ist die Vereinbarung anwendbar — Tag-1-Annahme bleibt aus.
      const anwendbar = monateBisErhoehung >= -1 && monateBisErhoehung <= 12
        && geplKaltmiete >= mbvRaw - 0.01;
      vereinbarungInfo = {
        datum: geplDatumRaw,
        monateBisErhoehung,
        kaltmiete: geplKaltmiete,
        quelle: geplQuelle, // 'stammdaten-override' | 'mietvertrag'
        anwendbar,
      };
      if (anwendbar) {
        tag1Erhoehung = true;
        tag1Anhebung = geplKaltmiete - mbvRaw;
        mbv = geplKaltmiete;
        monateSeit = 0;
        tag1Quelle = 'vereinbarung';
      }
    }
  }

  // (2) Wenn keine Vereinbarung greift und die letzte Erhöhung überfällig ist (> 36 Mo):
  // Henry-Regel 16.08.2026 (ersetzt die Iter-63-Annahme): Es darf nie mehr Subvention
  // eingepreist werden, als mit den regulären Kappungs-Sprüngen (max. 15 % je 3 Jahre)
  // über der HEUTIGEN IST-Miete erreichbar ist. Die frühere Tag-1-Anhebung (Mieter vor
  // Übergabe auf MbV×(1+Kapp), danach voller Zyklus gegen die neue Basis) preiste
  // effektiv einen dritten Sprung ein — abgeschafft. Stattdessen ist die überfällige
  // Erhöhung der ERSTE der regulären Sprünge; Phase 1 läuft volle 36 Monate ab
  // Übergabe gegen die heutige Basis (mbv bleibt mbvRaw).
  let erhoehungUeberfaellig = false;
  if (!tag1Erhoehung && monateSeitRaw !== null && monateSeitRaw > 36) {
    erhoehungUeberfaellig = true;
    monateSeit = 0;
  }

  // --- 2026-06-28 (Henry/Marktheidenfeld): generalisiertes N-Stufen-Subventionsmodell ---
  // Standard: 2 Stufen / max. 72 Mo (6 J) — unverändert. Schalter „Lange Subvention (9 J)"
  // in den Kalk-Stammdaten → 3 Stufen / max. 108 Mo (9 J) + €-Cap 1,5×. Nur für Sonderfälle
  // mit sehr großer Lücke Bestandsmiete→Marktmiete sinnvoll: ohne genug Markt-Spielraum
  // fällt die 3. Phase automatisch weg (kein künstliches Strecken). Bei maxStufen=2 sind
  // alle Zahlen bit-identisch zum alten 2-Phasen-Modell (Backward-Compat verifiziert via Tests).
  const langeSubvention = !!kalkApi.langeSubvention;
  const maxStufen = langeSubvention ? 3 : 2;

  // 27.11.2026 (Henry/Meckesheim WE 12): Mietbindung — die Miete darf N Monate ab heute nicht erhöht
  // werden. Phase 1 dauert dann genau N Monate (Käufer-Einnahme konstant), danach normale 36er-Stufen.
  // Eine Tag-1-Erhöhung oder „überfällig" gibt es in dem Fall nicht.
  const mietbindungMonate = kalkApi.mietbindungMonate > 0 ? Math.round(kalkApi.mietbindungMonate) : 0;
  if (mietbindungMonate > 0) {
    tag1Erhoehung = false; tag1Anhebung = 0; tag1Quelle = null; mbv = mbvRaw;
    erhoehungUeberfaellig = false;
  }

  const p1Monate = mietbindungMonate > 0 ? mietbindungMonate : (monateSeit !== null ? Math.max(0, 36 - monateSeit) : 36);
  // Phase-Laufzeiten: Phase 1 = (36 − Mo seit letzter Erhöhung), Phasen 2..N = 36 Mo.
  const phasenMonate = [p1Monate];
  for (let k = 2; k <= maxStufen; k++) phasenMonate.push(36);

  // 2026-08-16 (Henry): Laufzeit-Deckel aus den Stammdaten — kappt die Phasen
  // kumulativ von hinten (z.B. Deckel 48 bei P1 33 + P2 36 → 33 + 15).
  const subvDeckel = kalkApi.subvMaxMonate > 0 ? Math.round(kalkApi.subvMaxMonate) : null;
  if (subvDeckel) {
    let rest = subvDeckel;
    for (let i = 0; i < phasenMonate.length; i++) {
      const m = Math.min(phasenMonate[i], Math.max(0, rest));
      phasenMonate[i] = m;
      rest -= m;
    }
  }

  // X_ideal = MbV × ((1+Kapp)^maxStufen − 1)   (= maxStufen Erhöhungsstufen Spielraum).
  // Markt-Deckelung: X kann max. (Marktmiete − MbV) sein, sonst rechtl. nicht haltbar.
  const xIdealOhneMarkt = mbv * (Math.pow(1 + kappPct, maxStufen) - 1);
  const xMaxMarkt = marktmiete > 0 ? Math.max(0, marktmiete - mbv) : xIdealOhneMarkt;
  let xFinal = Math.min(xIdealOhneMarkt, xMaxMarkt);

  if (xFinal <= 0) {
    // Iter 70 (21.05.2026): Erläuterung + Audit-Felder differenziert nach Quelle.
    let erl;
    if (tag1Quelle === 'vereinbarung' && vereinbarungInfo) {
      const d = new Date(vereinbarungInfo.datum);
      const datumStr = isNaN(d.getTime()) ? vereinbarungInfo.datum
        : `${('0'+d.getDate()).slice(-2)}.${('0'+(d.getMonth()+1)).slice(-2)}.${d.getFullYear()}`;
      erl = `Mit dem Mieter ist eine Mieterhöhung auf ${Math.round(mbv)} €/Mo ab ${datumStr} vereinbart — danach kein weiterer legaler Spielraum bis zur Marktmiete. Käufer-Miete bleibt durch den Marktmiete-Cap konstant.`;
    } else if (tag1Erhoehung) {
      erl = `Letzte Mietsteigerung war ${monateSeitRaw} Mo her — Mieter wird vor Verkauf auf ${Math.round(mbv)} €/Mo angehoben. Danach kein weiterer legaler Spielraum bis zur Marktmiete.`;
    } else if (vereinbarungInfo && !vereinbarungInfo.anwendbar) {
      const d = new Date(vereinbarungInfo.datum);
      const datumStr = isNaN(d.getTime()) ? vereinbarungInfo.datum
        : `${('0'+d.getDate()).slice(-2)}.${('0'+(d.getMonth()+1)).slice(-2)}.${d.getFullYear()}`;
      erl = `Miete bei Verkauf ≥ Marktmiete — keine legale Erhöhung möglich. Hinweis: Mit dem Mieter ist eine Erhöhung auf ${Math.round(vereinbarungInfo.kaltmiete)} €/Mo ab ${datumStr} (${vereinbarungInfo.monateBisErhoehung} Mo Vorlauf) vereinbart, aber wegen langer Vorlaufzeit nicht in die Kalkulation übernommen.`;
    } else {
      // FS-3y (Edgar 26.05.2026): Erläuterung an FS-3x-Engine-Verhalten angepasst.
      // Vertragsmiete bleibt konstant — Cap holt erst über die Jahre auf, dann
      // sind reguläre Mietsteigerungen möglich.
      erl = 'Miete bei Verkauf liegt über der heutigen Marktmiete — kein B&B-Subv-Aufschlag möglich. Der Mieter zahlt die Vertragsmiete konstant; reguläre Erhöhungen greifen erst, wenn der Marktwert (mit Wertsteigerung) die Vertragsmiete einholt.';
    }
    return Object.assign({}, empty, {
      quelle: tag1Quelle === 'vereinbarung' ? 'auto-vereinbart' : 'auto-kein-spielraum',
      erlaeuterung: erl,
      tag1Erhoehung,
      tag1Anhebung: Math.round(tag1Anhebung * 100) / 100,
      tag1Quelle,
      kaltmieteAdjustiert: tag1Erhoehung ? Math.round(mbv * 100) / 100 : null,
      vereinbarung: vereinbarungInfo,
      // Iter 65: Marktmiete-Felder damit Frontend-Cap konsistent läuft
      marktmieteEurQm,
      marktmieteAbs: Math.round(marktmiete * 100) / 100,
    });
  }

  // Mieter-Mietpfad über die Phasen: Phase 1 = MbV, danach pro Phase eine Kappungs-Stufe
  // ×(1+Kapp), jeweils gedeckelt durch die Marktmiete (rechtliches Limit). `anhebungBeiPhase`
  // liefert die kumulierte Mieter-Anhebung über MbV zu Beginn von Phase k (Phase 1 = 0).
  // B&B-Subvention in Phase k = max(0, xFinal − Anhebung) → Käufer sieht konstant MbV + xFinal.
  // (Bei maxStufen=2 reproduziert das exakt das alte mieterErhoehungP2-Modell.)
  let marktStufeGekappt = false;
  function anhebungBeiPhase(stufeIdx) {
    let miete = mbv;
    for (let s = 1; s <= stufeIdx; s++) {
      const ideal = miete * (1 + kappPct);
      const gedeckelt = marktmiete > 0 ? Math.min(ideal, marktmiete) : ideal;
      if (marktmiete > 0 && gedeckelt < ideal - 0.01) marktStufeGekappt = true;
      miete = gedeckelt;
    }
    return miete - mbv;
  }

  // Aktive Phasen + Total für ein gegebenes xFinal. Eine Phase ist aktiv, wenn Laufzeit > 0
  // UND B&B-Subvention (xFinal − Anhebung) > 0. Anhebung steigt monoton → aktive Phasen sind
  // immer ein Präfix (sobald eine Phase wegfällt, fallen alle späteren weg).
  function phasenFuer(xF) {
    const out = [];
    let total = 0;
    for (let idx = 0; idx < maxStufen; idx++) {
      const monate = phasenMonate[idx];
      const anhebung = anhebungBeiPhase(idx);
      const mo = xF - anhebung;
      if (monate > 0 && mo > 0.01) {
        out.push({ idx, monate, anhebung, mo });
        total += mo * monate;
      } else {
        break;
      }
    }
    return { phasenRoh: out, total };
  }

  let _pf = phasenFuer(xFinal);
  let phasenRoh = _pf.phasenRoh;
  let totalEurRaw = _pf.total;

  // €-Cap auf den echten Subv-Abfluss.
  // Iter-4 (22.05.2026): Standard-Cap = max(5.000, qm×200, MbV×18). qm×200 statt 150,
  // damit grosse WEs (z.B. WE10) ihre volle Subv-Story bekommen; MbV×18 als Obergrenze
  // für WEs mit hoher Miete + kleiner Fläche. Edgar-Bestätigung 22.05.2026.
  // 2026-06-28: Lange Subvention (9 J) → Cap 1,5× (max. 50 % mehr Phasen → bewusst mehr Spend).
  // 27.11.2026: Bei Mietbindung über 36 Monate läuft die Subvention entsprechend länger → Cap wie „lange Subvention".
  const cap = (langeSubvention || mietbindungMonate > 36)
    ? Math.max(7500, (weQm || 0) * 300, mbvRaw * 27)
    : Math.max(5000, (weQm || 0) * 200, mbvRaw * 18);
  let capGreift = false;
  let capDetail = '';

  if (totalEurRaw > cap && cap > 0) {
    capGreift = true;
    // xFinal so kürzen, dass Σ (xFinal − Anhebung_k)×Monate_k = Cap über die aktiven Phasen.
    // → xFinal = (Cap + Σ Anhebung_k×Monate_k) / Σ Monate_k. Nach dem Kürzen kann eine späte
    //   Phase wegfallen (Subv ≤ 0) → neu bestimmen, bis die Phasenzahl stabil ist.
    for (let runde = 0; runde < maxStufen; runde++) {
      const denom = phasenRoh.reduce((s, p) => s + p.monate, 0);
      if (denom <= 0) { xFinal = 0; phasenRoh = []; totalEurRaw = 0; break; }
      const sumAnhebung = phasenRoh.reduce((s, p) => s + p.anhebung * p.monate, 0);
      xFinal = Math.max(0, (cap + sumAnhebung) / denom);
      const next = phasenFuer(xFinal);
      const stabil = next.phasenRoh.length === phasenRoh.length;
      phasenRoh = next.phasenRoh;
      totalEurRaw = next.total;
      if (stabil) break;
    }
    capDetail = `Maximal-Subvention ${Math.round(cap).toLocaleString('de-DE')} € erreicht. Monatlicher Aufschlag auf ${Math.round(xFinal)} €/Mo angepasst.`;
  }

  // marktCapGreift = wahr, sobald die Markt-Deckelung etwas reduziert: entweder den Käufer-
  // Aufschlag X (xFinal < xIdealOhneMarkt) oder eine Mieter-Stufe (in anhebungBeiPhase gesetzt).
  const marktCapGreift = marktmiete > 0 && (xFinal < xIdealOhneMarkt - 0.01 || marktStufeGekappt);

  // Iter-4 (22.05.2026, Henry/Edgar-Vorgabe): Mindestschwelle 1.000 € Total.
  // Subventionen unter 1.000 € werden NICHT als Vermarktungs-Story angezeigt —
  // sie wirken im Verkauf unprofessionell ("4 €/Mo aufgestockt" liest sich
  // schlechter als gar keine Subv-Story). Henrys WE11 mit 156 € Subv-Total
  // war der Auslöser. Tag-1-Anhebung / Vereinbarung bleiben informativ erhalten,
  // aber phasen + totalEur werden 0 zurückgegeben.
  const SUBV_MINDESTSCHWELLE_EUR = 1000;
  if (totalEurRaw < SUBV_MINDESTSCHWELLE_EUR) {
    return Object.assign({}, empty, {
      quelle: 'auto-unter-mindestschwelle',
      erlaeuterung: tag1Erhoehung
        ? `Käufer übernimmt mit ${Math.round(mbv)} €/Mo (Vereinbarung wirksam ab Übergabe). Subv-Story unter 1.000 € Total — kein nennenswerter Vermarktungs-Hebel.`
        : `Miete bei Verkauf liegt nahe an der Marktmiete (${Math.round(marktmiete)} €/Mo) — rechnerische Subv-Story unter 1.000 € Total, nicht ausgewiesen.`,
      tag1Erhoehung,
      tag1Anhebung: Math.round(tag1Anhebung * 100) / 100,
      tag1Quelle,
      kaltmieteAdjustiert: tag1Erhoehung ? Math.round(mbv * 100) / 100 : null,
      vereinbarung: vereinbarungInfo,
      marktmieteEurQm,
      marktmieteAbs: Math.round(marktmiete * 100) / 100,
    });
  }

  // Phasen aus dem generalisierten Builder (1–3 aktive Phasen, je nach Markt-Spielraum + Schalter).
  const PHASE_LABELS = [
    'Phase 1 (bis zur 1. Mieterhöhung)',
    'Phase 2 (nach 1. Mieterhöhung)',
    'Phase 3 (nach 2. Mieterhöhung)',
  ];
  const phasen = phasenRoh.map(p => ({
    mo: Math.round(p.mo * 100) / 100,
    monate: p.monate,
    label: PHASE_LABELS[p.idx] || `Phase ${p.idx + 1}`,
  }));

  // Gesamt-Laufzeit über alle aktiven Phasen — dynamisch (72 Mo bei 2 Stufen, bis 108 bei 3).
  const gesamtMonate = phasen.reduce((s, p) => s + p.monate, 0);
  const gesamtJahre = Math.round(gesamtMonate / 12 * 10) / 10;

  // Erläuterung an Dich (Du-Form, direkt an Endkunde).
  const hinweise = [];
  if (tag1Erhoehung) {
    if (tag1Quelle === 'vereinbarung' && vereinbarungInfo) {
      // Iter 70: Echte Vereinbarung mit dem Mieter — pflegen wird konkret zitiert.
      const datumStr = (() => {
        const d = new Date(vereinbarungInfo.datum);
        if (isNaN(d.getTime())) return vereinbarungInfo.datum;
        return `${d.getDate().toString().padStart(2,'0')}.${(d.getMonth()+1).toString().padStart(2,'0')}.${d.getFullYear()}`;
      })();
      const vorlaufHinweis = vereinbarungInfo.monateBisErhoehung > 1
        ? ` (greift in ${vereinbarungInfo.monateBisErhoehung} Mo — wir rechnen vereinfachend ab Tag 1 mit der neuen Miete)`
        : '';
      hinweise.push(`Mit dem Mieter ist eine Mieterhöhung auf ${Math.round(mbv)} €/Mo ab ${datumStr} vereinbart${vorlaufHinweis}. Danach laufen die regulären Subv-Zyklen über ${gesamtMonate} Monate (${gesamtJahre} Jahre).`);
    } else {
      hinweise.push(`Letzte Mietsteigerung war ${monateSeitRaw} Monate her — wir heben die Miete vor Übergabe um ${Math.round(tag1Anhebung)} €/Mo auf ${Math.round(mbv)} €/Mo an. Danach laufen die regulären Subv-Zyklen über ${gesamtMonate} Monate (${gesamtJahre} Jahre).`);
    }
  } else if (vereinbarungInfo && !vereinbarungInfo.anwendbar) {
    // Iter 70: Vereinbarung gepflegt aber nicht (mehr) anwendbar — als Notiz zeigen.
    const datumStr = (() => {
      const d = new Date(vereinbarungInfo.datum);
      if (isNaN(d.getTime())) return vereinbarungInfo.datum;
      return `${d.getDate().toString().padStart(2,'0')}.${(d.getMonth()+1).toString().padStart(2,'0')}.${d.getFullYear()}`;
    })();
    if (vereinbarungInfo.monateBisErhoehung > 12) {
      hinweise.push(`Hinweis: Mit dem Mieter ist eine Erhöhung auf ${Math.round(vereinbarungInfo.kaltmiete)} €/Mo ab ${datumStr} vereinbart (${vereinbarungInfo.monateBisErhoehung} Mo Vorlauf) — wegen langer Vorlaufzeit nicht in die Kalkulation übernommen.`);
    } else if (vereinbarungInfo.kaltmiete <= mbvRaw + 0.01) {
      hinweise.push(`Hinweis: Die gepflegte „Vereinbarte Erhöhung" (${Math.round(vereinbarungInfo.kaltmiete)} €/Mo) liegt nicht über der aktuellen Miete bei Verkauf — Pflege prüfen.`);
    }
  }
  if (erhoehungUeberfaellig && phasenRoh.length) {
    hinweise.push(`Die letzte Mieterhöhung liegt ${monateSeitRaw} Monate zurück — die erste reguläre 15-%-Erhöhung ist ab Übergabe sofort möglich. Eingepreist werden trotzdem nur die regulären ${maxStufen} Kappungs-Sprünge über der heutigen Miete.`);
  }
  if (subvDeckel && phasen.length) {
    hinweise.push(`Subventionslaufzeit auf ${gesamtMonate} Monate gedeckelt (Stammdaten-Vorgabe).`);
  }
  if (marktCapGreift) {
    // Iter 65 (20.05.2026): Marktmiete jetzt als €/qm gepflegt — für den Hinweis
    //   den umgerechneten €/Mo-Wert zeigen, plus die €/qm-Basis.
    const mmBasis = (marktmieteEurQm > 0 && weQm > 0)
      ? ` (${marktmieteEurQm.toFixed(2).replace('.', ',')} €/qm × ${weQm} qm = ${Math.round(marktmiete)} €/Mo)`
      : ` (${Math.round(marktmiete)} €/Mo)`;
    hinweise.push(`Die rechnerische nächste Mieterhöhung würde die Marktmiete${mmBasis} überschreiten — wir cappen die Mieter-Erhöhung auf Marktmiete-Niveau und halten die Käufer-Miete trotzdem über alle ${gesamtMonate} Monate konstant.`);
  }
  if (phasen.length >= 2) {
    hinweise.push(`Deine Mieteinnahme bleibt ${Math.round(mbv + xFinal)} €/Mo konstant über ${gesamtJahre} Jahre — auch wenn sich die Mietzahlung Deines Mieters durch die gesetzliche Erhöhung anpasst.`);
  } else if (phasen.length === 1) {
    hinweise.push(`Wir stocken Deine Mieteinnahme um ${Math.round(phasen[0].mo)} €/Mo auf, über ${phasen[0].monate} Monate.`);
  }
  if (capDetail) hinweise.unshift(capDetail);
  const erlaeuterung = hinweise.join(' ');

  // Für Backward-Compat: mo + monate als Durchschnitt aus beiden Phasen.
  const totalMo = (phasen.reduce((s, p) => s + p.monate, 0)) || 0;
  const totalEur = Math.round(totalEurRaw);
  const moDurchschnitt = totalMo > 0 ? Math.round(totalEur / totalMo * 100) / 100 : 0;

  // Quelle-Label für Frontend-Anzeige
  let quelleLabel;
  if (capGreift) quelleLabel = 'auto-cap';
  else if (tag1Quelle === 'vereinbarung') quelleLabel = 'auto-vereinbart';
  else if (tag1Erhoehung) quelleLabel = 'auto-tag1-erhoehung';
  else if (marktCapGreift) quelleLabel = 'auto-marktcap-p2';
  else if (phasen.length >= 2) quelleLabel = `auto-${phasen.length}-phasen`;
  else quelleLabel = 'auto-1-phase';

  return {
    phasen,
    totalEur,
    mo: moDurchschnitt,
    monate: totalMo,
    capEur: Math.round(cap),
    capGreift,
    quelle: quelleLabel,
    erlaeuterung,
    // Iter 63: Tag-1-Erhöhung-Output für das Frontend
    tag1Erhoehung,
    tag1Anhebung: Math.round(tag1Anhebung * 100) / 100,
    kaltmieteAdjustiert: tag1Erhoehung ? Math.round(mbv * 100) / 100 : null,
    // Iter 62: Cap-Indikatoren
    marktCapGreift,
    // Iter 65: Marktmiete als €/qm + umgerechnet €/Mo für UI-Anzeige
    marktmieteEurQm,
    marktmieteAbs: Math.round(marktmiete * 100) / 100,
    // Iter 70: Vereinbarte Mieterhöhung (für UI-Hinweis + Audit)
    tag1Quelle, // null | 'vereinbarung' | 'iter63-annahme'
    vereinbarung: vereinbarungInfo,
    // 2026-06-28: 9-Jahre-Schalter + Gesamt-Laufzeit (für UI-Badge + Audit)
    langeSubvention,
    gesamtMonate,
    gesamtJahre,
  };
}

// --- Iter 41.9: Markteinkauf-Hebel aus IS+HD ---
// 06.07.2026 (Henry): statt Schnitt jetzt der HÖHERE der beiden Portal-Werte.
// quelle sagt, welches Portal gewonnen hat — die UI zeigt „(laut ImmoScout)"
// bzw. „(laut Homeday)" hinter dem Marktwert. Bei Gleichstand: ImmoScout.
// (Funktionsname bleibt wegen Export/Callern — Semantik siehe Kommentar.)
function computeMarktpreisGemittelt(kalkApi, kaufpreisProQm) {
  if (!kalkApi) return { wert: 0, quelle: 'keine' };
  // 08.07.2026 (Henry) — WG-Konzept: Der ImmoScout/Homeday-Vergleichsmarktpreis wird für
  // WG-/Rendite-Einheiten bewusst NICHT als Vermögens-Anker verwendet (der Preis liegt
  // über dem qm-Vergleichswert, getragen von der WG-Mietkraft). Wir nehmen ihn hier aus
  // den Daten → marktwertProQm bleibt 0 → kalkulator.js ankert auf den Kaufpreis und
  // markteinkaufVorteil wird 0. Gilt für alle 3 Preis-Endpoint-Konsumenten dieser Funktion.
  if (kalkApi.wgKonzept) return { wert: 0, quelle: 'wg-konzept' };
  const is = kalkApi.marktpreisImmoscout;
  const hd = kalkApi.marktpreisHomeday;
  const hasIs = is != null && is > 0;
  const hasHd = hd != null && hd > 0;
  let out;
  if (hasIs && hasHd) out = (hd > is) ? { wert: hd, quelle: 'homeday' } : { wert: is, quelle: 'immoscout' };
  else if (hasIs) out = { wert: is, quelle: 'immoscout' };
  else if (hasHd) out = { wert: hd, quelle: 'homeday' };
  else return { wert: 0, quelle: 'keine' };
  // 17.08.2026 (Henry) — Verkauf ÜBER Markt: liegt der WE-Kaufpreis/m² über dem besten
  // Portal-Wert, wird der Vergleichsmarktpreis gar nicht ausgewiesen (kein negativer
  // Markteinkauf-Vorteil, kein „Du kaufst über Marktpreis"). Gleiches Muster wie
  // WG-Konzept: wert=0 → Kaufpreis-Anker in kalkulator.js, Rechner-Marktvergleich fällt raus.
  if (kaufpreisProQm > 0 && kaufpreisProQm > out.wert) return { wert: 0, quelle: 'ueber-markt' };
  return out;
}

// 09.09.2026 (Henry): Die komplette GET-Logik (WE + Stellplätze + Mietvertrag + Kalk +
// derived) als Funktion — genutzt vom Einzel-GET und vom Batch-Endpoint
// /api/stammdaten/liste (der lädt die Tabellen einmal und reicht sie als `pre` durch).
//   pre: { weRec?, stplRecs?, mvRecs?, kalkRecs?, provisionPct?, skipWriteBack? }
// Rückgabe: { status, body } — der Handler macht daraus res.status(...).json(...).
async function buildWeDetail({ weId, weIdRaw, variante, session, pre }) {
  const P = pre || {};
  // --- 1) Wohneinheit-Datensatz lesen ---
  const weResp = (P.weRec && P.weRec.fields) ? P.weRec : await airtable('get', TABLES.WOHNEINHEIT, { recordId: weId });
  if (!weResp || !weResp.fields) return { status: 404, body: { error: 'WE nicht gefunden' } };
  // 02.11.2026 (Henry): Partner-Einheiten (Mike/Immoheld) sind in der Backstube nicht verfügbar — für niemanden.
  if (istPartnerEinheit(weResp.fields)) return { status: 404, body: { error: 'Diese Einheit wird über einen Vertriebspartner verkauft und ist in der Backstube nicht verfügbar.' } };
  // Variante: Preis (Basis-KP + Ausstattungspaket), Name und Exposé überlagern die WE-Werte.
  const wf = variante ? applyVariante(weResp.fields, variante.info) : (weResp.fields || {});
  const we = {
    id: weIdRaw,
    weNr:      wf[WE_FIELDS.WE_NR] || '',
    lage:      (Array.isArray(wf[WE_FIELDS.LAGE_BEZ]) ? wf[WE_FIELDS.LAGE_BEZ][0] : wf[WE_FIELDS.LAGE_BEZ]) || '',
    lageText:  (Array.isArray(wf[WE_FIELDS.LAGE_TEXT]) ? wf[WE_FIELDS.LAGE_TEXT][0] : wf[WE_FIELDS.LAGE_TEXT]) || '',
    kp:        num(wf[WE_FIELDS.KAUFPREIS]),
    qm:        num(wf[WE_FIELDS.QM]),
    kaltmiete: num(wf[WE_FIELDS.KALTMIETE]),
    qmPreis:   num(wf[WE_FIELDS.QM_PREIS]),
    // 19.07.2026 (Henry): Exposé-Link für den Extern-Rechner (Iter 51-Feld)
    objektvorstellungLink: wf[WE_FIELDS.OBJEKTVORSTELLUNG] || '',
    // 09.09.2026 (Henry): „Bedarf an Stellplatz" (Ja/Nein/leer → true/false/null) —
    // Hinweis „Mieter wünscht Stellplatz" im Einfachen Rechner + Kalkulator-Kopf.
    stellplatzBedarf: weStellplatzBedarf(wf[WE_FIELDS.STELLPLATZ_BEDARF]),
    // 27.09.2026 (Henry): Zimmeranzahl → Standard-Zins/-Tilgung im Einfachen Rechner.
    zimmer:    num(wf[WE_FIELDS.ZIMMER]),
    // 09.10.2026 (Henry/Spechtweg): Eigentum der Einbauküche (WE-Feld „Küche")
    kuecheEigentum: kuecheEigentum(wf[WE_FIELDS.KUECHE]),
    // 07.09.2026 — Varianten-Karte (möbliert): Aufschlüsselung für Anzeige/Kaufvertrag.
    variante: variante ? {
      label:   variante.info.label,
      basisKp: variante.info.basisKp > 0 ? variante.info.basisKp : num(weResp.fields[WE_FIELDS.KAUFPREIS]),
      paket:   variante.info.paket,
      basisWeId: weId,
    } : null,
  };

  // --- 2) Stellplätze zuerst (für Pro-rata-Mietberechnung), dann Mietvertrag + Kalk parallel ---
  // Iter 44: Stellplatz-IDs werden an loadMietvertragInfoForWE übergeben, damit
  // die Stellplatzmiete proportional zur aktuellen WE-Verknüpfung berechnet wird.
  const stellplaetzeData = await loadStellplaetzeForWE(weId, P.stplRecs);
  const weStpIds = stellplaetzeData.weLinked.map(s => s.id);
  const [vertragInfo, kalkRecStandard] = await Promise.all([
    loadMietvertragInfoForWE(weId, weStpIds, P.mvRecs),
    loadKalkStammdatenForWE(weId, P.kalkRecs),
  ]);
  // Bei einer Variante gilt deren eigener Stammdatensatz (Miete möbliert, Marktmiete,
  // Notizen …) — nicht der Aktiv-Satz der unmöblierten Wohnung.
  const kalkRec = variante ? variante.rec : kalkRecStandard;

  // --- Vermietungs-Status ZUERST (Iter 41.17) — steuert leer=raus für die Stellplätze ---
  // Single Source of Truth: Lookup „Miet-status (ist)" aus WE-Tabelle, gespiegelt in
  // Kalk-Stammdaten. Sonst Heuristik „Vertrag vorhanden" (kaltmiete>0 ist unzuverlässig
  // bei Leerstand — Audit-Fix Iter 49: nur ein echter Mietvertrag gilt als Vermietungs-Beweis).
  const kalkApi = kalkStammRecordToApi(kalkRec);

  // 06.07.2026 (Henry): Externe sehen NUR explizit freigegebene Einheiten —
  // auch per Deep-Link/Direktaufruf nicht mehr.
  // 04.10.2026: inkl. Exklusiv-Kontingent — fremdes Kontingent verhält sich wie „nicht freigegeben".
  if (isExtern(session)) {
    await ladeExternProfil(session); // 28.10.2026: „Nur Exklusiv-Einheiten"
    if (!kalkApi || !externDarfSehen(kalkRec && kalkRec.fields, session) || !externDarfObjekt(weResp.fields, session, weResp.id)) { // 02.11.2026: + „Nur Objekte"; 11.11.2026: + „Nur Einheiten"
      return { status: 404, body: { error: 'Diese Einheit ist für den externen Vertrieb nicht freigegeben.' } };
    }
    kalkApi.externExklusivFuerMich = kalkApi.externExklusiv.length > 0;
    // 29.10.2026 (Henry/Felix Sziedat): eigene Exklusiv-Einheit + Sonderkonditionen → eigener Preisweg
    // (siehe unten externPreis(..., sonder)); das Flag geht als externSonder an die UI.
    kalkApi._sonderKandidat = kalkApi.externExklusiv.includes(session.vertrieblerId);
    delete kalkApi.externExklusiv;
  } else if (session.rolle !== 'Admin') {
    // 27.11.2026 (Henry/Laurin Zimmerer): „Nur Objekte" / „Nur Einheiten" auch für interne Vertriebler,
    // auch per Deep-Link/Direktaufruf.
    await ladeExternProfil(session);
    if (!externDarfObjekt(weResp.fields, session, weResp.id)) {
      return { status: 404, body: { error: 'Diese Einheit ist für Ihren Zugang nicht freigegeben.' } };
    }
  }

  const statusVomLookup = resolveVermietungsstatusFromLookup(kalkApi && kalkApi.weVermietungsstatusRaw);
  let statusFinal, statusQuelle;
  if (statusVomLookup) {
    statusFinal = statusVomLookup;
    statusQuelle = 'we-lookup';
  } else {
    statusFinal = vertragInfo.vertragVorhanden ? 'vermietet' : 'leer';
    statusQuelle = vertragInfo.vertragVorhanden ? 'fallback-mietvertrag' : 'fallback-keine-daten';
  }

  // Stellplatz-Aggregat (NEU 04.06.2026): Verknüpfung primär über den aktiven Mietvertrag
  // (vertragInfo.neuStellplatzIds), Fallback alte WE-Verknüpfung; Werte (Kaufpreis + Miete)
  // aus dem Stellplatz-Datensatz; leer => raus. Gemeinsamer Helfer mit stammdaten/index.js.
  const stpAgg = aggregateStellplaetze({
    vermietet: statusFinal === 'vermietet',
    neuStellplatzIds: vertragInfo.neuStellplatzIds || [],
    altStellplatzIds: weStpIds,
    stpById: stellplaetzeData.byId,
    vertragMieteFallback: vertragInfo.stellplatzMietsumme,
    stellplatzMieteBeiVerkauf: kalkApi ? kalkApi.stellplatzMieteBeiVerkauf : null,
  });
  const stpKaufpreisSumme = stpAgg.kaufpreisSumme;
  const stpMieteEffektiv = stpAgg.mieteMoSumme;

  // Letzte Mietsteigerung — Quelle-Klärung (Edgar-Doc Bug 6+7+8):
  // - status='vermietet' → erst Kalk-Stammdaten (Edgar manuell gepflegt),
  //                        sonst Mietvertrags-Anpassung (jungsteMietsteigerung),
  //                        sonst Vertragsbeginn nur wenn > 3 Jahre alt,
  //                        sonst null (Pflegelücke).
  // - status='leer'      → IMMER null.
  const kalkLetzte = (kalkRec && kalkRec.fields && kalkRec.fields[KALK_STAMMDATEN_FIELDS.LETZTE_MIETSTEIGERUNG]) || null;
  let letzteMietsteigerung, letzteMietsteigerungQuelle;
  if (statusFinal === 'leer') {
    letzteMietsteigerung = null;
    letzteMietsteigerungQuelle = 'leerstand-keine';
  } else if (kalkLetzte) {
    letzteMietsteigerung = kalkLetzte;
    letzteMietsteigerungQuelle = 'kalk-stammdaten';
  } else if (vertragInfo.letzteMietsteigerung) {
    letzteMietsteigerung = vertragInfo.letzteMietsteigerung;
    // jetzt zwischen echter Anpassung und Vertragsbeginn-Fallback unterscheiden
    if (vertragInfo.letzteMietsteigerungIstAnpassung) {
      letzteMietsteigerungQuelle = 'mietvertrag-anpassung';
    } else if (vertragInfo.letzteMietsteigerungIstVertragsbeginn) {
      letzteMietsteigerungQuelle = 'mietvertrag-vertragsbeginn-alt';
    } else {
      letzteMietsteigerungQuelle = 'mietvertrag';
    }
  } else {
    letzteMietsteigerung = null;
    letzteMietsteigerungQuelle = 'unbekannt';
  }

  // Stellplatz-Typ-Aufteilung kommt jetzt aus dem Aggregat-Helfer
  const garageCount  = stpAgg.garageCount;
  const flaecheCount = stpAgg.flaecheCount;

  const vermietungObj = {
    status:                 statusFinal,
    statusQuelle,           // 'we-lookup' | 'fallback-...'
    vertragVorhanden:       vertragInfo.vertragVorhanden,
    letzteMietsteigerung,
    letzteMietsteigerungQuelle,
    // Iter 76 (21.05.2026): Geplante Erhöhung aus Mietvertrag (Schenki pflegt
    // bei einer unterschriebenen Vereinbarung einen neuen Mietvertrag mit
    // zukünftigem GUELTIG_AB an).
    geplanteErhoehung:      vertragInfo.geplanteErhoehung || null,
    aktuelleKaltmiete:      vertragInfo.aktuelleKaltmiete || null,
    // 14.08.2026: Indexmietvertrag-Flag MUSS hier durchgereicht werden — die
    // Engine liest vermietung.istIndexvertrag (Index-Subventionspfad).
    istIndexvertrag:        !!vertragInfo.istIndexvertrag,
    aktuelleVertragsart:    vertragInfo.aktuelleVertragsart || null,
    // Bekannte Kündigung: Mieter zieht zu einem bekannten künftigen Datum aus -> Neuvermietung steht an.
    kuendigungBekannt:      !!vertragInfo.kuendigungBekannt,
    kuendigungZum:          vertragInfo.kuendigungZum || null,
  };

  // Subvention auto direkt vom Backend liefern (Markt-Schnitt weiter unten, NACH dem Extern-Preis)
  const subv = computeAutoSubvention(kalkApi, vermietungObj, we.qm);

  // Iter-4 (21.05.2026): Auto-Subv zurück nach Airtable, damit die
  // KP-Vorschlag-Formel sie einbeziehen kann. Fire-and-forget — die Response
  // wartet nicht. Nur bei signifikanter Änderung (>5 €/Mo oder >50 € Total),
  // siehe maybeWriteBackAutoSubv. Wenn manueller Mietzuschuss gepflegt ist,
  // hat der Vorrang (computeAutoSubvention liefert dann subv.mo = manueller
  // Wert) — wir schreiben dann den manuellen Wert in die Auto-Felder, was
  // ein No-op für die Formel ist (die nutzt entweder/oder, siehe Airtable-
  // Formel-Vorlage in §IT-4 der Doku).
  // Batch (WE-Liste): kein Write-back — 50 Schreibzugriffe auf einmal würden das
  // Rate-Limit reißen; der Cron refresh-all schreibt die Auto-Subv ohnehin 3×/Tag.
  if (!P.skipWriteBack) maybeWriteBackAutoSubv(kalkApi, subv);

  // 06.07.2026 (Henry) — Externer Vertrieb: Kundenpreis statt Abgabepreis.
  // Aufschlag = Satz × (Wohnung + Stellplatz), landet nur auf we.kp; das
  // Stellplatz-Aggregat bleibt unverändert (marktüblich eingepreist). Der
  // extern-Block versorgt die UI (Provisionssatz + Provision in €).
  let externInfo = null;
  if (isExtern(session)) {
    const konditionen = P.konditionen || await loadExternKonditionen(session);
    const prov = (P.provisionPct != null) ? P.provisionPct : konditionen.provisionPct;
    const sonder = (kalkApi && kalkApi._sonderKandidat) ? konditionen.sonder : null;
    const e = externPreis(we.kp, stpKaufpreisSumme, prov, kalkApi && kalkApi.externAbschlag, sonder);
    if (kalkApi) { delete kalkApi.externAbschlag; delete kalkApi._sonderKandidat; kalkApi.externSonder = !!e.sonder; }
    we.kp = e.kp;
    if (we.qm > 0) we.qmPreis = Math.round((e.kp / we.qm) * 100) / 100;
    externInfo = { provisionPct: e.provisionPct, aufschlag: e.aufschlag, sonder: !!e.sonder };
  }

  // 17.08.2026: KP/m² mitgeben — über Markt verkaufte WEs bekommen keinen Vergleichsmarktpreis.
  // 10.11.2026 (Henry/Domi Seitz, Kitzingen A6): Die Prüfung muss mit dem Preis laufen, den der
  // Nutzer tatsächlich sieht. Für Externe ist das der Kundenpreis inkl. Provisionsaufschlag —
  // vorher lief sie mit dem internen Abgabepreis (3.000 €/m² < Homeday 3.100), der Rechner zeigte
  // dem Externen dann „Einkaufspreis 3.210 €/m², Differenz 0 €" statt den Block auszublenden.
  const marktSchnitt = computeMarktpreisGemittelt(kalkApi, we.qm > 0 ? we.kp / we.qm : 0);

  return { status: 200, body: {
    extern: externInfo,
    we,
    stellplaetze: {
      anzahl:        stpAgg.anzahl,
      garageCount,
      flaecheCount,
      kaufpreisSumme: stpKaufpreisSumme,
      mieteMoSumme:   stpMieteEffektiv,
      mieteMoQuelle:  stpAgg.mieteMoQuelle,
      details:        stpAgg.details,
    },
    vermietung: vermietungObj,
    kalkStammdaten: kalkApi,
    // 09.10.2026 (Henry/Spechtweg) — Einbauküche im Verkauf: Küchen-KP (separat im KV,
    // keine GrESt, AfA 10 J) + Küchenmiete (Override oder Zuschlag des aktuellen Vertrags).
    kueche: buildKueche({
      stammFields: kalkRec && kalkRec.fields,
      zusatzMieteMo: vertragInfo.aktuelleZusatzMiete,
      vermietet: statusFinal === 'vermietet',
      eigentum: we.kuecheEigentum,
    }),
    // Abgeleitete Werte:
    derived: {
      // Backward-Compat (Iter 41.9): Aggregat-Werte für alte Pfade
      subventionMo:     subv.mo,
      subventionMonate: subv.monate,
      subventionQuelle: subv.quelle,
      // Iter 41.10: 2-Phasen-Modell
      subventionPhasen:      subv.phasen || [],
      subventionTotalEur:    subv.totalEur || 0,
      subventionCapEur:      subv.capEur,
      subventionCapGreift:   subv.capGreift,
      subventionErlaeuterung: subv.erlaeuterung || '',
      // Iter 62/63 (20.05.2026)
      subventionTag1Erhoehung:    subv.tag1Erhoehung || false,
      subventionTag1Anhebung:     subv.tag1Anhebung || 0,
      subventionKaltmieteAdjustiert: subv.kaltmieteAdjustiert || null,
      subventionMarktCapGreift:   subv.marktCapGreift || false,
      // Iter 65 (20.05.2026): Marktmiete €/qm + umgerechnet €/Mo
      marktmieteEurQm:            subv.marktmieteEurQm || 0,
      marktmieteAbs:              subv.marktmieteAbs || 0,
      marktpreisGemittelt:        marktSchnitt.wert,
      marktpreisGemitteltQuelle:  marktSchnitt.quelle,
      // Iter 70 (21.05.2026): Vereinbarte Mieterhöhung
      subventionTag1Quelle:       subv.tag1Quelle || null, // null | 'vereinbarung' | 'iter63-annahme'
      vereinbarung:               subv.vereinbarung || null, // { datum, monateBisErhoehung, kaltmiete, anwendbar } | null
      // 2026-06-28: 9-Jahre-Schalter + Gesamt-Laufzeit (für UI-Badge)
      subventionLange:            subv.langeSubvention || false,
      subventionGesamtMonate:     subv.gesamtMonate || 0,
      subventionGesamtJahre:      subv.gesamtJahre || 0,
      // 14.08.2026: Indexmietverträge — jährliche Phasen mit Index-Prognose
      subventionIstIndex:         subv.istIndexvertrag || false,
      subventionIndexPrognosePct: subv.indexPrognosePct || null,
      subventionIndexZielMiete:   subv.zielMiete || null,
      subventionIndexZielEurQm:   subv.zielMieteEurQm || null,
    },
  } };
}

module.exports = async (req, res) => {
  // QA-Fix 2026-05-23 (Audit-DD-1): CSRF-Schutz für PUT (Stammdaten-Edit).
  if (!requireSafeOrigin(req, res)) return;

  const session = verifySession(req);
  if (!session) return res.status(401).json({ error: 'Nicht eingeloggt' });

  // Varianten-ID ("<weId>~<stammId>") auf die echte WE-ID herunterbrechen — Airtable
  // kennt nur die Wohneinheit, die Variante ist ein Kalk-Stammdatensatz dazu.
  const { weId, variantId } = parseWeId(req.query && req.query.weId);
  if (!weId) return res.status(400).json({ error: 'weId fehlt oder ungültig' });
  const weIdRaw = (req.query && req.query.weId) || weId;

  try {
    // Variante laden + validieren (gehört sie wirklich zu dieser WE?)
    const variante = variantId ? await loadVariante(weId, variantId) : null;
    if (variantId && !variante) return res.status(404).json({ error: 'Variante nicht gefunden' });

    if (req.method === 'GET') {
      const r = await buildWeDetail({ weId, weIdRaw, variante, session });
      return res.status(r.status).json(r.body);
    }

    if (req.method === 'PUT') {
      // Schreibrechte: nur Admin
      if (session.rolle !== 'Admin') {
        return res.status(403).json({ error: 'Nur Admins dürfen Stammdaten ändern.' });
      }
      const body = await readBody(req);
      if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Body fehlt' });

      // QA-Fix 2026-05-23 (Audit-BB-4): Range-Validation für sensitive Felder.
      // Vorher konnte ein Tippfehler in Airtable-UI (0,15 statt 0,85 → AfA bricht
      // zusammen, 5,0 statt 0,05 → Inflation 500%) unbemerkt durchrutschen. Jetzt:
      // klare 400-Antwort, kein Save mit absurden Werten.
      const rangeChecks = [
        { key: 'gebaeudeAnteil',   min: 0.50, max: 1.00, label: 'Gebäude-Anteil' },
        { key: 'wertsteigerung',   min: -0.05, max: 0.10, label: 'Wertsteigerung (Inflation)' },
        // hgInflation entfernt (Edgar 24.05.2026) — wird nicht mehr verwendet.
        { key: 'indexmiete',       min: 0,     max: 0.20, label: 'Indexmiete' },
        { key: 'mietzuschuss',     min: 0,     max: 5000, label: 'Mietzuschuss €/Mo' },
        { key: 'mietzuschussMonate', min: 0,   max: 120,  label: 'Mietzuschuss Monate' },
        { key: 'grEst',            min: 0,     max: 0.10, label: 'Grunderwerbsteuer' },
      ];
      for (const chk of rangeChecks) {
        if (body[chk.key] !== undefined && body[chk.key] !== null && body[chk.key] !== '') {
          const v = num(body[chk.key]);
          if (v != null && (v < chk.min || v > chk.max)) {
            return res.status(400).json({
              error: `${chk.label} außerhalb plausibler Range`,
              hint: `Erwartet ${chk.min} bis ${chk.max}, erhalten ${v}. Wenn das beabsichtigt ist, bitte beim Admin melden.`
            });
          }
        }
      }
      // QA-Fix 2026-05-23 (Audit-BB-9): letzteMietsteigerung darf nicht in der
      // Zukunft liegen. Tippfehler (2030 statt 2024) verfälscht monateSeit → 0
      // → Engine erwartet erste Erhöhung erst Jahr 4. Plausibilitäts-Check.
      if (body.letzteMietsteigerung) {
        const d = new Date(body.letzteMietsteigerung);
        if (isNaN(d.getTime())) {
          return res.status(400).json({ error: 'Letzte Mietsteigerung — Datums-Format ungültig (YYYY-MM-DD erwartet)' });
        }
        const heute = new Date();
        if (d.getTime() > heute.getTime() + 24*60*60*1000) {
          return res.status(400).json({
            error: 'Letzte Mietsteigerung darf nicht in der Zukunft liegen',
            hint: `Erhalten: ${body.letzteMietsteigerung}. Erwartet: ein Datum aus der Vergangenheit.`
          });
        }
        // Plausibilitäts-Untergrenze: 30 Jahre zurück
        const minDate = new Date(heute.getFullYear() - 30, heute.getMonth(), heute.getDate());
        if (d.getTime() < minDate.getTime()) {
          return res.status(400).json({
            error: 'Letzte Mietsteigerung liegt > 30 Jahre zurück — vermutlich Tippfehler',
            hint: `Erhalten: ${body.letzteMietsteigerung}. Wenn beabsichtigt, bitte beim Admin melden.`
          });
        }
      }

      // Existierenden Datensatz finden (egal welcher Status) — bei einer Variante
      // wird deren eigener Stammsatz bearbeitet, nie der der unmöblierten Wohnung.
      const existing = variante ? variante.rec : await loadKalkStammdatenForWE(weId);

      // Body → Airtable-Field-IDs (nur gesetzte Felder)
      // Iter 45 (19.05.2026): Reihenfolge gefixt — fields VOR Aktiv-Validierung, sonst ReferenceError.
      const fields = {};
      // Status eines Varianten-Satzes ist fix — sonst würde ein Umschalten auf 'Aktiv'
      // den Stammsatz der unmöblierten Wohnung archivieren (archiveOtherAktivForWE).
      if (body.status !== undefined && !variante)   fields[KALK_STAMMDATEN_FIELDS.STATUS]               = body.status;
      if (body.hausverwaltung !== undefined)        fields[KALK_STAMMDATEN_FIELDS.HAUSVERWALTUNG]       = num(body.hausverwaltung);
      if (body.hausgeldRuecklage !== undefined)     fields[KALK_STAMMDATEN_FIELDS.HAUSGELD_RUECKLAGE]   = num(body.hausgeldRuecklage);
      if (body.mietverwaltungDefault !== undefined) fields[KALK_STAMMDATEN_FIELDS.MIETVERWALTUNG_DEF]   = num(body.mietverwaltungDefault);
      if (body.mietzuschuss !== undefined)          fields[KALK_STAMMDATEN_FIELDS.MIETZUSCHUSS]         = num(body.mietzuschuss);
      if (body.mietzuschussMonate !== undefined)    fields[KALK_STAMMDATEN_FIELDS.MIETZUSCHUSS_MONATE]  = num(body.mietzuschussMonate);
      if (body.afaGutachten !== undefined)          fields[KALK_STAMMDATEN_FIELDS.AFA_GUTACHTEN]        = num(body.afaGutachten);
      if (body.wertsteigerung !== undefined)        fields[KALK_STAMMDATEN_FIELDS.WERTSTEIGERUNG]       = num(body.wertsteigerung);
      if (body.vermietungsModus !== undefined)      fields[KALK_STAMMDATEN_FIELDS.VERMIETUNGS_MODUS]    = body.vermietungsModus;
      if (body.kappungsgrenze !== undefined)        fields[KALK_STAMMDATEN_FIELDS.KAPPUNGSGRENZE]       = body.kappungsgrenze;
      if (body.indexmiete !== undefined)            fields[KALK_STAMMDATEN_FIELDS.INDEXMIETE]           = num(body.indexmiete);
      if (body.letzteMietsteigerung !== undefined)  fields[KALK_STAMMDATEN_FIELDS.LETZTE_MIETSTEIGERUNG] = body.letzteMietsteigerung || null;
      if (body.grEst !== undefined)                 fields[KALK_STAMMDATEN_FIELDS.GRESt]                = num(body.grEst);
      if (body.gebaeudeAnteil !== undefined)        fields[KALK_STAMMDATEN_FIELDS.GEBAEUDE_ANTEIL]      = num(body.gebaeudeAnteil);
      // QA-Fix 2026-05-24 (Edgar): hgInflation wird ignoriert — wir schreiben
      // das Airtable-Feld nicht mehr. Wenn das Feld in Airtable noch existiert,
      // bleibt der dort gepflegte Wert unangetastet, hat aber keinen Effekt.
      if (body.notizen !== undefined)               fields[KALK_STAMMDATEN_FIELDS.NOTIZEN]              = body.notizen || '';
      // Iter 41.9 — neue Felder
      if (body.mieteBeiVerkauf !== undefined)       fields[KALK_STAMMDATEN_FIELDS.MIETE_BEI_VERKAUF]    = num(body.mieteBeiVerkauf);
      // 28.06.2026 (Edgar) — angenommene Stellplatzmiete bei Verkauf.
      if (body.stellplatzMieteBeiVerkauf !== undefined) fields[KALK_STAMMDATEN_FIELDS.STELLPLATZ_MIETE_BEI_VERKAUF] = num(body.stellplatzMieteBeiVerkauf);
      // 09.10.2026 (Henry/Spechtweg) — Einbauküche im Verkauf
      if (body.kuecheKp !== undefined)              fields[KALK_STAMMDATEN_FIELDS.KUECHE_KP]            = Math.max(0, num(body.kuecheKp));
      if (body.kuecheMieteBeiVerkauf !== undefined) fields[KALK_STAMMDATEN_FIELDS.KUECHE_MIETE_BEI_VERKAUF] = Math.max(0, num(body.kuecheMieteBeiVerkauf));
      if (body.marktpreisImmoscout !== undefined)   fields[KALK_STAMMDATEN_FIELDS.MARKTPREIS_IS]        = num(body.marktpreisImmoscout);
      if (body.marktpreisHomeday !== undefined)     fields[KALK_STAMMDATEN_FIELDS.MARKTPREIS_HD]        = num(body.marktpreisHomeday);
      // Iter 41.10
      if (body.marktmiete !== undefined)            fields[KALK_STAMMDATEN_FIELDS.MARKTMIETE]           = num(body.marktmiete);
      // 06.07.2026 (Henry) — Extern-Freigabe (Checkbox, Admin-Bereich „Externer Vertrieb")
      if (body.externFreigabe !== undefined)        fields[KALK_STAMMDATEN_FIELDS.EXTERN_FREIGABE]      = !!body.externFreigabe;
      // 04.10.2026 (Henry) — Exklusiv-Kontingent: Array von Kalk-Vertriebler-IDs ([] = aufheben)
      if (body.externExklusiv !== undefined) {
        const ids = Array.isArray(body.externExklusiv) ? body.externExklusiv : null;
        if (!ids || ids.some(id => !/^rec[A-Za-z0-9]{14}$/.test(String(id)))) {
          return res.status(400).json({ error: 'externExklusiv muss eine Liste von Vertriebler-IDs sein' });
        }
        fields[KALK_STAMMDATEN_FIELDS.EXTERN_EXKLUSIV] = Array.from(new Set(ids));
      }

      // Iter 41.16 (Audit-Fix #14): Pflichtfeld-Validierung beim Aktiv-Setzen.
      // Eine WE darf nur dann auf Status=Aktiv gesetzt werden, wenn die für den
      // Vertriebs-Pitch zwingend benötigten Felder gepflegt sind.
      if (body.status === KALK_STATUS_AKTIV && !variante) {
        const merged = Object.assign({}, existing ? (existing.fields || {}) : {}, fields);
        const missing = [];
        const mbv = num(merged[KALK_STAMMDATEN_FIELDS.MIETE_BEI_VERKAUF]);
        const marktmiete = num(merged[KALK_STAMMDATEN_FIELDS.MARKTMIETE]);
        const marktIs = num(merged[KALK_STAMMDATEN_FIELDS.MARKTPREIS_IS]);
        const marktHd = num(merged[KALK_STAMMDATEN_FIELDS.MARKTPREIS_HD]);
        const vermObj = merged[KALK_STAMMDATEN_FIELDS.VERMIETUNGS_MODUS];
        const vermietungsModusName = vermObj && typeof vermObj === 'object' ? vermObj.name : vermObj;
        const letzteMietsteig = merged[KALK_STAMMDATEN_FIELDS.LETZTE_MIETSTEIGERUNG];

        if (!mbv || mbv <= 0) missing.push('Miete bei Verkauf');
        if (!marktmiete || marktmiete <= 0) missing.push('Marktmiete');
        if ((!marktIs || marktIs <= 0) && (!marktHd || marktHd <= 0))
          missing.push('Marktpreis (ImmoScout oder Homeday — mindestens einer)');
        if (!vermietungsModusName) missing.push('Vermietungs-Modus');
        if (vermietungsModusName === 'Bestand' && !letzteMietsteig)
          missing.push('Letzte Mietsteigerung (Pflicht bei Modus Bestand)');

        if (missing.length > 0) {
          return res.status(400).json({
            error: 'Pflichtfelder fehlen — die WE darf nicht auf Aktiv gesetzt werden',
            missingFields: missing,
            hint: 'Bitte fehlende Felder in Airtable pflegen und erneut speichern.',
          });
        }
      }

      // Quelle automatisch setzen: "App-Edit {VertrieblerName} {YYYY-MM-DD}"
      const datum = new Date().toISOString().slice(0, 10);
      fields[KALK_STAMMDATEN_FIELDS.QUELLE] = `App-Edit ${session.email || 'unbekannt'} ${datum}`;

      let updatedRec;
      if (existing) {
        if (body.status === KALK_STATUS_AKTIV && !variante) {
          await archiveOtherAktivForWE(weId, existing.id);
        }
        updatedRec = await airtable('update', TABLES.KALK_STAMMDATEN, { recordId: existing.id, fields });
      } else {
        // Neu anlegen — wenn keiner existiert
        if (body.status === KALK_STATUS_AKTIV) {
          await archiveOtherAktivForWE(weId, null);
        }
        const createFields = Object.assign({}, fields, {
          [KALK_STAMMDATEN_FIELDS.BEZEICHNUNG]: body.bezeichnung || `WE ${weId.slice(-6)}`,
          [KALK_STAMMDATEN_FIELDS.WOHNEINHEIT]: [weId],
        });
        updatedRec = await airtable('create', TABLES.KALK_STAMMDATEN, { fields: createFields });
      }
      return res.status(200).json({ ok: true, kalkStammdaten: kalkStammRecordToApi(updatedRec) });
    }

    return methodNotAllowed(res, ['GET', 'PUT']);
  } catch (e) {
    return sendError(res, e);
  }
};

// Archiviert alle Aktiv-Datensätze für eine WE außer dem aktuellen.
async function archiveOtherAktivForWE(weId, exceptId) {
  try {
    const recs = await listAll(TABLES.KALK_STAMMDATEN, {
      fields: [KALK_STAMMDATEN_FIELDS.WOHNEINHEIT, KALK_STAMMDATEN_FIELDS.STATUS],
    }, 1000);
    const others = recs.filter(r => {
      if (r.id === exceptId) return false;
      const s = r.fields && r.fields[KALK_STAMMDATEN_FIELDS.STATUS];
      const name = s && typeof s === 'object' ? s.name : s || '';
      if (name !== KALK_STATUS_AKTIV) return false;
      const link = (r.fields && r.fields[KALK_STAMMDATEN_FIELDS.WOHNEINHEIT]) || [];
      return Array.isArray(link) && link.some(x => {
        const id = (x && typeof x === 'object' && x.id) ? x.id : x;
        return id === weId;
      });
    });
    for (const r of others) {
      await airtable('update', TABLES.KALK_STAMMDATEN, {
        recordId: r.id,
        fields: { [KALK_STAMMDATEN_FIELDS.STATUS]: KALK_STATUS_ARCHIV },
      });
    }
  } catch (e) {
    console.error('archiveOtherAktivForWE failed:', e.message);
  }
}

// Iter-4 (22.05.2026): Exports für refresh-all-Endpoint.
// Vercel-Serverless-Pattern: module.exports ist die Handler-Function, aber wir
// hängen die internen Helper als Properties dran, damit api/stammdaten/refresh-all.js
// sie wiederverwenden kann — ohne Code-Dup.
module.exports.computeAutoSubvention      = computeAutoSubvention;
module.exports.loadKalkStammdatenForWE    = loadKalkStammdatenForWE;
module.exports.loadMietvertragInfoForWE   = loadMietvertragInfoForWE;
module.exports.kalkStammRecordToApi       = kalkStammRecordToApi;
module.exports.resolveVermietungsstatusFromLookup = resolveVermietungsstatusFromLookup;
module.exports.maybeWriteBackAutoSubv     = maybeWriteBackAutoSubv;
module.exports.computeMarktpreisGemittelt = computeMarktpreisGemittelt;
module.exports.buildWeDetail              = buildWeDetail;
module.exports.loadPreloadedTables        = loadPreloadedTables;
