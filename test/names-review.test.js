// Noms vérifiés à la main sur la page d'ajout : aucune fusion automatique, choix appliqués tels quels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlanning } from '../src/parse-planning.js';
import { closeNames, nameSuggestions, nameKey } from '../src/names.js';
import { buildPlanning, fill, roundTrip } from './helpers.js';

/** Trois semaines de Sylvain, la 3e écrite « SYVAIN » (ligne 14), plus Tom et Nathan */
function planning() {
  const wb = buildPlanning({
    title: 'PLANNING OCTOBRE 2026',
    start: '2026-09-28',
    weeks: 3,
    people: { SYLVAIN: fill(21, '8H-12H'), TOM: fill(21, '14H-18H'), NATHAN: fill(21, 'RH') },
  });
  wb.Sheets.Feuil1.B14 = { t: 's', v: 'SYVAIN' };
  return roundTrip(wb);
}
const source = 'PLANNING OCTOBRE 2026.xlsx';
const found = (p) => p.employees.map((e) => ({ key: e.key, name: e.name, slotCount: e.slotCount, dates: Object.keys(e.days) }));

test('sans vérification : la faute de frappe est fusionnée automatiquement (dépôt direct sur GitHub)', () => {
  const p = parsePlanning(planning(), { source });
  assert.deepEqual(p.employees.map((e) => e.name), ['Nathan', 'Sylvain', 'Tom']);
});

test('noms vérifiés (même vides) : chaque nom lu est gardé, aucune fusion automatique', () => {
  const p = parsePlanning(planning(), { source, names: {}, knownNames: [{ key: 'SYLVAIN', name: 'Sylvain' }] });
  assert.ok(p.ok);
  assert.deepEqual(p.employees.map((e) => e.name), ['Nathan', 'Sylvain', 'Syvain', 'Tom']);
  assert.ok(!p.warnings.some((w) => /considéré comme/.test(w.message)));
});

test('réunir deux noms : même agenda, noms lus conservés', () => {
  const p = parsePlanning(planning(), { source, names: { Sylvain: 'Sylvain', Syvain: 'Sylvain', Tom: 'Tom', Nathan: 'Nathan' } });
  assert.ok(p.ok);
  const sylvain = p.employees.find((e) => e.name === 'Sylvain');
  assert.deepEqual(sylvain.readNames, ['Sylvain', 'Syvain']);
  assert.equal(sylvain.slug, 'sylvain');
  assert.equal(Object.keys(sylvain.days).length, 21);
  assert.equal(sylvain.slotCount, 21);
});

test('corriger un nom : le nom choisi est publié tel que saisi, accents compris', () => {
  const p = parsePlanning(planning(), { source, names: { TOM: 'Tomás', NATHAN: 'Nathan M.' } });
  assert.deepEqual(p.employees.map((e) => [e.name, e.slug]), [['Nathan M.', 'nathan-m'], ['Sylvain', 'sylvain'], ['Syvain', 'syvain'], ['Tomás', 'tomas']]);
});

test('rattacher à une personne d’un mois précédent : même identifiant d’agenda', () => {
  const p = parsePlanning(planning(), { source, names: { Syvain: 'Sylvain', Tom: 'Thomas' }, knownNames: [{ key: 'THOMAS', name: 'Thomas' }] });
  assert.deepEqual(p.employees.map((e) => e.slug), ['nathan', 'sylvain', 'thomas']);
});

test('réunir deux personnes présentes la même semaine : erreur explicite', () => {
  const p = parsePlanning(planning(), { source, names: { Tom: 'Sylvain' } });
  assert.equal(p.ok, false);
  assert.match(p.errors[0].message, /« Sylvain » et « Tom » ne peuvent pas être réunis|« Tom » et « Sylvain » ne peuvent pas être réunis/);
});

test('nom choisi invalide : ignoré avec un avertissement', () => {
  const p = parsePlanning(planning(), { source, names: { Tom: '12', Nathan: '  ' } });
  assert.deepEqual(p.employees.map((e) => e.name), ['Nathan', 'Sylvain', 'Syvain', 'Tom']);
  assert.equal(p.warnings.filter((w) => /Nom choisi invalide/.test(w.message)).length, 2);
});

test('noms proches : fautes de frappe, abréviations, homonymes distingués', () => {
  const k = (a, b) => closeNames(nameKey(a), nameKey(b));
  assert.ok(k('Sylvain', 'Syvain'));
  assert.ok(k('Louna', 'Luna'));
  assert.ok(k('Syl', 'Sylvain'));
  assert.ok(k('Sylvain', 'Sylvain D.'));
  assert.ok(k('Sylvain D', 'Sylvain Dupont'));
  assert.ok(k('Jean-Pierre', 'Jean'));
  assert.ok(k('Alexandre', 'Alexandra'));
  assert.ok(!k('Tom', 'Tim'), 'prénoms courts : trop de faux rapprochements');
  assert.ok(!k('Thomas B.', 'Thomas L.'), 'homonymes distingués volontairement');
  assert.ok(!k('Nathan', 'Nathalie'));
  assert.ok(!k('Tom', 'Tom'));
});

test('suggestions : dans le fichier, puis avec les mois précédents', () => {
  const p = parsePlanning(planning(), { source, names: {} });
  // Dans le fichier : Syvain ressemble à Sylvain (plus de créneaux), jamais la même semaine
  assert.deepEqual(nameSuggestions(found(p)), [{ id: 'SYVAIN>SYLVAIN', key: 'SYVAIN', target: 'SYLVAIN', scope: 'fichier' }]);
  // Le nom déjà connu est proposé comme nom à garder, même s'il a moins de créneaux
  assert.deepEqual(nameSuggestions(found(p), [{ key: 'SYVAIN', name: 'Syvain' }])[0], { id: 'SYLVAIN>SYVAIN', key: 'SYLVAIN', target: 'SYVAIN', scope: 'fichier' });
  // Avec les mois précédents : Tom inconnu, Tommy connu et absent du fichier
  const others = [{ key: 'TOMMY', name: 'Tommy' }, { key: 'NATHAN', name: 'Nathan' }];
  assert.deepEqual(nameSuggestions(found(p), others).filter((s) => s.scope === 'autre'), [{ id: 'TOM>TOMMY', key: 'TOM', target: 'TOMMY', scope: 'autre' }]);
});

test('suggestions : deux noms proches présents la même semaine ne sont pas proposés', () => {
  const p = parsePlanning(roundTrip(buildPlanning({
    title: 'PLANNING OCTOBRE 2026', start: '2026-09-28', weeks: 1, people: { 'THOMAS B': fill(7, '8H-12H'), THOMAS: fill(7, '14H-18H') },
  })), { source, names: {} });
  assert.equal(p.employees.length, 2);
  assert.deepEqual(nameSuggestions(found(p)), []);
});
