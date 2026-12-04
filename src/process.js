// @ts-check
/**
 * Traitement des plannings déposés : seul ce module touche au disque et à git.
 *
 *   node src/process.js --pending [<sha>] fichiers déposés depuis le dernier traitement (data/etat.json),
 *                                         ou depuis <sha> si aucun traitement n'est encore noté (push)
 *   node src/process.js --file <nom>      un fichier précis (plusieurs --file possibles)
 *   node src/process.js --all             tous les plannings du dossier plannings/
 *   node src/process.js --site-only       aucun planning, page et abonnements régénérés
 *   node src/process.js --delete <AAAA-MM>  supprime un mois : fichiers Excel, données, agendas, abonnements
 *
 * Une demande de régénération (demandes/regenerer.json, déposée par le bouton « Régénérer les calendriers »)
 * fait tout retraiter, comme --all, puis est retirée.
 *
 * Une demande de suppression peut aussi être déposée dans le dépôt : demandes/supprimer-AAAA-MM.json
 * (c'est ce que fait le service de dépôt). Elle est traitée à son tour, dans l'ordre des dépôts, puis retirée.
 *
 * Un planning déposé depuis la page d'ajout est accompagné de ses noms vérifiés : plannings/<fichier>.noms.json
 * (« nom lu → nom publié », avec l'empreinte du fichier Excel). Ces noms sont appliqués tels quels, sans
 * rapprochement automatique. Modifier ce fichier retraite le planning correspondant.
 *
 * Chaque planning traité (un par onglet) remplace entièrement les données de son mois (data/<AAAA-MM>.json).
 * Les données des autres mois ne sont jamais réécrites. Les agendas (mensuels et d'abonnement), le manifeste
 * et les pages sont reconstruits à partir de data/, sans relire les anciens fichiers Excel : un mois
 * inchangé redonne exactement les mêmes fichiers.
 */
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as XLSXModule from 'xlsx';
import { monthFromFileName, parseWorkbook } from './parse-planning.js';
import { nameKey } from './names.js';
import { buildCalendar, employeeEvents } from './ics.js';
import { renderIndex, renderUpload } from './site.js';
import { capitalize, formatDateFr, monthLabel } from './util.js';

/** @type {any} */
const XLSX = /** @type {any} */ (XLSXModule).read ? XLSXModule : /** @type {any} */ (XLSXModule).default;

const DEFAULT_SETTINGS = { titre: 'Accueil', lieu: '', siteUrl: '', depot: '', branche: 'main' };
const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
/** Modules du parser réutilisés tels quels par la page d'ajout, dans le navigateur. */
const BROWSER_MODULES = ['parse-planning.js', 'util.js', 'names.js'];

/** Dossier racine du paquet SheetJS installé (celui qui contient son package.json). */
function sheetjsDir() {
  let dir = path.dirname(fileURLToPath(import.meta.resolve('xlsx')));
  while (!existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

/** Formats lus : Excel récent (.xlsx, .xlsm), ancien Excel (.xls), LibreOffice (.ods). */
export const isPlanningFile = (/** @type {string} */ file) => /\.(xlsx|xlsm|xls|ods)$/i.test(file) && !path.basename(file).startsWith('~$');

/** Noms vérifiés lors du dépôt depuis la page d'ajout, à côté du fichier Excel */
export const NAMES_SUFFIX = '.noms.json';
export const namesFileOf = (/** @type {string} */ file) => `${file}${NAMES_SUFFIX}`;
/** Fichier de noms vérifiés → planning concerné (null si ce n'en est pas un) */
const planningOfNamesFile = (/** @type {string} */ file) => (file.endsWith(NAMES_SUFFIX) && isPlanningFile(file.slice(0, -NAMES_SUFFIX.length)) ? file.slice(0, -NAMES_SUFFIX.length) : null);

/** Empreinte d'un fichier, au format du service de dépôt */
export const fingerprint = (/** @type {Buffer} */ bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * Noms vérifiés d'un planning, s'ils existent et concernent bien cette version du fichier.
 * @param {string} abs chemin du fichier Excel
 * @param {Buffer} bytes contenu du fichier Excel
 * @returns {{ names: Record<string, string> | null, warning?: string }}
 */
function reviewedNames(abs, bytes) {
  const file = namesFileOf(abs);
  if (!existsSync(file)) return { names: null };
  let content;
  try {
    content = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    content = null;
  }
  const names = content?.noms;
  if (!names || typeof names !== 'object' || Array.isArray(names) || Object.values(names).some((v) => typeof v !== 'string')) {
    return { names: null, warning: `Le fichier des noms vérifiés (${path.basename(file)}) est illisible : il est ignoré et les noms proches ont été rapprochés automatiquement.` };
  }
  if (typeof content.empreinte === 'string' && content.empreinte !== fingerprint(bytes)) {
    return { names: null, warning: `Les noms vérifiés lors du dépôt concernent une autre version de ce fichier : ils sont ignorés et les noms proches ont été rapprochés automatiquement. Redéposez le fichier depuis la page d’ajout pour vérifier les noms.` };
  }
  return { names };
}

/** Demande de régénération de tous les calendriers, déposée par la page d'ajout */
export const REGENERATION_REQUEST = path.join('demandes', 'regenerer.json');
export const isRegenerationRequest = (/** @type {string} */ file) => /^demandes[\\/]regenerer\.json$/.test(file);

/** Demande de suppression d'un mois déposée dans le dépôt */
export const isDeletionRequest = (/** @type {string} */ file) => /^demandes[\\/]supprimer-\d{4}-\d{2}\.json$/.test(file);
const requestMonth = (/** @type {string} */ file) => /(\d{4}-\d{2})\.json$/.exec(file)?.[1] ?? '';

/** @param {string} root */
export function allDeletionRequests(root) {
  const dir = path.join(root, 'demandes');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((f) => path.join('demandes', f)).filter(isDeletionRequest).sort();
}

/** Erreur de lecture SheetJS → message compréhensible */
function readErrorMessage(/** @type {Error} */ error) {
  if (/password/i.test(error.message)) {
    return 'Le fichier est protégé par un mot de passe : enregistrez-en une copie sans protection (Fichier > Informations > Protéger le classeur), puis déposez cette copie.';
  }
  return `Le fichier n’a pas pu être lu comme un classeur (${error.message}). Ouvrez-le dans Excel, enregistrez-le au format .xlsx, puis déposez-le à nouveau.`;
}

/** @param {string} file @param {any} fallback */
function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** @param {string} file @param {unknown} value */
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** @param {string} root @param {string[]} args */
const git = (root, args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8');

/** @param {string} root @param {string | undefined} sha */
function commitExists(root, sha) {
  if (!sha || /^0+$/.test(sha)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Plannings et demandes de suppression ajoutés, modifiés ou renommés depuis un commit, dans l'ordre chronologique de leur dernier
 * changement : si deux fichiers du même mois arrivent dans la même fournée, le plus récent l'emporte.
 * files = null : point de départ inconnu, tout retraiter.
 * @param {string} root
 * @param {string | undefined} since
 * @returns {{ files: string[] | null, head: string }}
 */
export function pendingPlannings(root, since) {
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  if (!commitExists(root, since)) return { files: null, head };
  const out = git(root, ['-c', 'core.quotepath=false', 'log', '--reverse', '--format=@%H', '--name-only', '--diff-filter=AMR', `${since}..HEAD`, '--', 'plannings', 'demandes']);
  /** @type {Map<string, true>} */
  const order = new Map();
  for (const line of out.split('\n')) {
    const changed = line.trim();
    if (!changed || changed.startsWith('@')) continue;
    // Noms vérifiés modifiés : le planning correspondant est retraité
    const file = planningOfNamesFile(changed) ?? changed;
    order.delete(file);
    order.set(file, true);
  }
  const files = [...order.keys()].filter((f) => isPlanningFile(f) || isDeletionRequest(f) || isRegenerationRequest(f)).filter((f) => existsSync(path.join(root, f)));
  return { files, head };
}

/**
 * Traite tous les plannings en attente depuis le dernier traitement réussi (data/etat.json),
 * puis note le commit traité. Un dépôt dont l'exécution a été annulée ou a échoué avant
 * l'enregistrement est donc rattrapé par l'exécution suivante.
 * @param {{ root: string, fallbackSince?: string, now?: Date }} options
 */
export function runPending(options) {
  const root = path.resolve(options.root);
  const stateFile = path.join(root, 'data', 'etat.json');
  const state = readJson(stateFile, {});
  const since = commitExists(root, state.dernierCommitTraite) ? state.dernierCommitTraite : options.fallbackSince;
  const { files, head } = pendingPlannings(root, since);
  // Point de départ inconnu, ou régénération demandée : tout est retraité
  const report = files === null || files.some(isRegenerationRequest)
    ? runProcess({ root, all: true, now: options.now })
    : runProcess({ root, files, now: options.now });
  writeJson(stateFile, { dernierCommitTraite: head });
  return report;
}

/** @param {string} root */
export function allPlannings(root) {
  const dir = path.join(root, 'plannings');
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter(isPlanningFile).sort().map((f) => path.join('plannings', f));
  // Ordre de dépôt (date du dernier commit) : en cas de doublon de mois, le fichier le plus récent l'emporte
  /** @param {string} f */
  const committedAt = (f) => {
    try {
      return Number(git(root, ['log', '-1', '--format=%ct', '--', f]).trim()) || Infinity;
    } catch {
      return Infinity;
    }
  };
  const times = new Map(files.map((f) => [f, committedAt(f)]));
  return files.sort((a, b) => (times.get(a) ?? 0) - (times.get(b) ?? 0));
}

/**
 * @typedef {import('./parse-planning.js').Issue} Issue
 * @typedef {{ file: string, month: string, start: string, end: string, employees: { name: string, slotCount: number, readNames?: string[] }[], warnings: Issue[], errors: Issue[], reviewed?: boolean }} FileReport
 *   reviewed : noms vérifiés lors du dépôt
 * @typedef {{ month: string, removed: string[] }} Deletion
 * @typedef {{ files: FileReport[], overlaps: { months: string[], days: string[] }[], processedMonths: string[], deleted: Deletion[], failed: boolean, regenerated?: boolean }} Report
 *   regenerated : tout a été retraité (--all ou demande de régénération)
 */

/**
 * @param {{ root: string, files?: string[], all?: boolean, deleteMonths?: string[], now?: Date }} options
 *   files : plannings et demandes de suppression, traités dans cet ordre ; deleteMonths : suppressions directes
 * @returns {Report}
 */
export function runProcess(options) {
  const root = path.resolve(options.root);
  const dataDir = path.join(root, 'data');
  const publicDir = path.join(root, 'public');
  const icsDir = path.join(publicDir, 'ics');
  const settings = { ...DEFAULT_SETTINGS, ...readJson(path.join(root, 'config', 'settings.json'), {}) };
  const aliases = readJson(path.join(root, 'config', 'aliases.json'), {});
  const now = (options.now ?? new Date()).toISOString();

  // Tout retraiter : les plannings, puis les demandes de suppression restées en attente (la suppression l'emporte)
  const files = options.all ? [...allPlannings(root), ...allDeletionRequests(root)] : (options.files ?? []);
  /** @type {Report} */
  const report = { files: [], overlaps: [], processedMonths: [], deleted: [], failed: false, regenerated: Boolean(options.all) };
  // Tout retraiter répond aussi à une éventuelle demande de régénération : elle est retirée
  if (options.all) rmSync(path.join(root, REGENERATION_REQUEST), { force: true });

  /**
   * Supprime un mois : données, et fichiers Excel de ce mois (sauf ceux déposés après la demande, à traiter ensuite).
   * @param {string} month « AAAA-MM »
   * @param {Set<string>} keep fichiers à conserver
   */
  const deleteMonth = (month, keep) => {
    /** @type {string[]} */
    const removed = [];
    const dataFile = path.join(dataDir, `${month}.json`);
    let source = '';
    if (existsSync(dataFile)) {
      try { source = readJson(dataFile, {}).source ?? ''; } catch { /* données illisibles : supprimées quand même */ }
      rmSync(dataFile);
      removed.push(`data/${month}.json`);
    }
    for (const file of allPlannings(root)) {
      if (keep.has(path.normalize(file))) continue;
      if (planningMonthOf(root, file, source) !== month) continue;
      rmSync(path.join(root, file));
      removed.push(file);
      if (existsSync(path.join(root, namesFileOf(file)))) {
        rmSync(path.join(root, namesFileOf(file)));
        removed.push(namesFileOf(file));
      }
    }
    report.deleted.push({ month, removed });
  };


  /** @returns {any[]} données de tous les mois publiés ; un fichier illisible est signalé et ignoré */
  const loadData = () => (existsSync(dataDir) ? readdirSync(dataDir) : [])
    .filter((f) => /^\d{4}-\d{2}\.json$/.test(f))
    .flatMap((f) => {
      try {
        const d = readJson(path.join(dataDir, f), null);
        if (!d?.month || !Array.isArray(d.days) || !Array.isArray(d.employees)) throw new Error('contenu inattendu');
        return [d];
      } catch (error) {
        report.files.push({
          file: `data/${f}`, month: f.slice(0, 7), start: '', end: '', employees: [], warnings: [],
          errors: [{ message: `Données du mois illisibles (${/** @type {Error} */ (error).message}) : retraitez le planning de ce mois.` }],
        });
        return [];
      }
    });

  // Personnes déjà publiées : une faute de frappe sur tout un mois est rattachée à la bonne personne
  /** @type {Map<string, string>} */
  const known = new Map();
  for (const d of loadData()) for (const e of d.employees) known.set(e.key ?? nameKey(e.name), e.name);
  report.files = [];

  // Suppressions demandées directement (--delete)
  for (const month of options.deleteMonths ?? []) {
    if (/^\d{4}-\d{2}$/.test(month)) deleteMonth(month, new Set());
    else report.files.push({ file: month, month: '', start: '', end: '', employees: [], warnings: [], errors: [{ message: `Mois à supprimer invalide « ${month} » : utilisez le format AAAA-MM, par exemple 2026-10.` }] });
  }

  /* 1. Plannings déposés : chaque planning (un par onglet) remplace entièrement son mois */
  for (const [index, file] of files.entries()) {
    if (isRegenerationRequest(path.normalize(file))) {
      rmSync(path.join(root, file), { force: true }); // demande transmise sans --all : rien d'autre à faire
      continue;
    }
    if (isDeletionRequest(path.normalize(file))) {
      const month = requestMonth(file);
      const later = new Set(files.slice(index + 1).map((f) => path.normalize(f)));
      deleteMonth(month, later);
      rmSync(path.join(root, file), { force: true });
      continue;
    }
    let abs = path.resolve(root, file);
    if (!existsSync(abs) && existsSync(path.join(root, 'plannings', file))) abs = path.join(root, 'plannings', file);
    const rel = path.relative(root, abs);
    /** @param {Partial<FileReport>} extra */
    const entryFor = (extra = {}) => {
      /** @type {FileReport} */
      const entry = { file: rel, month: '', start: '', end: '', employees: [], warnings: [], errors: [], ...extra };
      report.files.push(entry);
      return entry;
    };

    if (!existsSync(abs)) {
      entryFor({ errors: [{ message: 'Fichier introuvable dans le dépôt.' }] });
      continue;
    }
    let workbook;
    const bytes = readFileSync(abs);
    try {
      workbook = XLSX.read(bytes, { type: 'buffer', cellNF: true, cellStyles: true });
    } catch (error) {
      entryFor({ errors: [{ message: readErrorMessage(/** @type {Error} */ (error)) }] });
      continue;
    }
    const reviewed = reviewedNames(abs, bytes);
    const { plannings, errors } = parseWorkbook(workbook, {
      source: path.basename(rel),
      aliases,
      knownNames: [...known.entries()].map(([key, name]) => ({ key, name })),
      names: reviewed.names,
      now: options.now,
    });
    if (errors.length) entryFor({ errors });

    for (const parsed of plannings) {
      const entry = entryFor({
        month: parsed.month,
        start: parsed.start,
        end: parsed.end,
        employees: parsed.employees.map((e) => ({ name: e.name, slotCount: e.slotCount, readNames: e.readNames })),
        warnings: [...(reviewed.warning ? [{ message: reviewed.warning }] : []), ...parsed.warnings],
        errors: [...parsed.errors],
        reviewed: reviewed.names !== null,
      });
      if (plannings.length > 1) entry.file = `${rel} (onglet « ${parsed.sheet} »)`;
      if (!parsed.ok) continue;

      const label = monthLabel(parsed.month);
      const dataFile = path.join(dataDir, `${parsed.month}.json`);
      let previous = null;
      try { previous = readJson(dataFile, null); } catch { /* données illisibles : remplacées */ }
      if (previous && previous.source !== parsed.source) {
        entry.warnings.push({ message: `Ce fichier remplace le planning ${label} publié précédemment depuis « ${previous.source} ».` });
      }
      writeJson(dataFile, {
        version: 1,
        month: parsed.month,
        label,
        title: parsed.title,
        source: parsed.source,
        sheet: parsed.sheet,
        processedAt: now,
        start: parsed.start,
        end: parsed.end,
        days: parsed.days,
        employees: parsed.employees.map(({ name, key, slug, slotCount, days }) => ({ name, key, slug, slotCount, days })),
        warnings: parsed.warnings,
      });
      for (const e of parsed.employees) known.set(e.key, e.name);
      report.processedMonths.push(parsed.month);
    }
  }

  /* 2. Données de tous les mois, dans l'ordre de traitement */
  const all = loadData().sort((a, b) => a.processedAt.localeCompare(b.processedAt) || a.month.localeCompare(b.month));

  /* 3. Agendas mensuels, régénérés depuis data/ : identiques octet pour octet pour les mois inchangés,
        et reconstitués s'ils ont été effacés par erreur */
  mkdirSync(icsDir, { recursive: true });
  const months = new Set(all.map((d) => d.month));
  for (const entry of readdirSync(icsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name) && !months.has(entry.name)) rmSync(path.join(icsDir, entry.name), { recursive: true, force: true });
  }
  /* Qui travaille quand, tous mois confondus (le dernier planning traité fait foi pour un jour commun) :
     sert à indiquer dans chaque créneau les collègues qui passent avant, en même temps et après */
  /** @type {Map<string, number>} */
  const dayOwner = new Map();
  all.forEach((d, index) => { for (const day of d.days) dayOwner.set(day, index); });
  /** @type {import('./ics.js').Roster} */
  const roster = new Map();
  all.forEach((d, index) => {
    for (const employee of d.employees) {
      for (const [date, day] of Object.entries(employee.days)) {
        if (dayOwner.get(date) !== index) continue;
        for (const slot of day.slots) roster.set(date, [...(roster.get(date) ?? []), { slug: employee.slug, name: employee.name, slot }]);
      }
    }
  });

  for (const d of all) {
    const monthDir = path.join(icsDir, d.month);
    rmSync(monthDir, { recursive: true, force: true });
    mkdirSync(monthDir, { recursive: true });
    for (const employee of d.employees) {
      if (!employee.slotCount) continue;
      const events = employeeEvents(employee, { title: settings.titre, location: settings.lieu, source: d.source, stamp: d.processedAt, roster });
      writeFileSync(
        path.join(monthDir, `${employee.slug}.ics`),
        buildCalendar({ name: `${settings.titre} – ${employee.name} – ${capitalize(d.label ?? monthLabel(d.month))}`, events, color: settings.couleur }),
      );
    }
  }

  // Chevauchements (anormaux : les plannings sont découpés en semaines complètes)
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const shared = all[i].days.filter((/** @type {string} */ d) => all[j].days.includes(d));
      if (shared.length) report.overlaps.push({ months: [all[i].month, all[j].month].sort(), days: shared });
    }
  }

  /* 3. Fichiers d'abonnement : tous les mois, le dernier planning traité décide d'un jour commun (dayOwner) */

  /** @type {Map<string, { name: string, events: import('./ics.js').CalendarEvent[] }>} */
  const people = new Map();
  all.forEach((d, index) => {
    for (const employee of d.employees) {
      const owned = Object.fromEntries(Object.entries(employee.days).filter(([day]) => dayOwner.get(day) === index));
      const person = people.get(employee.slug) ?? { name: employee.name, events: [] };
      person.name = employee.name;
      person.events.push(...employeeEvents(
        { slug: employee.slug, days: owned },
        { title: settings.titre, location: settings.lieu, source: d.source, stamp: d.processedAt, roster },
      ));
      people.set(employee.slug, person);
    }
  });

  mkdirSync(icsDir, { recursive: true });
  for (const f of readdirSync(icsDir)) if (f.endsWith('.ics')) rmSync(path.join(icsDir, f));
  /** @type {import('./site.js').ManifestSubscription[]} */
  const subscriptions = [];
  for (const [slug, person] of [...people.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name, 'fr'))) {
    if (!person.events.length) continue;
    writeFileSync(path.join(icsDir, `${slug}.ics`), buildCalendar({ name: `${settings.titre} – ${person.name}`, events: person.events, subscription: true, color: settings.couleur }));
    subscriptions.push({ name: person.name, slug, file: `ics/${slug}.ics`, slotCount: person.events.length });
  }

  /* 4. Fichiers Excel d'origine, copiés dans le site pour être téléchargés (un par mois, nom stable) */
  const excelDir = path.join(publicDir, 'excel');
  rmSync(excelDir, { recursive: true, force: true });
  mkdirSync(excelDir, { recursive: true });
  /** @type {Map<string, { file: string, name: string }>} */
  const excels = new Map();
  for (const d of all) {
    const source = typeof d.source === 'string' ? path.basename(d.source) : '';
    const abs = source ? path.join(root, 'plannings', source) : '';
    if (!abs || !existsSync(abs)) continue;
    const ext = path.extname(source).toLowerCase() || '.xlsx';
    copyFileSync(abs, path.join(excelDir, `${d.month}${ext}`));
    excels.set(d.month, { file: `excel/${d.month}${ext}`, name: source });
  }

  /* 5. Manifeste et page */
  /** @type {import('./site.js').Manifest} */
  const manifest = {
    updatedAt: all.reduce((max, d) => (d.processedAt > max ? d.processedAt : max), ''),
    months: [...all].sort((a, b) => b.month.localeCompare(a.month)).map((d) => ({
      month: d.month,
      label: d.label,
      title: d.title,
      source: d.source,
      processedAt: d.processedAt,
      start: d.start,
      end: d.end,
      dayCount: d.days.length,
      slotCount: d.employees.reduce((/** @type {number} */ n, /** @type {any} */ e) => n + e.slotCount, 0),
      excel: excels.get(d.month)?.file ?? null,
      excelName: excels.get(d.month)?.name ?? null,
      employees: d.employees.map((/** @type {any} */ e) => ({
        name: e.name, slug: e.slug, slotCount: e.slotCount, file: e.slotCount ? `ics/${d.month}/${e.slug}.ics` : null,
      })),
    })),
    subscriptions,
  };
  writeJson(path.join(publicDir, 'manifest.json'), manifest);
  writeFileSync(path.join(publicDir, 'index.html'), renderIndex(manifest, settings));
  writeFileSync(path.join(publicDir, 'ajouter.html'), renderUpload(manifest, settings, aliases));
  const assetsDir = path.join(publicDir, 'assets');
  for (const dir of ['lib', 'vendor']) mkdirSync(path.join(assetsDir, dir), { recursive: true });
  for (const asset of ['styles.css', 'app.js', 'upload.js']) copyFileSync(path.join(root, 'site', asset), path.join(assetsDir, asset));
  for (const mod of BROWSER_MODULES) copyFileSync(path.join(SRC_DIR, mod), path.join(assetsDir, 'lib', mod));
  copyFileSync(path.join(sheetjsDir(), 'xlsx.mjs'), path.join(assetsDir, 'vendor', 'xlsx.js'));
  const license = path.join(sheetjsDir(), 'LICENSE');
  if (existsSync(license)) copyFileSync(license, path.join(assetsDir, 'vendor', 'LICENSE-sheetjs.txt'));
  writeFileSync(path.join(publicDir, 'robots.txt'), 'User-agent: *\nDisallow: /\n');

  report.failed = report.files.some((f) => f.errors.length > 0);
  return report;
}

/**
 * Mois (« AAAA-MM ») d'un fichier de planning : d'après son nom ; si le nom n'a pas d'année, d'après les données
 * publiées (fichier source du mois) ou, à défaut, en lisant le fichier.
 * @param {string} root
 * @param {string} file chemin relatif (plannings/…)
 * @param {string} knownSource nom du fichier source enregistré pour le mois concerné
 */
function planningMonthOf(root, file, knownSource) {
  const fromName = monthFromFileName(path.basename(file));
  if ('error' in fromName) return null;
  const mm = String(fromName.month).padStart(2, '0');
  if (fromName.year) return `${fromName.year}-${mm}`;
  if (knownSource && path.basename(file) === knownSource && existsSync(path.join(root, 'data'))) {
    const data = readdirSync(path.join(root, 'data')).filter((f) => f.endsWith(`-${mm}.json`));
    for (const f of data) {
      try { if (readJson(path.join(root, 'data', f), {}).source === knownSource) return f.slice(0, 7); } catch { /* ignoré */ }
    }
  }
  try {
    const workbook = XLSX.read(readFileSync(path.join(root, file)), { type: 'buffer', cellNF: true, cellStyles: true });
    return parseWorkbook(workbook, { source: path.basename(file) }).plannings[0]?.month || null;
  } catch {
    return null;
  }
}

/**
 * Résumé lisible (Markdown) pour le résumé d'exécution de l'Action.
 * @param {Report} report
 */
export function formatReport(report) {
  const out = [];
  if (report.regenerated) {
    out.push('## 🔄 Tous les calendriers ont été régénérés', '', 'Chaque planning du dossier `plannings/` a été relu, avec ses noms vérifiés s’il en a.', '');
  }
  for (const d of report.deleted ?? []) {
    out.push(`## 🗑️ ${monthLabel(d.month)} : supprimé`, '');
    out.push(d.removed.length
      ? `Retiré : ${d.removed.map((f) => `\`${f}\``).join(', ')}. Les agendas du mois et ses jours dans les abonnements ont été retirés du site.`
      : 'Rien à supprimer : ce mois n’était pas publié.', '');
  }
  if (!report.files.length && !(report.deleted ?? []).length) {
    out.push('## Aucun planning à traiter', '', 'La page et les abonnements ont été régénérés à partir des plannings déjà publiés.');
  }
  for (const f of report.files) {
    const ok = f.errors.length === 0;
    out.push(`## ${ok ? '✅' : '❌'} ${path.basename(f.file)}${f.month ? ` : ${monthLabel(f.month)}` : ''}`, '');
    if (f.start) out.push(`Période : du ${formatDateFr(f.start)} au ${formatDateFr(f.end)}.`, '');
    if (f.reviewed) out.push('Noms vérifiés lors du dépôt depuis la page d’ajout : appliqués tels quels.', '');
    if (ok && f.employees.length) {
      /** @param {{ name: string, readNames?: string[] }} e */
      const read = (e) => {
        const others = (e.readNames ?? []).filter((n) => n !== e.name);
        return others.length ? ` (écrit ${others.map((n) => `« ${n} »`).join(', ')} dans le fichier)` : '';
      };
      out.push('| Nom | Créneaux |', '| --- | ---: |', ...f.employees.map((e) => `| ${e.name}${read(e)} | ${e.slotCount} |`), '');
    }
    if (f.errors.length) {
      out.push('**Erreurs : ce planning n’a pas été publié.**', '', ...f.errors.map((e) => `- ${e.cell ? `\`${e.cell}\` ` : ''}${e.message}`), '');
    }
    if (f.warnings.length) {
      out.push('**Avertissements**', '', ...f.warnings.map((e) => `- ${e.cell ? `\`${e.cell}\` ` : ''}${e.message}`), '');
    }
  }
  if (report.overlaps.length) {
    out.push('## ⚠️ Jours présents dans deux plannings', '');
    for (const o of report.overlaps) {
      out.push(`- ${o.months.map(monthLabel).join(' et ')} : ${o.days.map((d) => formatDateFr(d, { weekday: false })).join(', ')}. Pour l’abonnement, le planning déposé en dernier fait foi.`);
    }
    out.push('');
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* Ligne de commande                                                   */
/* ------------------------------------------------------------------ */

function main() {
  const args = process.argv.slice(2);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  /** @type {string[]} */
  const files = [];
  let all = false;
  let siteOnly = false;
  /** @type {string | null} */
  let pending = null;
  /** @type {string[]} */
  const deleteMonths = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') all = true;
    else if (arg === '--site-only') siteOnly = true;
    else if (arg === '--file') { if (args[i + 1]) files.push(args[++i]); }
    else if (arg === '--pending') pending = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : '';
    else if (arg === '--delete') { if (args[i + 1]) deleteMonths.push(args[++i].trim()); }
    else {
      console.error(`Option inconnue : ${arg}`);
      process.exit(2);
    }
  }
  let report;
  if (pending !== null) report = runPending({ root, fallbackSince: pending });
  else if (deleteMonths.length) report = runProcess({ root, files: [], deleteMonths });
  else if (siteOnly) report = runProcess({ root, files: [] });
  else {
    report = runProcess({ root, files, all });
    if (all) writeJson(path.join(root, 'data', 'etat.json'), { dernierCommitTraite: git(root, ['rev-parse', 'HEAD']).trim() });
  }
  const summary = formatReport(report);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `months=${report.processedMonths.join(', ')}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `deleted=${report.deleted.map((d) => d.month).join(', ')}\n`);
  }
  for (const f of report.files) {
    for (const e of f.errors) console.log(`::error title=${path.basename(f.file)}::${e.cell ? `${e.cell} : ` : ''}${e.message}`);
    for (const w of f.warnings) console.log(`::warning title=${path.basename(f.file)}::${w.cell ? `${w.cell} : ` : ''}${w.message}`);
  }
  if (report.failed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
