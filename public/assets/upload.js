// Page « Ajouter un planning ».
// 1. Chaque fichier est lu dans le navigateur avec le même lecteur que la publication (tous ses onglets),
//    pour signaler les erreurs avant l'envoi.
// 2. Les fichiers valides sont envoyés un par un au service de dépôt (fonction Netlify) avec le mot de passe ;
//    le service garde la clé GitHub et les enregistre dans plannings/.
// 3. La page suit la publication déclenchée par le dernier envoi : elle traite tous les fichiers en attente.
// 4. La suppression d'un mois dépose une demande via le service ; la publication retire ensuite le fichier Excel,
//    les données et les agendas du mois.
// 5. « Régénérer les calendriers » dépose de même une demande : la publication relit alors tous les plannings.

const root = document.querySelector('[data-upload]');
const SERVICE = root.dataset.service;
const REPO = root.dataset.repo;
const PUBLISHED = new Set(JSON.parse(root.dataset.published || '[]'));
const ALIASES = JSON.parse(root.dataset.aliases || '{}');
const PASSWORD_KEY = 'planning-accueil:mot-de-passe';
const POLL_MS = Number(root.dataset.pollMs) || 5000;
const FOLLOW_LIMIT_MS = 8 * 60 * 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const EXTENSION_RE = /\.(xlsx|xlsm|xls|ods)$/i;
const SERVICE_PROBLEMS = ['cle-github', 'droits-github', 'configuration'];

const $ = (selector) => root.querySelector(selector);
const stepPassword = $('#etape-cle');
const stepFile = $('#etape-fichier');
const passwordForm = $('[data-token-form]');
const passwordError = $('[data-token-error]');
const fileInput = $('[data-file]');
const dropzone = $('[data-dropzone]');
const preview = $('[data-preview]');
const publishRow = $('[data-publish-row]');
const publishButton = $('[data-publish]');
const statusBox = $('[data-status]');
const passwordInfo = $('[data-token-info]');
const stepDelete = $('#etape-suppression');
const deleteList = $('[data-delete-list]');
const deleteEmpty = $('[data-delete-empty]');
const deleteStatus = $('[data-delete-status]');
const stepRegenerate = $('#etape-regeneration');
const regenerateButton = $('[data-regenerate]');
const regenerateStatus = $('[data-regenerate-status]');

/* ------------------------------------------------------------------ */
/* Outils                                                              */
/* ------------------------------------------------------------------ */

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Raison exacte renvoyée par GitHub, pour la personne qui gère l'outil */
const technicalDetail = (detail) => (detail ? el('span', { class: 'technical' }, `Détail technique : ${detail}`) : '');
const ofMonth = (label) => (/^[ao]/.test(label) ? `d’${label}` : `de ${label}`);
const link = (href, text) => el('a', { href, rel: 'noopener' }, text);
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

/** fetch avec délai maximal (les anciens navigateurs sans AbortSignal.timeout attendent sans limite) */
function fetchWithin(url, options, ms) {
  const signal = typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(ms) : undefined;
  return fetch(url, { ...options, ...(signal ? { signal } : {}) });
}

function setStatusOf(box, kind, ...content) {
  box.className = `status${kind ? ` notice notice--${kind}` : ''}`;
  box.replaceChildren(...content);
}
const setStatus = (kind, ...content) => setStatusOf(statusBox, kind, ...content);

/* ------------------------------------------------------------------ */
/* Mot de passe                                                        */
/* ------------------------------------------------------------------ */

function storedPassword() {
  try {
    localStorage.removeItem('planning-accueil:cle-github'); // ancienne version de la page
    return sessionStorage.getItem(PASSWORD_KEY) || localStorage.getItem(PASSWORD_KEY) || '';
  } catch {
    return '';
  }
}

function storePassword(value, remember) {
  try {
    (remember ? localStorage : sessionStorage).setItem(PASSWORD_KEY, value);
  } catch { /* stockage indisponible (navigation privée) : le mot de passe reste en mémoire pour cette page */ }
}

function forgetPassword() {
  try {
    localStorage.removeItem(PASSWORD_KEY);
    sessionStorage.removeItem(PASSWORD_KEY);
  } catch { /* rien à faire */ }
}

let password = storedPassword();

/**
 * Appel au service de dépôt. Rejette si le service est injoignable ou ne répond pas à temps.
 * @returns {Promise<{ ok: boolean, status: number, data: any }>}
 */
async function service(route, payload = {}, timeoutMs = 20000) {
  const response = await fetchWithin(`${SERVICE}/api/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ motDePasse: password, ...payload }),
  }, timeoutMs);
  let data = {};
  try { data = await response.json(); } catch { /* réponse sans JSON */ }
  return { ok: response.ok, status: response.status, data };
}

const UNREACHABLE = 'Le service de dépôt ne répond pas. Vérifiez la connexion internet, puis réessayez.';

function showStep() {
  stepPassword.hidden = Boolean(password);
  stepFile.hidden = !password;
  stepDelete.hidden = !password;
  stepRegenerate.hidden = !password;
  passwordInfo.hidden = !password;
}

function askPassword(message) {
  const input = passwordForm.elements.cle;
  passwordError.textContent = message;
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  input.focus();
}

let checking = false;
passwordForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (checking) return;
  const input = passwordForm.elements.cle;
  const value = input.value.trim();
  askPassword('');
  if (!value) {
    askPassword('Saisissez le mot de passe de dépôt.');
    return;
  }
  checking = true;
  password = value;
  let result;
  try {
    result = await service('verifier');
  } catch {
    result = null;
  } finally {
    checking = false;
  }
  if (!result) {
    password = '';
    askPassword(UNREACHABLE);
    return;
  }
  if (!result.ok) {
    password = '';
    askPassword(result.status === 429
      ? 'Trop d’essais en peu de temps : patientez une minute, puis réessayez.'
      : result.data.message || `Le service de dépôt a renvoyé une erreur (${result.status}).`);
    return;
  }
  storePassword(value, passwordForm.elements.memoriser.checked);
  input.value = '';
  passwordError.textContent = '';
  showStep();
  fileInput.focus();
});

$('[data-forget]').addEventListener('click', () => {
  forgetPassword();
  password = '';
  resetFiles();
  showStep();
  passwordForm.elements.cle.focus();
});

/* ------------------------------------------------------------------ */
/* Lecture et vérification des fichiers                                */
/* ------------------------------------------------------------------ */

let libs;
async function loadLibs() {
  if (!libs) {
    const [xlsx, parser, util, names] = await Promise.all([
      import('./vendor/xlsx.js'),
      import('./lib/parse-planning.js'),
      import('./lib/util.js'),
      import('./lib/names.js'),
    ]);
    libs = { XLSX: xlsx.read ? xlsx : xlsx.default, ...parser, ...util, ...names };
  }
  return libs;
}

/** Personnes des mois déjà publiés, du plus récent au plus ancien : intégrées à la page, puis actualisées */
let knownList = JSON.parse(root.dataset.known || '[]');
const manifestReady = fetchWithin('manifest.json', { cache: 'no-store' }, 10000)
  .then((r) => (r.ok ? r.json() : null))
  .then((manifest) => {
    if (!manifest) return;
    for (const m of manifest.months ?? []) PUBLISHED.add(m.month);
    renderDeleteList(manifest.months ?? []);
    knownList = (manifest.months ?? []).flatMap((m) => (m.employees ?? []).map((e) => e.name));
  })
  .catch(() => { /* manifeste indisponible : la liste intégrée à la page suffit */ });

/** Une personne par clé ; le nom du mois le plus récent l'emporte */
function knownNamesOf(lib) {
  const byKey = new Map();
  for (const name of [...knownList].reverse()) byKey.set(lib.nameKey(name), name);
  return [...byKey].map(([key, name]) => ({ key, name }));
}

/**
 * @typedef {{ type: 'file', item: Item, key: string } | { type: 'known', key: string, name: string }} Link
 * @typedef {{ id: string, key: string, name: string, slotCount: number, dates: string[], input: string, link: Link | null, els: any }} NameRow
 *   name : nom tel que lu ; input : nom publié saisi ; link : même personne qu'un autre nom
 * @typedef {{ id: string, key: string, target: Link, decision: '' | 'meme' | 'autre', els: any }} Suggestion
 * @typedef {{
 *   index: number, uid: string, file: File, buffer: ArrayBuffer | null, workbook: any, raw: any, plannings: any[],
 *   errors: string[], card: HTMLElement, line: HTMLElement, rows: NameRow[], suggestions: Suggestion[], els: any
 * }} Item
 * @type {Item[]}
 */
let items = [];
/** Envoi en cours : on ne change pas de fichiers au milieu */
let busy = false;
/** Incrémenté à chaque nouvelle sélection : le suivi d'une publication précédente s'arrête alors */
let generation = 0;
let known = [];
let uidCounter = 0;
const uid = () => `v${(uidCounter += 1)}`;

function resetFiles() {
  generation += 1;
  items = [];
  fileInput.value = '';
  preview.hidden = true;
  preview.replaceChildren();
  publishRow.hidden = true;
  publishButton.disabled = false;
  setStatus('');
}

function issueList(title, issues, kind) {
  return el('div', { class: `notice notice--${kind}` },
    el('p', { class: 'notice__title' }, title),
    el('ul', {}, ...issues.map((issue) => el('li', {}, issue.cell ? `Case ${issue.cell} : ${issue.message}` : issue.message))));
}

/** Lit un fichier : le planning est lu sans aucun rapprochement de noms, pour les montrer tous */
async function readItem(file, lib, index) {
  /** @type {Item} */
  const item = {
    index, uid: uid(), file, buffer: null, workbook: null, raw: null, plannings: [], errors: [],
    card: el('section', { class: 'file-card' }), line: el('p', { class: 'file-card__status' }), rows: [], suggestions: [], els: {},
  };
  if (!EXTENSION_RE.test(file.name)) {
    item.errors.push('Ce n’est pas un fichier Excel ou LibreOffice (.xlsx, .xls, .ods). Dans Excel : Fichier > Enregistrer sous > Classeur Excel.');
  } else if (file.size > MAX_BYTES) {
    item.errors.push('Le fichier dépasse 4 Mo : ce n’est sans doute pas un planning.');
  } else if (file.size === 0) {
    item.errors.push('Le fichier est vide.');
  } else {
    try {
      item.buffer = await file.arrayBuffer();
      item.workbook = lib.XLSX.read(item.buffer, { type: 'array', cellNF: true, cellStyles: true });
      const { plannings, errors } = lib.parseWorkbook(item.workbook, { source: file.name, aliases: {}, knownNames: known, names: {} });
      item.raw = plannings[0] ?? null;
      item.plannings = plannings;
      item.errors.push(...errors.map((e) => e.message));
    } catch (error) {
      item.errors.push(/password/i.test(String(error?.message))
        ? 'Le fichier est protégé par un mot de passe : enregistrez-en une copie sans protection, puis choisissez cette copie.'
        : 'Ce fichier n’a pas pu être lu. Ouvrez-le dans Excel, enregistrez-le au format .xlsx, puis choisissez-le à nouveau.');
    }
  }
  if (item.raw?.ok) {
    // Nom publié proposé : celui du fichier, ou la correspondance de config/aliases.json
    const aliasOf = new Map(Object.entries(ALIASES).filter(([from]) => !from.startsWith('_')).map(([from, to]) => [lib.nameKey(from), lib.displayName(String(to))]));
    item.rows = item.raw.employees.map((e) => ({
      id: uid(), key: e.key, name: e.name, slotCount: e.slotCount, dates: Object.keys(e.days), input: aliasOf.get(e.key) ?? e.name, link: null, els: {},
    }));
  }
  return item;
}

/** Fichier lisible, dont les noms sont à vérifier avant l'envoi */
const readable = (item) => Boolean(item.buffer && !item.errors.length && item.raw?.ok);

/* ------------------------------------------------------------------ */
/* Vérification des noms                                               */
/* ------------------------------------------------------------------ */

const cleanInput = (value) => String(value ?? '').replace(/[​-‍⁠﻿]/g, '').replace(/\s+/g, ' ').trim();
const rowOf = (item, key) => item.rows.find((r) => r.key === key);
/** Guillemets français avec espaces insécables : « Sylvain » ne se coupe jamais en fin de ligne */
const quote = (text) => `«\u00a0${text}\u00a0»`;
const andList = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} et ${parts.at(-1)}` : parts[0] ?? '');

/** Nom publié d'une ligne, en suivant les « même personne que » */
function finalOf(item, row, seen = new Set()) {
  if (!seen.has(row) && row.link) {
    seen.add(row);
    if (row.link.type === 'known') return row.link.name;
    const target = rowOf(row.link.item, row.link.key);
    if (target) return finalOf(row.link.item, target, seen);
  }
  return cleanInput(row.input);
}

const finalKey = (item, row) => libs.nameKey(finalOf(item, row));
const validName = (name) => libs.looksLikeName(name) && !['JOURS', 'JOUR', 'NOM', 'NOMS', 'TOTAL'].includes(libs.nameKey(name));

/** La ligne `from` mène-t-elle (par ses « même personne que ») à la ligne `to` ? */
function leadsTo(fromItem, from, to, seen = new Set()) {
  if (from === to) return true;
  if (seen.has(from) || from.link?.type !== 'file') return false;
  seen.add(from);
  const next = rowOf(from.link.item, from.link.key);
  return Boolean(next) && leadsTo(from.link.item, next, to, seen);
}

/** Table « nom lu → nom publié » envoyée avec le fichier (noms invalides exclus : l'envoi est alors bloqué) */
function namesMap(item) {
  return Object.fromEntries(item.rows.map((row) => [row.name, finalOf(item, row)]).filter(([, name]) => validName(name)));
}

const encodeLink = (link) => (!link ? '' : link.type === 'known' ? `k:${link.key}` : `f:${link.item.index}:${link.key}`);
function decodeLink(value) {
  if (value.startsWith('k:')) {
    const k = known.find((n) => n.key === value.slice(2));
    return k ? { type: 'known', key: k.key, name: k.name } : null;
  }
  const m = /^f:(\d+):(.+)$/.exec(value);
  const item = m ? items[Number(m[1])] : null;
  return item && rowOf(item, m[2]) ? { type: 'file', item, key: m[2] } : null;
}

/** Période d'une personne si elle ne couvre pas tout le planning : « du 23 au 29 novembre » */
function periodOf(row, planning) {
  if (!row.dates.length || row.dates.length >= planning.days.length) return '';
  const sorted = [...row.dates].sort();
  const ranges = [];
  for (const d of sorted) {
    const last = ranges.at(-1);
    if (last && libs.addDays(last[1], 1) === d) last[1] = d;
    else ranges.push([d, d]);
  }
  const day = (iso) => libs.formatDateFr(iso, { weekday: false, year: false });
  return ranges.map(([a, b]) => (a === b ? `le ${day(a)}` : a.slice(0, 7) === b.slice(0, 7) ? `du ${day(a).split(' ')[0]} au ${day(b)}` : `du ${day(a)} au ${day(b)}`)).join(', ');
}

function buildSuggestion(item, suggestion) {
  const row = rowOf(item, suggestion.key);
  const name = `${suggestion.id}-choix`;
  const targetName = el('span', {});
  const where = suggestion.target.type === 'known'
    ? `${quote(row.name)} n’apparaît pas dans les plannings déjà publiés, mais ${quote(suggestion.target.name)} oui.`
    : suggestion.target.item === item
      ? `${quote(row.name)} ressemble à ${quote(rowOf(item, suggestion.target.key).name)}, aussi présent dans ce fichier.`
      : `${quote(row.name)} ressemble à ${quote(rowOf(suggestion.target.item, suggestion.target.key).name)}, présent dans « ${suggestion.target.item.file.name} ».`;
  const same = el('input', { type: 'radio', name, value: 'meme' });
  const other = el('input', { type: 'radio', name, value: 'autre' });
  const fieldset = el('fieldset', { class: 'choice' },
    el('legend', {}, where),
    el('span', { class: 'choice__options' },
      el('label', {}, same, el('span', {}, 'Même personne, publiée sous ', targetName)),
      el('label', {}, other, el('span', {}, 'Deux personnes différentes'))));
  suggestion.els = { fieldset, same, other, targetName };
  fieldset.addEventListener('change', (event) => {
    const value = event.target.value;
    for (const [where, s] of [[item, suggestion], ...twinsOf(suggestion).map((t) => [t.item, t.s])]) {
      const doubt = rowOf(where, s.key);
      if (value === 'meme') {
        if (finalKey(where, doubt) !== targetKeyOf(s)) doubt.link = s.target;
      } else {
        separate(where, doubt, s);
      }
      s.decision = value;
    }
    refreshAll();
  });
  return fieldset;
}

function targetKeyOf(suggestion) {
  const t = suggestion.target;
  if (t.type === 'known') return t.key;
  return finalKey(t.item, rowOf(t.item, t.key));
}

/** « Deux personnes différentes » : défait ce qui les réunit */
function separate(item, row, suggestion) {
  const t = suggestion.target;
  const targetRow = t.type === 'file' ? rowOf(t.item, t.key) : null;
  if (finalKey(item, row) !== targetKeyOf(suggestion)) return;
  if (row.link) row.link = null;
  if (finalKey(item, row) === targetKeyOf(suggestion) && targetRow?.link) targetRow.link = null;
  if (finalKey(item, row) === targetKeyOf(suggestion)) row.input = row.name;
  if (finalKey(item, row) === targetKeyOf(suggestion) && targetRow) targetRow.input = targetRow.name;
}

function buildRow(item, row) {
  const ids = { input: `${row.id}-nom`, select: `${row.id}-lien`, state: `${row.id}-etat` };
  const planning = item.raw;
  const period = periodOf(row, planning);
  const count = row.slotCount ? plural(row.slotCount, 'créneau', 'créneaux') : 'aucun créneau';
  const input = el('input', {
    id: ids.input, type: 'text', value: row.input, autocomplete: 'off', autocapitalize: 'words', spellcheck: 'false', maxlength: '40', 'aria-describedby': ids.state,
  });
  const linked = el('p', { class: 'name-row__linked', hidden: '' });
  const select = el('select', { id: ids.select, 'aria-describedby': ids.state });
  const state = el('p', { class: 'name-row__state', id: ids.state });
  const li = el('li', { class: 'name-row' },
    el('p', { class: 'name-row__read' },
      el('span', { class: 'name-row__name' }, row.name),
      el('span', { class: 'name-row__meta' }, period ? `${count}, ${period}` : count)),
    el('span', { class: 'name-row__field' }, el('label', { for: ids.input }, 'Nom publié', el('span', { class: 'visually-hidden' }, ` pour ${quote(row.name)}`)), input, linked),
    el('span', { class: 'name-row__field' }, el('label', { for: ids.select }, 'Même personne que', el('span', { class: 'visually-hidden' }, ` (${row.name})`)), select),
    state);
  row.els = { li, input, linked, select, state };
  input.addEventListener('input', () => {
    row.input = input.value;
    refreshAll({ typing: true });
  });
  input.addEventListener('change', () => refreshAll());
  select.addEventListener('change', () => {
    row.link = decodeLink(select.value);
    refreshAll();
  });
  return li;
}

function buildReview(item) {
  const title = el('h5', { class: 'names__title', id: `${item.uid}-noms` }, `Noms trouvés dans le fichier : ${item.rows.length}`);
  const section = el('section', { class: 'names', 'aria-labelledby': title.id },
    title,
    el('p', { class: 'names__intro' }, 'Chaque nom publié a son propre agenda. Corrigez un nom mal écrit, ou indiquez qu’il désigne la même personne qu’un autre.'));
  if (item.suggestions.length) {
    const check = el('div', { class: 'names__check', tabindex: '-1' },
      el('p', { class: 'names__check-title' }, item.suggestions.length > 1
        ? `${item.suggestions.length} noms ressemblent à d’autres noms : pour chacun, indiquez s’il s’agit de la même personne.`
        : 'Un nom ressemble à un autre : indiquez s’il s’agit de la même personne.'),
      ...item.suggestions.map((s) => buildSuggestion(item, s)));
    item.els.check = check;
    section.append(check);
  }
  section.append(el('ul', { class: 'names__list', role: 'list' }, ...item.rows.map((row) => buildRow(item, row))));
  item.els.result = el('div', { class: 'names__result', 'aria-live': 'polite' });
  section.append(item.els.result);
  return section;
}

/**
 * Choix proposés dans « Même personne que », construits une fois. Ils ne sont ensuite qu'activés ou désactivés :
 * reconstruire les options d'une liste fait défiler la page dans Chrome (et peut faire manquer un clic).
 */
function linkOptions(item, row) {
  const options = [el('option', { value: '' }, 'aucun autre nom')];
  const here = item.rows.filter((r) => r !== row);
  if (here.length) options.push(el('optgroup', { label: 'Dans ce fichier' }, ...here.map((r) => el('option', { value: encodeLink({ type: 'file', item, key: r.key }) }, r.name))));
  for (const other of items) {
    if (other === item || !readable(other)) continue;
    const label = other.raw?.month ? `Planning ${ofMonth(libs.monthLabel(other.raw.month))}` : other.file.name;
    if (other.rows.length) options.push(el('optgroup', { label }, ...other.rows.map((r) => el('option', { value: encodeLink({ type: 'file', item: other, key: r.key }) }, r.name))));
  }
  const inFile = new Set(item.rows.map((r) => r.key));
  const previous = known.filter((k) => !inFile.has(k.key)).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  if (previous.length) options.push(el('optgroup', { label: 'Plannings déjà publiés' }, ...previous.map((k) => el('option', { value: `k:${k.key}` }, k.name))));
  return options;
}

let parseTimer = 0;

/** Met à jour toutes les vérifications de noms ; typing : relecture du planning différée */
/**
 * Écritures sans effet évitées : dans Chrome, réécrire un texte près du champ qui vient de perdre le focus fait
 * défiler la page entre l'appui et le relâchement du doigt, et le bouton « Publier » ne reçoit pas le clic.
 */
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const setClass = (node, className) => { if (node.className !== className) node.className = className; };

/** Message « Avant de publier… » affiché : effacé dès que l'on modifie un nom */
let problemShown = false;

function refreshAll({ typing = false } = {}) {
  if (!libs) return;
  if (problemShown) {
    problemShown = false;
    setStatus('');
  }
  const knownKeys = new Set(known.map((k) => k.key));
  for (const item of items.filter(readable)) {
    // Personnes réunies : même nom publié
    const groups = new Map();
    for (const row of item.rows) {
      const key = finalKey(item, row);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const row of item.rows) {
      const { input, linked, select, state } = row.els;
      const final = finalOf(item, row);
      const valid = validName(final);
      if (input.hidden !== Boolean(row.link)) input.hidden = Boolean(row.link);
      if (linked.hidden !== !row.link) linked.hidden = !row.link;
      if (row.link) setText(linked, `Publié sous ${quote(final)}`);
      if (!select.options.length) select.append(...linkOptions(item, row));
      // Un nom ne peut pas mener à lui-même : les choix qui créeraient une boucle sont désactivés
      for (const option of select.options) {
        const target = option.value.startsWith('f:') ? decodeLink(option.value) : null;
        const loop = Boolean(target) && leadsTo(target.item, rowOf(target.item, target.key), row);
        if (option.disabled !== loop) option.disabled = loop;
      }
      const wanted = encodeLink(row.link);
      if (select.value !== wanted) select.value = wanted;
      if (select.value !== wanted) row.link = null; // cible disparue
      if (!row.link && input.value !== row.input && document.activeElement !== input) input.value = row.input;
      if (valid && input.hasAttribute('aria-invalid')) input.removeAttribute('aria-invalid');
      if (!valid && !input.hasAttribute('aria-invalid')) input.setAttribute('aria-invalid', 'true');

      const mates = (groups.get(libs.nameKey(final)) ?? []).filter((r) => r !== row).map((r) => quote(r.name));
      if (!valid) {
        setClass(state, 'name-row__state name-row__state--error');
        setText(state, final ? 'Nom invalide : lettres, espaces, tirets, apostrophes et points seulement.' : 'Saisissez le nom à publier.');
      } else if (mates.length) {
        setClass(state, 'name-row__state name-row__state--merged');
        setText(state, `Réuni avec ${andList(mates)} : un seul agenda, ${quote(final)}.`);
      } else if (knownKeys.has(libs.nameKey(final))) {
        setClass(state, 'name-row__state');
        setText(state, `Déjà publié les mois précédents : même agenda que ${quote(known.find((k) => k.key === libs.nameKey(final)).name)}.`);
      } else {
        setClass(state, 'name-row__state');
        setText(state, 'Nouveau nom : un nouvel agenda sera créé.');
      }
    }
    for (const suggestion of item.suggestions) {
      const row = rowOf(item, suggestion.key);
      const merged = finalKey(item, row) === targetKeyOf(suggestion);
      if (merged) suggestion.decision = 'meme';
      else if (suggestion.decision === 'meme') suggestion.decision = 'autre';
      const { same, other, targetName, fieldset } = suggestion.els;
      if (same.checked !== (suggestion.decision === 'meme')) same.checked = suggestion.decision === 'meme';
      if (other.checked !== (suggestion.decision === 'autre')) other.checked = suggestion.decision === 'autre';
      const t = suggestion.target;
      setText(targetName, quote(t.type === 'known' ? t.name : finalOf(t.item, rowOf(t.item, t.key))));
      setClass(fieldset, suggestion.decision ? 'choice' : 'choice choice--pending');
    }
  }
  clearTimeout(parseTimer);
  if (typing) parseTimer = setTimeout(renderResults, 400);
  else renderResults();
}

/** Relit chaque planning avec les noms choisis : c'est exactement ce que la publication produira */
function renderResults() {
  for (const item of items.filter(readable)) {
    const { plannings, errors } = libs.parseWorkbook(item.workbook, { source: item.file.name, aliases: ALIASES, knownNames: known, names: namesMap(item) });
    item.plannings = plannings;
    item.finalErrors = errors.map((e) => e.message);
    const p = plannings[0];
    const pending = item.suggestions.filter((s) => !s.decision).length;
    const blocks = [];
    if (p) {
      const total = p.employees.reduce((n, e) => n + e.slotCount, 0);
      // « Thomas (écrit « Tom ») », « Sylvain (écrit « Sylvain » et « Syvain ») »
      const people = p.employees.map((e) => (e.readNames.length === 1 && e.readNames[0] === e.name ? e.name : `${e.name} (écrit ${andList(e.readNames.map(quote))})`));
      blocks.push(el('p', { class: 'names__summary' },
        el('strong', {}, `Sera publié : ${plural(p.employees.length, 'personne', 'personnes')}, ${plural(total, 'créneau', 'créneaux')}.`),
        ' ', `${andList(people)}.`,
        pending ? el('span', { class: 'names__pending' }, ` ${pending > 1 ? `${pending} noms restent à vérifier ci-dessus.` : 'Un nom reste à vérifier ci-dessus.'}`) : ''));
      if (p.errors.length) blocks.push(issueList('Avec ces noms, le planning ne peut pas être publié :', p.errors, 'error'));
    }
    if (item.finalErrors.length) blocks.push(issueList('Ce fichier ne peut pas être publié :', item.finalErrors.map((message) => ({ message })), 'error'));
    // Contenu identique : rien n'est réécrit (voir setText)
    const signature = blocks.map((b) => b.textContent).join('\n');
    if (item.els.result.dataset.signature !== signature) {
      item.els.result.dataset.signature = signature;
      item.els.result.replaceChildren(...blocks);
    }
  }
}

/** Premier point qui empêche la publication, avec l'élément où amener le curseur */
function firstProblem() {
  for (const item of items.filter(readable)) {
    const pending = item.suggestions.find((s) => !s.decision);
    if (pending) {
      return { focus: pending.els.same, message: `Avant de publier, indiquez si ${quote(rowOf(item, pending.key).name)} est la même personne que ${pending.els.targetName.textContent}.` };
    }
    const invalid = item.rows.find((row) => !validName(finalOf(item, row)));
    if (invalid) return { focus: invalid.els.input, message: `Avant de publier, corrigez le nom publié pour ${quote(invalid.name)}.` };
    if (!item.plannings[0]?.ok || item.finalErrors?.length) {
      const box = item.els.result.querySelector('.notice--error');
      box?.setAttribute('tabindex', '-1');
      return { focus: box, message: 'Avant de publier, corrigez les noms signalés : certains ne peuvent pas être réunis.' };
    }
  }
  return null;
}

function setReviewDisabled(disabled) {
  for (const control of preview.querySelectorAll('.names input, .names select')) control.disabled = disabled;
}

/* ------------------------------------------------------------------ */
/* Choix des fichiers                                                  */
/* ------------------------------------------------------------------ */

function buildCard(item) {
  const blocks = [el('h3', { class: 'file-card__name' }, item.file.name)];
  if (item.errors.length) blocks.push(issueList('Ce fichier ne peut pas être publié :', item.errors.map((message) => ({ message })), 'error'));
  const p = item.raw;
  if (p) {
    const label = p.month ? libs.monthLabel(p.month) : '';
    const group = el('div', { class: 'planning' });
    if (label) group.append(el('h4', {}, `Planning ${ofMonth(label)}`));
    if (p.start) group.append(el('p', { class: 'preview__period' }, `Du ${libs.formatDateFr(p.start)} au ${libs.formatDateFr(p.end)}`));
    if (p.month && PUBLISHED.has(p.month)) group.append(el('p', { class: 'notice notice--warning' }, `Le planning ${ofMonth(label)} est déjà en ligne : ce fichier le remplacera entièrement.`));
    if (p.errors.length) group.append(issueList('Ce planning ne peut pas être publié. Corrigez le fichier dans Excel, puis choisissez-le à nouveau :', p.errors, 'error'));
    if (p.warnings.length) group.append(issueList('À vérifier (la publication reste possible) :', p.warnings, 'warning'));
    if (readable(item)) group.append(buildReview(item));
    blocks.push(group);
  }
  blocks.push(item.line);
  item.card.replaceChildren(...blocks);
}

/**
 * Noms proches à faire vérifier : dans le fichier et avec les mois publiés, puis avec les autres fichiers envoyés
 * (noms nouveaux des deux côtés). Une même paire n'est proposée qu'une fois par fichier.
 */
function findSuggestions(lib) {
  const crossPairs = new Set();
  for (const item of items.filter(readable)) {
    const found = item.rows.map((r) => ({ key: r.key, name: r.name, slotCount: r.slotCount, dates: r.dates }));
    const pairs = new Set();
    const add = (key, target) => {
      if (pairs.has(`${key}>${target.key}`)) return;
      pairs.add(`${key}>${target.key}`);
      item.suggestions.push({ id: uid(), key, target, decision: '', els: {} });
    };
    // 1. Dans le fichier, et avec les personnes des plannings publiés
    for (const s of lib.nameSuggestions(found, known)) {
      add(s.key, s.scope === 'fichier' ? { type: 'file', item, key: s.target } : { type: 'known', key: s.target, name: known.find((k) => k.key === s.target)?.name ?? s.target });
    }
    // 2. Avec les noms nouveaux des autres fichiers envoyés en même temps
    const knownKeys = new Set(known.map((k) => k.key));
    const elsewhere = items.filter((o) => o !== item && readable(o)).flatMap((o) => o.rows.filter((r) => !knownKeys.has(r.key)).map((r) => ({ key: r.key, name: r.name, item: o })));
    for (const s of lib.nameSuggestions(found, elsewhere)) {
      if (s.scope !== 'autre' || knownKeys.has(s.key)) continue;
      const pair = [s.key, s.target].sort().join('|');
      if (crossPairs.has(pair)) continue; // déjà proposée dans l'autre fichier
      crossPairs.add(pair);
      const other = elsewhere.find((o) => o.key === s.target);
      add(s.key, { type: 'file', item: other.item, key: s.target });
    }
  }
}

/** Même nom face au même nom dans un autre fichier : la réponse donnée vaut pour les deux */
function twinsOf(suggestion) {
  return items.flatMap((item) => item.suggestions.map((s) => ({ item, s })))
    .filter(({ s }) => s !== suggestion && !s.decision && s.key === suggestion.key && s.target.key === suggestion.target.key);
}

async function handleFiles(fileList) {
  if (busy) return;
  const files = [...(fileList ?? [])];
  resetFiles();
  if (!files.length) return;
  const myGeneration = generation;
  setStatus('', files.length > 1 ? `Lecture de ${files.length} fichiers…` : 'Lecture du fichier…');
  let lib;
  try {
    [lib] = await Promise.all([loadLibs(), manifestReady]);
  } catch {
    setStatus('error', 'Le lecteur de fichiers Excel n’a pas pu être chargé. Rechargez la page et réessayez.');
    return;
  }
  known = knownNamesOf(lib);
  const read = [];
  for (const [index, file] of files.entries()) read.push(await readItem(file, lib, index));
  if (myGeneration !== generation) return; // autre sélection entre-temps
  items = read;
  findSuggestions(lib);
  for (const item of items) buildCard(item);
  setStatus('');

  const ready = items.filter(readable);
  const blocks = items.map((item) => item.card);
  // Même mois dans plusieurs fichiers : le dernier envoyé fera foi
  const seen = new Map();
  const duplicates = new Set();
  for (const item of ready) {
    const { month } = item.raw;
    if (seen.has(month)) duplicates.add(month);
    seen.set(month, item.file.name);
  }
  for (const month of duplicates) {
    blocks.push(el('p', { class: 'notice notice--warning' }, `Plusieurs fichiers concernent ${lib.monthLabel(month)} : celui placé en dernier dans la liste (« ${seen.get(month)} ») fera foi.`));
  }
  const excluded = items.filter((item) => !readable(item));
  if (excluded.length && ready.length) {
    blocks.push(el('p', { class: 'notice notice--warning' }, `${excluded.length > 1 ? 'Ces fichiers ne seront pas envoyés' : 'Ce fichier ne sera pas envoyé'} : ${excluded.map((i) => `« ${i.file.name} »`).join(', ')}.`));
  }
  preview.replaceChildren(...blocks);
  preview.hidden = false;
  refreshAll();

  publishRow.hidden = ready.length === 0;
  publishButton.textContent = ready.length > 1 ? `Publier les ${ready.length} plannings` : 'Publier ce planning';
  const check = ready.find((item) => item.suggestions.length)?.els.check;
  if (check) {
    check.focus();
  } else if (ready.length) {
    publishButton.focus();
  } else {
    const errorBox = preview.querySelector('.notice--error');
    errorBox?.setAttribute('tabindex', '-1');
    errorBox?.focus();
  }
}

fileInput.addEventListener('change', () => handleFiles(fileInput.files));

for (const type of ['dragenter', 'dragover']) {
  dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.add('dropzone--over');
  });
}
for (const type of ['dragleave', 'drop']) {
  dropzone.addEventListener(type, () => dropzone.classList.remove('dropzone--over'));
}
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  handleFiles(event.dataTransfer?.files);
});

/* ------------------------------------------------------------------ */
/* Publication                                                         */
/* ------------------------------------------------------------------ */

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Suit la publication déclenchée par un commit jusqu'à la mise en ligne.
 * @param {string} sha
 * @param {(etat: string) => void} onChange appelé à chaque changement d'état (file, en-cours…)
 * @param {() => boolean} [cancelled]
 * @returns {Promise<{ etat: 'publie' | 'echec' | 'delai' | 'annule', lien?: string }>}
 */
async function follow(sha, onChange, cancelled = () => false) {
  const started = Date.now();
  let last = '';
  while (Date.now() - started < FOLLOW_LIMIT_MS) {
    await sleep(POLL_MS);
    if (cancelled()) return { etat: 'annule' };
    let result;
    try {
      result = await service('suivi', { sha }, 15000);
    } catch {
      continue;
    }
    if (cancelled()) return { etat: 'annule' };
    if (!result.ok) continue;
    const { etat, lien } = result.data;
    if (etat !== last) {
      last = etat;
      onChange(etat);
    }
    if (etat === 'publie' || etat === 'echec') return { etat, lien };
  }
  return { etat: 'delai' };
}

/** Avertit avant de quitter la page tant qu'un envoi n'est pas confirmé */
const guardLeave = (event) => {
  event.preventDefault();
  event.returnValue = '';
};

publishButton.addEventListener('click', async () => {
  const ready = items.filter(readable);
  if (!ready.length || busy) return;
  clearTimeout(parseTimer);
  renderResults();
  const problem = firstProblem();
  if (problem) {
    setStatus('error', problem.message);
    problemShown = true;
    problem.focus?.focus();
    return;
  }
  busy = true;
  setReviewDisabled(true);
  publishButton.disabled = true;
  fileInput.disabled = true;
  window.addEventListener('beforeunload', guardLeave);
  const lib = libs;

  /** @type {{ sha: string, labels: string[] }[]} */
  const sent = [];
  let stopped = false;
  for (const [index, item] of ready.entries()) {
    const labels = item.plannings.map((p) => lib.monthLabel(p.month));
    setStatus('', ready.length > 1 ? `Envoi du fichier ${index + 1} sur ${ready.length}…` : 'Envoi du fichier…');
    item.line.textContent = 'Envoi…';
    let result;
    try {
      result = await service('deposer', {
        nom: item.file.name,
        contenu: toBase64(item.buffer),
        mois: labels.join(', '),
        moisCles: item.plannings.map((p) => p.month),
        noms: namesMap(item),
      }, 45000);
    } catch {
      result = null;
    }
    if (result?.ok) {
      item.line.textContent = 'Fichier enregistré.';
      sent.push({ sha: result.data.sha, labels });
      continue;
    }
    if (!result) {
      item.line.textContent = 'Non envoyé : le service de dépôt ne répond pas.';
      continue;
    }
    const { erreur, message = `Le service de dépôt a renvoyé une erreur (${result.status}).` } = result.data;
    item.line.textContent = `Non envoyé : ${result.status === 429 ? 'trop d’envois en peu de temps, réessayez dans une minute.' : message}`;
    if (erreur === 'mot-de-passe') {
      // Le mot de passe a été changé depuis qu'il a été mémorisé sur cet appareil
      forgetPassword();
      password = '';
      window.removeEventListener('beforeunload', guardLeave);
      busy = false;
      fileInput.disabled = false;
      setReviewDisabled(false);
      resetFiles();
      showStep();
      askPassword('Le mot de passe a changé : saisissez le nouveau, puis choisissez à nouveau les fichiers.');
      return;
    }
    if (SERVICE_PROBLEMS.includes(erreur)) {
      stopped = true;
      setStatus('error',
        `${message} Prévenez la personne qui gère l’outil. En attendant, quelqu’un qui a accès au dépôt GitHub peut y déposer le fichier : `,
        link(`https://github.com/${REPO}/upload/main/plannings`, 'dossier plannings'),
        '.',
        technicalDetail(result.data.detail));
      break;
    }
  }
  window.removeEventListener('beforeunload', guardLeave);
  fileInput.disabled = false;
  busy = false;
  const myGeneration = generation;

  if (!sent.length) {
    publishButton.disabled = stopped;
    setReviewDisabled(false);
    if (!stopped) setStatus('error', 'Aucun fichier n’a pu être envoyé : le détail est indiqué sous chaque fichier. Corrigez, puis cliquez à nouveau sur le bouton.');
    return;
  }

  const labels = sent.flatMap((s) => s.labels);
  const what = labels.length > 1 ? `Plannings ${labels.map(ofMonth).join(', ').replace(/, ([^,]*)$/, ' et $1')}` : `Planning ${ofMonth(labels[0])}`;
  const failedCount = ready.length - sent.length;
  const partNote = failedCount ? ` ${plural(failedCount, 'fichier n’a pas été envoyé', 'fichiers n’ont pas été envoyés')} : voir ci-dessus.` : '';
  setStatus('progress', `${sent.length > 1 ? 'Fichiers enregistrés' : 'Fichier enregistré'}. Génération des agendas et mise en ligne en cours, environ une minute…${partNote}`);

  // La publication déclenchée par le dernier envoi traite tous les fichiers en attente
  const { sha } = sent[sent.length - 1];
  const outcome = await follow(sha, (etat) => {
    if (etat === 'file') setStatus('progress', `En attente de la fin d’une autre publication, puis mise en ligne…${partNote}`);
    if (etat === 'en-cours') setStatus('progress', `Génération des agendas et mise en ligne en cours…${partNote}`);
  }, () => myGeneration !== generation);
  if (outcome.etat === 'annule') return;
  if (outcome.etat === 'publie') {
    for (const p of ready.flatMap((i) => i.plannings)) PUBLISHED.add(p.month);
    addToDeleteList(ready.flatMap((i) => i.plannings).map((p) => p.month), lib);
    setStatus('success',
      `${what} ${labels.length > 1 ? 'publiés' : 'publié'}. `,
      link('./', 'Voir les plannings'),
      ` (si le mois n’apparaît pas encore, rechargez la page dans quelques minutes).${partNote}`);
  } else if (outcome.etat === 'echec') {
    setStatus('error',
      'Les fichiers sont bien enregistrés, mais la mise en ligne a échoué. Prévenez la personne qui gère l’outil (',
      link(outcome.lien, 'détail de l’erreur'),
      ').');
  } else {
    setStatus('warning', 'Les fichiers sont enregistrés, mais la mise en ligne n’est pas encore terminée. Revenez sur la page des plannings dans quelques minutes.');
  }
});

/* ------------------------------------------------------------------ */
/* Suppression d'un mois                                               */
/* ------------------------------------------------------------------ */

const MONTH_NAMES = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const labelOf = (month) => `${MONTH_NAMES[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
let deleting = false;

function deleteItem(month) {
  const label = labelOf(month);
  const button = el('button', { type: 'button', class: 'button-danger', 'data-delete': month }, 'Supprimer', el('span', { class: 'visually-hidden' }, ` le planning ${ofMonth(label)}`));
  return el('li', { class: 'delete-item', 'data-month': month }, el('span', { class: 'delete-item__name' }, capital(label)), button);
}

/** Liste des mois publiés, du plus récent au plus ancien */
function renderDeleteList(months) {
  if (deleting) return;
  const keys = [...new Set(months.map((m) => (typeof m === 'string' ? m : m.month)))].sort().reverse();
  deleteList.replaceChildren(...keys.map(deleteItem));
  deleteEmpty.hidden = keys.length > 0;
}

function addToDeleteList(months) {
  const current = [...deleteList.querySelectorAll('[data-month]')].map((li) => li.dataset.month);
  renderDeleteList([...current, ...months]);
}

/** Remet la ligne dans son état normal */
function restoreItem(li) {
  const fresh = deleteItem(li.dataset.month);
  li.replaceWith(fresh);
  fresh.querySelector('[data-delete]')?.focus();
}

deleteList.addEventListener('click', async (event) => {
  const target = event.target instanceof Element ? event.target.closest('button') : null;
  if (!target || deleting) return;
  const li = target.closest('.delete-item');
  const month = li?.dataset.month;
  if (!month) return;
  const label = labelOf(month);

  // 1er clic : demande de confirmation dans la ligne
  if (target.matches('[data-delete]')) {
    const confirm = el('button', { type: 'button', class: 'button-danger', 'data-confirm': month }, 'Confirmer la suppression');
    const cancel = el('button', { type: 'button', class: 'button-secondary', 'data-cancel': month }, 'Annuler');
    li.replaceChildren(
      el('p', { class: 'delete-item__question' }, `Supprimer définitivement le planning ${ofMonth(label)} ?`),
      el('span', { class: 'delete-item__actions' }, confirm, cancel),
    );
    li.classList.add('delete-item--confirm');
    confirm.focus();
    return;
  }
  if (target.matches('[data-cancel]')) {
    restoreItem(li);
    return;
  }
  if (!target.matches('[data-confirm]')) return;

  // Confirmation : demande envoyée, puis suivi jusqu'à la mise en ligne
  deleting = true;
  for (const button of li.querySelectorAll('button')) button.disabled = true;
  setStatusOf(deleteStatus, '', `Suppression du planning ${ofMonth(label)} demandée…`);
  let result;
  try {
    result = await service('supprimer', { mois: month }, 30000);
  } catch {
    result = null;
  }
  if (!result?.ok) {
    deleting = false;
    const { erreur, message } = result?.data ?? {};
    if (erreur === 'mot-de-passe') {
      forgetPassword();
      password = '';
      showStep();
      askPassword('Le mot de passe a changé : saisissez le nouveau, puis recommencez.');
      return;
    }
    restoreItem(li);
    setStatusOf(deleteStatus, 'error', !result
      ? UNREACHABLE
      : SERVICE_PROBLEMS.includes(erreur)
        ? `${message} Prévenez la personne qui gère l’outil.`
        : message || `Le service de dépôt a renvoyé une erreur (${result.status}).`,
    technicalDetail(result?.data?.detail));
    return;
  }
  setStatusOf(deleteStatus, 'progress', `Suppression du planning ${ofMonth(label)} en cours, environ une minute…`);
  const outcome = await follow(result.data.sha, (etat) => {
    if (etat === 'file') setStatusOf(deleteStatus, 'progress', 'En attente de la fin d’une autre publication…');
    if (etat === 'en-cours') setStatusOf(deleteStatus, 'progress', `Suppression du planning ${ofMonth(label)} en cours…`);
  });
  deleting = false;
  if (outcome.etat === 'publie') {
    PUBLISHED.delete(month);
    li.remove();
    deleteEmpty.hidden = deleteList.children.length > 0;
    setStatusOf(deleteStatus, 'success', `Planning ${ofMonth(label)} supprimé. `, link('./', 'Voir les plannings'), ' (si le mois apparaît encore, rechargez la page dans quelques minutes).');
    deleteStatus.setAttribute('tabindex', '-1');
    deleteStatus.focus();
  } else if (outcome.etat === 'echec') {
    restoreItem(li);
    setStatusOf(deleteStatus, 'error', 'La suppression est enregistrée, mais la mise en ligne a échoué. Prévenez la personne qui gère l’outil (', link(outcome.lien, 'détail de l’erreur'), ').');
  } else {
    li.remove();
    setStatusOf(deleteStatus, 'warning', 'La suppression est enregistrée, mais la mise en ligne n’est pas encore terminée. Revenez sur la page des plannings dans quelques minutes.');
  }
});

/* ------------------------------------------------------------------ */
/* Régénération de tous les calendriers                                */
/* ------------------------------------------------------------------ */

let regenerating = false;

regenerateButton.addEventListener('click', async () => {
  if (regenerating) return;
  regenerating = true;
  // Le bouton reste focalisable pendant l'opération (aria-disabled) : le focus clavier n'est pas perdu
  regenerateButton.setAttribute('aria-disabled', 'true');
  const done = () => {
    regenerating = false;
    regenerateButton.removeAttribute('aria-disabled');
  };
  setStatusOf(regenerateStatus, '', 'Demande de régénération envoyée…');
  let result;
  try {
    result = await service('regenerer', {}, 30000);
  } catch {
    result = null;
  }
  if (!result?.ok) {
    done();
    const { erreur, message } = result?.data ?? {};
    if (erreur === 'mot-de-passe') {
      forgetPassword();
      password = '';
      showStep();
      askPassword('Le mot de passe a changé : saisissez le nouveau, puis recommencez.');
      return;
    }
    setStatusOf(regenerateStatus, 'error', !result
      ? UNREACHABLE
      : result.status === 429
        ? 'Trop de demandes en peu de temps : patientez une minute, puis réessayez.'
        : SERVICE_PROBLEMS.includes(erreur)
          ? `${message} Prévenez la personne qui gère l’outil.`
          : message || `Le service de dépôt a renvoyé une erreur (${result.status}).`,
    technicalDetail(result?.data?.detail));
    return;
  }
  setStatusOf(regenerateStatus, 'progress', 'Régénération en cours : tous les plannings sont relus, environ une minute…');
  const outcome = await follow(result.data.sha, (etat) => {
    if (etat === 'file') setStatusOf(regenerateStatus, 'progress', 'En attente de la fin d’une autre publication, puis régénération…');
    if (etat === 'en-cours') setStatusOf(regenerateStatus, 'progress', 'Régénération en cours : tous les plannings sont relus…');
  });
  done();
  if (outcome.etat === 'publie') {
    setStatusOf(regenerateStatus, 'success', 'Calendriers régénérés. Les abonnements se mettent à jour d’eux-mêmes ; un agenda téléchargé doit être téléchargé à nouveau. ', link('./', 'Voir les plannings'));
  } else if (outcome.etat === 'echec') {
    setStatusOf(regenerateStatus, 'error', 'La régénération a signalé un problème sur au moins un planning (les autres sont à jour). Prévenez la personne qui gère l’outil (', link(outcome.lien, 'détail de l’erreur'), ').');
  } else {
    setStatusOf(regenerateStatus, 'warning', 'La régénération est demandée, mais n’est pas encore terminée. Revenez sur la page des plannings dans quelques minutes.');
  }
});

showStep();
