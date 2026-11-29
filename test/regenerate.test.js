// Bouton « Régénérer les calendriers » : la demande déposée fait relire tous les plannings, puis disparaît.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatReport, pendingPlannings, runPending } from '../src/process.js';
import { ROOT, buildPlanning, fill, toBuffer } from './helpers.js';

function makeRepo() {
  const root = mkdtempSync(path.join(tmpdir(), 'planning-regen-'));
  for (const dir of ['config', 'site']) cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
  mkdirSync(path.join(root, 'plannings'));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Initial');
  const commit = (message) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  return { root, git, commit };
}

test('régénération demandée : tous les mois relus, nouvelle date de traitement, demande retirée', (t) => {
  const { root, git, commit } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const start = git('rev-parse', 'HEAD');
  writeFileSync(path.join(root, 'plannings', 'PLANNING OCTOBRE 2026.xlsx'), toBuffer(buildPlanning({ title: 'x', start: '2026-09-28', weeks: 5, people: { NATHAN: fill(35, '8H-12H') } })));
  writeFileSync(path.join(root, 'plannings', 'PLANNING NOVEMBRE 2026.xlsx'), toBuffer(buildPlanning({ title: 'x', start: '2026-11-02', weeks: 4, people: { TOM: fill(28, '9H-17H') } })));
  commit('Dépôts');
  runPending({ root, fallbackSince: start, now: new Date('2026-11-01T10:00:00Z') });
  const published = commit('Publication');

  mkdirSync(path.join(root, 'demandes'), { recursive: true });
  writeFileSync(path.join(root, 'demandes', 'regenerer.json'), '{"demandeLe":"2026-11-29T18:00:00Z"}\n');
  commit('Régénération demandée');
  assert.deepEqual(pendingPlannings(root, published).files, ['demandes/regenerer.json']);

  const report = runPending({ root, now: new Date('2026-11-29T18:01:00Z') });
  assert.deepEqual([...report.processedMonths].sort(), ['2026-10', '2026-11']);
  assert.equal(report.regenerated, true);
  assert.match(formatReport(report), /Tous les calendriers ont été régénérés/);
  assert.ok(!existsSync(path.join(root, 'demandes', 'regenerer.json')), 'demande retirée');
  for (const month of ['2026-10', '2026-11']) {
    assert.equal(JSON.parse(readFileSync(path.join(root, 'data', `${month}.json`), 'utf8')).processedAt, '2026-11-29T18:01:00.000Z');
  }
  assert.match(readFileSync(path.join(root, 'public/ics/nathan.ics'), 'utf8'), /DTSTAMP:20261129T180100Z/);
});

test('régénération demandée en même temps qu’un dépôt : le nouveau fichier est publié aussi', (t) => {
  const { root, git, commit } = makeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const start = git('rev-parse', 'HEAD');
  writeFileSync(path.join(root, 'plannings', 'PLANNING DECEMBRE 2026.xlsx'), toBuffer(buildPlanning({ title: 'x', start: '2026-11-30', weeks: 5, people: { LEA: fill(35, '8H-12H') } })));
  mkdirSync(path.join(root, 'demandes'));
  writeFileSync(path.join(root, 'demandes', 'regenerer.json'), '{}\n');
  commit('Dépôt et régénération');
  const report = runPending({ root, fallbackSince: start, now: new Date('2026-11-29T18:00:00Z') });
  assert.deepEqual(report.processedMonths, ['2026-12']);
  assert.ok(!existsSync(path.join(root, 'demandes', 'regenerer.json')));
});
