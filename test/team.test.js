// Collègues autour de chaque créneau : qui passe avant, en même temps, après.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { employeeEvents, teamAround } from '../src/ics.js';
import { cellNote } from '../src/parse-planning.js';

const slot = (start, end) => ({ start, end, overnight: end <= start });
/** @param {Record<string, [string, string, string][]>} days date → [slug, nom, « 8:00-15:40 »] */
function rosterOf(days) {
  const roster = new Map();
  for (const [date, entries] of Object.entries(days)) {
    roster.set(date, entries.map(([slug, name, hours]) => ({ slug, name, slot: slot(...hours.split('-').map((h) => h.padStart(5, '0'))) })));
  }
  return roster;
}

const day = rosterOf({
  '2026-12-03': [['tom', 'Tom', '08:00-15:40'], ['sylvain', 'Sylvain', '15:40-23:10'], ['lea', 'Léa', '08:00-12:00']],
});

test('relève classique : l’équipe du matin avant, la relève après, la collègue qui arrive à la même heure', () => {
  assert.deepEqual(teamAround('tom', '2026-12-03', slot('08:00', '15:40'), day), [
    'En même temps : Léa (8h–12h)',
    'Après : Sylvain (15h40–23h10)',
  ]);
  assert.deepEqual(teamAround('sylvain', '2026-12-03', slot('15:40', '23:10'), day), [
    'Avant : Léa (8h–12h), Tom (8h–15h40)',
  ]);
});

test('seul ce jour-là : dit explicitement', () => {
  assert.deepEqual(teamAround('tom', '2026-12-04', slot('08:00', '15:40'), day), ['Personne d’autre au planning ce jour-là.']);
});

test('nuit de la veille et relève du lendemain matin', () => {
  const nights = rosterOf({
    '2026-12-02': [['nina', 'Nina', '22:00-07:00']],
    '2026-12-03': [['tom', 'Tom', '07:00-15:00'], ['nina', 'Nina', '22:00-07:00']],
    '2026-12-04': [['tom', 'Tom', '07:00-15:00'], ['lea', 'Léa', '09:00-17:00']],
  });
  // Le matin du 3 : Nina sort de sa nuit
  assert.deepEqual(teamAround('tom', '2026-12-03', slot('07:00', '15:00'), nights), [
    'Avant : Nina (la veille, 22h–7h)',
    'Après : Nina (22h–7h)',
  ]);
  // La nuit du 3 au 4 : Tom avant, Tom la relève le lendemain à 7h ; Léa (9h) arrive après la fin de la nuit
  assert.deepEqual(teamAround('nina', '2026-12-03', slot('22:00', '07:00'), nights), [
    'Avant : Tom (7h–15h)',
    'Après : Tom (le lendemain, 7h–15h)',
  ]);
});

test('deux créneaux d’une même personne le même jour : regroupés', () => {
  const split = rosterOf({ '2026-12-03': [['tom', 'Tom', '08:00-12:00'], ['tom', 'Tom', '16:00-20:00'], ['lea', 'Léa', '12:00-16:00']] });
  assert.deepEqual(teamAround('lea', '2026-12-03', slot('12:00', '16:00'), split), ['Avant : Tom (8h–12h)', 'Après : Tom (16h–20h)']);
  assert.deepEqual(teamAround('sylvain', '2026-12-03', slot('10:00', '11:00'), split), [
    'Avant : Tom (8h–12h)',
    'Après : Léa (12h–16h), Tom (16h–20h)',
  ]);
});

test('description du créneau : seulement l’équipe, plus la note de la case s’il y en a une', () => {
  const employee = (raw) => ({ slug: 'tom', days: { '2026-12-03': { raw, cell: 'F9', slots: [slot('08:00', '15:40')] } } });
  const base = { title: 'Accueil', source: 'PLANNING DECEMBRE.xlsx', stamp: '2026-12-04T10:00:00.000Z' };
  assert.equal(employeeEvents(employee('8H-15H40'), { ...base, roster: day })[0].description, 'En même temps : Léa (8h–12h)\nAprès : Sylvain (15h40–23h10)');
  assert.equal(employeeEvents(employee('8H-15H40 FORMATION'), { ...base, roster: day })[0].description,
    'En même temps : Léa (8h–12h)\nAprès : Sylvain (15h40–23h10)\nNote : FORMATION');
  assert.equal(employeeEvents(employee('8H-15H40'), base)[0].description, undefined);
});

test('note d’une case : le texte en plus des horaires, rien d’autre', () => {
  assert.equal(cellNote('8H-15H40'), '');
  assert.equal(cellNote('8H-12H / 14H-18H'), '');
  assert.equal(cellNote('de 8h à 15h'), '');
  assert.equal(cellNote('8-15'), '');
  assert.equal(cellNote('8H-12H et 14H-18H'), '');
  assert.equal(cellNote('8H-12H FORMATION'), 'FORMATION');
  assert.equal(cellNote('Réunion 14h-16h'), 'REUNION');
  assert.equal(cellNote('8H-12H + caisse'), 'CAISSE');
});
