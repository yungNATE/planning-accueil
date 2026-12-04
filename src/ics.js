// @ts-check
/**
 * Générateur iCalendar (RFC 5545), sans dépendance et sans API Node.
 * Les horaires sont écrits en heure locale avec TZID=Europe/Paris et un bloc VTIMEZONE :
 * ils restent justes au changement d'heure, quel que soit le fuseau de la machine qui génère le fichier.
 */
import { addDays, formatHour } from './util.js';
import { cellNote } from './parse-planning.js';

const CRLF = '\r\n';
const PRODID = '-//planning-accueil//Plannings Accueil//FR';
export const TZID = 'Europe/Paris';

const VTIMEZONE_PARIS = [
  'BEGIN:VTIMEZONE',
  `TZID:${TZID}`,
  'X-LIC-LOCATION:Europe/Paris',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:CEST',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:CET',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];

/**
 * Échappe une valeur TEXT (RFC 5545 §3.3.11).
 * @param {string} value
 */
export function escapeText(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

const encoder = new TextEncoder();

/**
 * Replie une ligne à 75 octets UTF-8 (RFC 5545 §3.1), sans couper un caractère multi-octets.
 * @param {string} line
 */
export function foldLine(line) {
  const out = [];
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const size = encoder.encode(ch).length;
    if (bytes + size > 75) {
      out.push(current);
      current = ` ${ch}`;
      bytes = 1 + size;
    } else {
      current += ch;
      bytes += size;
    }
  }
  out.push(current);
  return out.join(CRLF);
}

/** « 2026-10-25 » + « 15:30 » → « 20261025T153000 » ; « 24:00 » passe au lendemain à 00:00. */
function localDateTime(/** @type {string} */ date, /** @type {string} */ time) {
  let d = date;
  let t = time;
  if (t === '24:00') { d = addDays(d, 1); t = '00:00'; }
  return `${d.replace(/-/g, '')}T${t.replace(':', '')}00`;
}

/** ISO 8601 UTC → « 20261124T165500Z » */
function utcStamp(/** @type {string} */ iso) {
  return `${iso.replace(/[-:]/g, '').replace(/\.\d+/, '').slice(0, 15)}Z`;
}

/**
 * @typedef {{
 *   uid: string, date: string, start: string, end: string, overnight: boolean,
 *   summary: string, description?: string, location?: string, stamp: string
 * }} CalendarEvent
 */

/**
 * @typedef {{ slug: string, name: string, slot: import('./parse-planning.js').Slot }} RosterSlot
 * @typedef {Map<string, RosterSlot[]>} Roster  qui travaille quand : créneaux de chacun, par jour (AAAA-MM-JJ)
 */

const minutes = (/** @type {string} */ hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Collègues autour d'un créneau, pour sa description : qui commence avant, en même temps, après.
 * Sont pris les créneaux du même jour, une nuit de la veille qui se termine ce jour-là, et, pour un créneau
 * de nuit, la relève du lendemain matin (créneau qui commence au plus tard à la fin de celui-ci).
 * @param {string} slug la personne elle-même, exclue
 * @param {string} date
 * @param {import('./parse-planning.js').Slot} slot
 * @param {Roster} roster
 * @returns {string[]} lignes « Avant : … », « En même temps : … », « Après : … »
 */
export function teamAround(slug, date, slot, roster) {
  const start = minutes(slot.start);
  const end = minutes(slot.end) + (slot.overnight ? 1440 : 0);
  /** @type {{ name: string, at: number, label: string }[]} */
  const around = [];
  const range = (/** @type {import('./parse-planning.js').Slot} */ s) => `${formatHour(s.start)}–${formatHour(s.end)}`;
  for (const r of roster.get(date) ?? []) {
    if (r.slug !== slug) around.push({ name: r.name, at: minutes(r.slot.start), label: range(r.slot) });
  }
  for (const r of roster.get(addDays(date, -1)) ?? []) {
    if (r.slug !== slug && r.slot.overnight) around.push({ name: r.name, at: minutes(r.slot.start) - 1440, label: `la veille, ${range(r.slot)}` });
  }
  if (slot.overnight) {
    for (const r of roster.get(addDays(date, 1)) ?? []) {
      const at = minutes(r.slot.start) + 1440;
      if (r.slug !== slug && at <= end) around.push({ name: r.name, at, label: `le lendemain, ${range(r.slot)}` });
    }
  }
  if (!around.length) return ['Personne d’autre au planning ce jour-là.'];
  around.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name, 'fr'));
  /** @param {(at: number) => boolean} keep */
  const group = (keep) => {
    /** @type {Map<string, string[]>} */
    const byName = new Map();
    for (const a of around.filter((x) => keep(x.at))) byName.set(a.name, [...(byName.get(a.name) ?? []), a.label]);
    return [...byName].map(([name, labels]) => `${name} (${labels.join(', ')})`).join(', ');
  };
  return [
    ['Avant', group((at) => at < start)],
    ['En même temps', group((at) => at === start)],
    ['Après', group((at) => at > start)],
  ].filter(([, people]) => people).map(([when, people]) => `${when} : ${people}`);
}

/**
 * Événements d'un employé à partir des journées parsées.
 * UID stable : <AAAAMMJJ>-<slug>[-n]@planning-accueil (n à partir du 2e créneau de la journée).
 * Description : les collègues présents autour du créneau (teamAround, si roster est fourni), puis la note
 * de la case s'il y en a une (cellNote).
 * @param {{ slug: string, days: Record<string, import('./parse-planning.js').DayEntry> }} employee
 * @param {{ title: string, location?: string, source: string, stamp: string, roster?: Roster }} options
 * @returns {CalendarEvent[]}
 */
export function employeeEvents(employee, options) {
  /** @type {CalendarEvent[]} */
  const events = [];
  for (const [date, day] of Object.entries(employee.days)) {
    day.slots.forEach((slot, i) => {
      events.push({
        uid: `${date.replace(/-/g, '')}-${employee.slug}${i ? `-${i + 1}` : ''}@planning-accueil`,
        date,
        start: slot.start,
        end: slot.end,
        overnight: slot.overnight,
        summary: `${options.title} ${formatHour(slot.start)}–${formatHour(slot.end)}`,
        // Collègues autour du créneau, et le texte de la case en plus des horaires s'il y en a un
        description: [
          ...(options.roster ? teamAround(employee.slug, date, slot, options.roster) : []),
          ...(cellNote(day.raw) ? [`Note : ${cellNote(day.raw)}`] : []),
        ].join('\n') || undefined,
        location: options.location || undefined,
        stamp: options.stamp,
      });
    });
  }
  return events;
}

/**
 * Couleurs proposées (noms CSS, seuls admis par la propriété COLOR de la RFC 7986) et leur code,
 * pour la propriété d'Apple qui attend un code hexadécimal.
 */
export const CALENDAR_COLORS = {
  red: '#FF0000', crimson: '#DC143C', firebrick: '#B22222', tomato: '#FF6347', orangered: '#FF4500',
  orange: '#FFA500', darkorange: '#FF8C00', gold: '#FFD700', yellow: '#FFFF00', olive: '#808000',
  green: '#008000', forestgreen: '#228B22', seagreen: '#2E8B57', limegreen: '#32CD32', teal: '#008080',
  darkcyan: '#008B8B', turquoise: '#40E0D0', darkturquoise: '#00CED1', steelblue: '#4682B4', dodgerblue: '#1E90FF',
  royalblue: '#4169E1', blue: '#0000FF', navy: '#000080', slateblue: '#6A5ACD', purple: '#800080',
  darkviolet: '#9400D3', mediumorchid: '#BA55D3', magenta: '#FF00FF', deeppink: '#FF1493', hotpink: '#FF69B4',
  brown: '#A52A2A', chocolate: '#D2691E', sienna: '#A0522D', gray: '#808080', slategray: '#708090', black: '#000000',
};

/** Teinte (degrés), saturation et luminosité (0 à 1) d'un code « #RRGGBB » */
function hsl(/** @type {string} */ hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

/**
 * Couleur des réglages → nom CSS et code. Accepte un nom de la liste ou un code « #RRGGBB » ; le nom retenu
 * est alors la couleur de la liste de teinte la plus proche (un orange foncé reste un orange, pas un rouge).
 * null si absente ou invalide.
 * @param {unknown} value
 * @returns {{ name: string, hex: string } | null}
 */
export function calendarColor(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const v = value.trim().toLowerCase();
  if (v in CALENDAR_COLORS) return { name: v, hex: CALENDAR_COLORS[/** @type {keyof typeof CALENDAR_COLORS} */ (v)] };
  if (!/^#[0-9a-f]{6}$/.test(v)) return null;
  const target = hsl(v);
  const distance = (/** @type {string} */ hex) => {
    const c = hsl(hex.toLowerCase());
    const hue = Math.min(Math.abs(c.h - target.h), 360 - Math.abs(c.h - target.h));
    // La teinte compte d'autant moins que les couleurs sont grises
    return (hue / 30) ** 2 * Math.min(c.s, target.s) + (c.s - target.s) ** 2 + (c.l - target.l) ** 2;
  };
  const [name] = Object.entries(CALENDAR_COLORS).sort((a, b) => distance(a[1]) - distance(b[1]))[0];
  return { name, hex: v.toUpperCase() };
}

/**
 * Construit le texte d'un fichier .ics.
 * color : couleur proposée à l'application d'agenda (voir calendarColor). Beaucoup d'applications l'ignorent
 * (Google Agenda, Agenda Samsung) : la couleur s'y choisit sur l'appareil, une fois pour tout l'agenda.
 * @param {{ name: string, events: CalendarEvent[], subscription?: boolean, color?: unknown }} calendar
 */
export function buildCalendar({ name, events, subscription = false, color = null }) {
  const tint = calendarColor(color);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(name)}`,
    `NAME:${escapeText(name)}`,
    `X-WR-TIMEZONE:${TZID}`,
  ];
  // Couleur de l'agenda : propriété standard (RFC 7986) et variantes de fait (Apple, Outlook, Funambol)
  if (tint) lines.push(`COLOR:${tint.name}`, `X-APPLE-CALENDAR-COLOR:${tint.hex}`, `X-OUTLOOK-COLOR:${tint.hex}`, `X-FUNAMBOL-COLOR:${tint.hex}`);
  if (subscription) lines.push('REFRESH-INTERVAL;VALUE=DURATION:PT6H', 'X-PUBLISHED-TTL:PT6H');
  lines.push(...VTIMEZONE_PARIS);

  const sorted = [...events].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  for (const ev of sorted) {
    const endDate = ev.overnight ? addDays(ev.date, 1) : ev.date;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${ev.uid}`,
      `DTSTAMP:${utcStamp(ev.stamp)}`,
      `DTSTART;TZID=${TZID}:${localDateTime(ev.date, ev.start)}`,
      `DTEND;TZID=${TZID}:${localDateTime(endDate, ev.end)}`,
      `SUMMARY:${escapeText(ev.summary)}`,
    );
    if (ev.description) lines.push(`DESCRIPTION:${escapeText(ev.description)}`);
    if (ev.location) lines.push(`LOCATION:${escapeText(ev.location)}`);
    if (tint) lines.push(`COLOR:${tint.name}`);
    lines.push('TRANSP:OPAQUE', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join(CRLF) + CRLF;
}
