// Noms vérifiés lors du dépôt : appliqués par la génération, retraitement si modifiés, retirés avec le mois.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  fingerprint, formatReport, namesFileOf, pendingPlannings, runPending, runProcess,
} from '../src/process.js';
import { ROOT, buildPlanning, fill, toBuffer } from './helpers.js';

const NOW = new Date('2026-11-29T12:00:00Z');
const FILE = 'plannings/2026-11 PLANNING NOVEMBRE.xlsx';

/** Novembre : Sylvain trois semaines, « SYVAIN » la 4e (ligne 16), Tom */
function november() {
  const wb = buildPlanning({ title: 'PLANNING NOVEMBRE 2026', start: '2026-11-02', weeks: 4, people: { SYLVAIN: fill(28, '8H-12H'), TOM: fill(28, '14H-18H') } });
  wb.Sheets.Feuil1.B16 = { t: 's', v: 'SYVAIN' };
  return toBuffer(wb);
}

function makeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), 'planning-noms-'));
  for (const dir of ['config', 'site']) cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
  mkdirSync(path.join(root, 'plannings'));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Initial');
  return { root, git };
}
const sidecar = (bytes, noms, extra = {}) => `${JSON.stringify({ fichier: path.basename(FILE), empreinte: fingerprint(bytes), noms, ...extra }, null, 2)}\n`;
const manifest = (root) => JSON.parse(readFileSync(path.join(root, 'public/manifest.json'), 'utf8'));
const names = (root) => manifest(root).months[0].employees.map((e) => e.name);

test('sans noms vérifiés : la faute de frappe est rattachée automatiquement', (t) => {
  const { root } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, FILE), november());
  runProcess({ root, files: [FILE], now: NOW });
  assert.deepEqual(names(root), ['Sylvain', 'Tom']);
});

test('noms vérifiés : appliqués tels quels, sans rapprochement automatique', (t) => {
  const { root } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = november();
  writeFileSync(path.join(root, FILE), bytes);
  writeFileSync(path.join(root, namesFileOf(FILE)), sidecar(bytes, { Sylvain: 'Sylvain', Syvain: 'Syvain', Tom: 'Thomas' }));
  const report = runProcess({ root, files: [FILE], now: NOW });
  assert.deepEqual(names(root), ['Sylvain', 'Syvain', 'Thomas']);
  assert.ok(existsSync(path.join(root, 'public/ics/2026-11/thomas.ics')));
  assert.equal(report.files[0].reviewed, true);
  assert.match(formatReport(report), /Noms vérifiés lors du dépôt/);
  assert.match(formatReport(report), /\| Thomas \(écrit « Tom » dans le fichier\) \| 28 \|/);
});

test('noms vérifiés pour une autre version du fichier : ignorés avec un avertissement', (t) => {
  const { root } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, FILE), november());
  writeFileSync(path.join(root, namesFileOf(FILE)), sidecar(Buffer.from('autre version'), { Tom: 'Thomas' }));
  const report = runProcess({ root, files: [FILE], now: NOW });
  assert.deepEqual(names(root), ['Sylvain', 'Tom']);
  assert.match(report.files[0].warnings[0].message, /autre version de ce fichier/);
  // Fichier de noms illisible : même chose
  writeFileSync(path.join(root, namesFileOf(FILE)), '{ pas du json');
  const again = runProcess({ root, files: [FILE], now: NOW });
  assert.match(again.files[0].warnings[0].message, /illisible/);
});

test('fichier de noms modifié seul : le planning correspondant est retraité', (t) => {
  const { root, git } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = november();
  writeFileSync(path.join(root, FILE), bytes);
  writeFileSync(path.join(root, namesFileOf(FILE)), sidecar(bytes, { Syvain: 'Syvain' }));
  git('add', '-A');
  git('commit', '-q', '-m', 'Dépôt avec noms');
  runPending({ root, fallbackSince: git('rev-list', '--max-parents=0', 'HEAD'), now: NOW });
  assert.deepEqual(names(root), ['Sylvain', 'Syvain', 'Tom']);
  git('add', '-A');
  git('commit', '-q', '-m', 'Publication');
  const before = git('rev-parse', 'HEAD');

  writeFileSync(path.join(root, namesFileOf(FILE)), sidecar(bytes, { Syvain: 'Sylvain' }));
  git('add', '-A');
  git('commit', '-q', '-m', 'Noms corrigés');
  assert.deepEqual(pendingPlannings(root, before).files, [FILE]);
  runPending({ root, now: NOW });
  assert.deepEqual(names(root), ['Sylvain', 'Tom']);
});

test('suppression du mois : les noms vérifiés sont retirés avec le fichier Excel', (t) => {
  const { root } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = november();
  writeFileSync(path.join(root, FILE), bytes);
  writeFileSync(path.join(root, namesFileOf(FILE)), sidecar(bytes, {}));
  runProcess({ root, files: [FILE], now: NOW });
  const report = runProcess({ root, files: [], deleteMonths: ['2026-11'], now: NOW });
  assert.deepEqual(report.deleted[0].removed, ['data/2026-11.json', FILE, namesFileOf(FILE)]);
  assert.ok(!existsSync(path.join(root, namesFileOf(FILE))));
});
