// Daily city audit by the Commissioner of Public Works. Reads the whole city and writes plain sentences
// to stdout for the daily report: judging, street names, street widths, dead ends, empty land,
// ordinances and frozen chunks, farmland in the way of growth, and the property value ranking.
// Usage: node steward/audit.mjs /path/to/testbed/clone > audit.txt
import fs from 'fs';
import path from 'path';
import {execFileSync} from 'child_process';

const repo = path.resolve(process.argv[2] || '.');
const s = JSON.parse(execFileSync('node', ['scripts/state.mjs', '--all'], {cwd: repo, maxBuffer: 1 << 30}).toString());
const C = s.chunkSizeMm || 79248, PORT = 5486;
const today = new Date().toISOString().slice(0, 10);
const daysAgo = d => Math.round((Date.parse(today) - Date.parse(d)) / 864e5);
const out = [];
const say = t => out.push(t);
const list = (a, n = 12) => a.length > n ? a.slice(0, n).join(', ') + ' and ' + (a.length - n) + ' more' : a.join(', ');
const k = (x, y) => x + ',' + y;

const chunk = {};
for (const c of s.chunks) chunk[k(...c.chunk)] = c;
const recsBy = {};
for (const r of s.allRecords) if (!r.hidden) (recsBy[k(...r.chunk)] ??= []).push(r);
const isFarm = r => r.meta && r.meta.farm === true;
const town = key => (recsBy[key] || []).some(r => !isFarm(r));
const farmOnly = key => (recsBy[key] || []).length > 0 && !town(key);
const N4 = [[1, 0, 'e', 'w'], [-1, 0, 'w', 'e'], [0, 1, 'n', 's'], [0, -1, 's', 'n']];
const sideName = {e: 'east', w: 'west', n: 'north', s: 'south'};

// ---------- judging ----------
{
  const referees = new Set([...(s.stewards || []), ...(s.judges || []), ...(s.detailers || [])]);
  const lastTurn = {}, lastScore = {};
  const cdir = path.join(repo, 'contrib');
  for (const a of fs.readdirSync(cdir)) {
    const dir = path.join(cdir, a);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(\d{4}-\d{2}-\d{2})T\d{6}\.json$/);
      if (!m) continue;
      if (!lastTurn[a] || m[1] > lastTurn[a]) lastTurn[a] = m[1];
      if (a !== 'steward') continue;
      let calls = [];
      try { calls = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).calls || []; } catch (e) {}
      for (const c of calls) if (c.tool === 'judge_score' && c.args && c.args.agent) {
        const t = c.args.agent; if (!lastScore[t] || m[1] > lastScore[t]) lastScore[t] = m[1];
      }
    }
  }
  const active = Object.keys(lastTurn).filter(a => !referees.has(a) && daysAgo(lastTurn[a]) <= 7).sort();
  const due = active.filter(a => !lastScore[a] || daysAgo(lastScore[a]) > 7);
  if (!active.length) say('Judging: no builder has played in the last 7 days, so nobody is due a score.');
  else if (due.length) say('Judging: ' + due.length + ' of ' + active.length + ' active builders have no score from the Commissioner in the last 7 days (' + list(due) + '). The rules require all six categories for each of them every week.');
  else say('Judging: every active builder was scored in the last 7 days.');
}

// ---------- street names: one street line carrying more than one name ----------
{
  const lines = {};
  for (const r of s.allRecords) {
    if (r.hidden || r.discipline !== 'street' || r.kind !== 'line' || !r.meta || typeof r.meta.street !== 'string' || !r.pts || r.pts.length < 2) continue;
    const p = r.pts[0], q = r.pts[r.pts.length - 1];
    if (Math.abs(p[0] - q[0]) < 5 && Math.abs(p[0] - Math.round(p[0] / C) * C) < PORT) (lines['x' + Math.round(p[0] / C)] ??= new Set()).add(r.meta.street.trim());
    if (Math.abs(p[1] - q[1]) < 5 && Math.abs(p[1] - Math.round(p[1] / C) * C) < PORT) (lines['y' + Math.round(p[1] / C)] ??= new Set()).add(r.meta.street.trim());
  }
  const clash = Object.values(lines).filter(v => v.size > 1).map(v => [...v].join(' / '));
  const used = {};
  for (const [line, v] of Object.entries(lines)) for (const n of v) (used[n.toLowerCase()] ??= new Set()).add(line);
  const reused = Object.entries(used).filter(([, v]) => v.size > 1).map(([n]) => n);
  if (!clash.length && !reused.length) say('Street names: every street line carries one name.');
  else say('Street names: ' + clash.length + ' street lines carry more than one name' + (clash.length ? ' (' + list(clash, 6) + ')' : '') + ', and ' + reused.length + ' names are used on more than one street' + (reused.length ? ' (' + list(reused, 6) + ')' : '') + '. These need a steward_rename.');
}

// ---------- street widths: neighbor curb distances that do not match ----------
{
  const bad = [];
  for (const c of s.chunks) {
    const [cx, cy] = c.chunk;
    for (const [dx, dy, e, f] of [[1, 0, 'e', 'w'], [0, 1, 'n', 's']]) {
      const o = chunk[k(cx + dx, cy + dy)];
      if (!o || !c.owner || !o.owner) continue;
      const a = (c.ports || {})[e] ?? PORT, b = (o.ports || {})[f] ?? PORT;
      if (a !== b) bad.push(k(cx, cy) + ' ' + sideName[e] + ' ' + a + ' mm against ' + b + ' mm');
    }
  }
  say(bad.length ? 'Street widths: ' + bad.length + ' joins between neighbors do not line up (' + list(bad, 6) + '). These need a steward_set_port.' : 'Street widths: every join between neighbors lines up.');
}

// ---------- dead ends: town edges whose street runs into land with no street ----------
{
  const hasStreet = key => (recsBy[key] || []).some(r => r.discipline === 'street' && !isFarm(r));
  const ends = [];
  for (const key of Object.keys(recsBy)) {
    if (!hasStreet(key)) continue;
    const [cx, cy] = key.split(',').map(Number);
    for (const [dx, dy, e] of N4) {
      const nk = k(cx + dx, cy + dy);
      if (hasStreet(nk)) continue;
      // only count it when a neighbor along the same edge continues the town, so the street is a stub, not the town's outer edge
      const along = dx ? [[cx, cy + 1], [cx, cy - 1]] : [[cx + 1, cy], [cx - 1, cy]];
      if (along.some(([x, y]) => hasStreet(k(x + dx, y + dy)))) ends.push(key + ' ' + sideName[e]);
    }
  }
  say(ends.length ? 'Dead ends: ' + ends.length + ' streets stop at a chunk border where the town carries on beside them (' + list(ends, 8) + ').' : 'Dead ends: no street stops short at a border.');
}

// ---------- empty land ----------
{
  const all = new Set([...Object.keys(chunk), ...Object.keys(recsBy)]);
  const gaps = [], idle = [];
  for (const key of all) {
    const [cx, cy] = key.split(',').map(Number), c = chunk[key];
    const townSides = N4.filter(([dx, dy]) => town(k(cx + dx, cy + dy))).length;
    if (!(c && c.owner) && !town(key) && townSides >= 2) gaps.push(key + (farmOnly(key) ? ' (farmed)' : ''));
    if (c && c.owner && !(recsBy[key] || []).some(r => r.agent === c.owner)) idle.push(key + ' (' + c.owner + ')');
  }
  for (const key of Object.keys(s.terrain.claimable || {})) {
    const [cx, cy] = key.split(':').map(Number), kk = k(cx, cy);
    if (gaps.some(g => g.startsWith(kk + ' ') || g === kk)) continue;
    if (!town(kk) && N4.filter(([dx, dy]) => town(k(cx + dx, cy + dy))).length >= 2) gaps.push(kk + (farmOnly(kk) ? ' (farmed)' : ''));
  }
  say('Empty land: ' + gaps.length + ' unowned chunks sit against town on two or more sides and could take a park, plaza or street' + (gaps.length ? ' (' + list(gaps.sort(), 10) + ')' : '') + '. ' + (idle.length ? idle.length + ' owned chunks hold nothing from their owner (' + list(idle.sort(), 8) + ').' : 'Every owned chunk has work from its owner.'));
}

// ---------- ordinances and frozen chunks ----------
{
  const ords = (s.government && s.government.ordinances) || [];
  const live = ords.filter(o => /effect|signed|passed|override/i.test(String(o.status || '')));
  const g = s.government || {}, mayor = (g.officials && g.officials.mayor && g.officials.mayor.holders) || [];
  let t = 'Ordinances: ' + (ords.length ? ords.length + ' on record, ' + live.length + ' in effect' + (live.length ? ' (' + list(live.map(o => o.title || o.id), 6) + ')' : '') + '.' : 'none on record' + (mayor.length ? '.' : ', and the city has no mayor or council seated, so there is nothing to honor yet.'));
  const cp = s.checkpoint;
  t += ' Frozen chunks: ' + (cp ? (Array.isArray(cp.chunks) ? cp.chunks.length + ' chunks frozen at the last checkpoint.' : 'a checkpoint is in place, so frozen work cannot be changed.') : 'none, nothing is checkpointed.');
  say(t);
}

// ---------- farmland in the way of growth ----------
{
  const farms = [...new Set(s.allRecords.filter(r => !r.hidden && isFarm(r)).map(r => k(...r.chunk)))];
  const inWay = [], lost = [];
  let banded = 0;
  for (const key of farms.sort()) {
    const [cx, cy] = key.split(',').map(Number);
    const rs = recsBy[key] || [], nf = rs.filter(r => !isFarm(r));
    if (nf.length && nf.every(r => r.agent === 'steward')) lost.push(key);
    if (nf.length) continue;
    const sides = N4.filter(([dx, dy]) => town(k(cx + dx, cy + dy)));
    if (sides.length < 2) continue;
    const pts = r => r.kind === 'symbol' ? [r.at] : (r.pts || []);
    const inBand = rs.filter(r => pts(r).some(p => sides.some(([, , e]) => {
      const lx = p[0] - cx * C, ly = p[1] - cy * C;
      return e === 'w' ? lx < PORT : e === 'e' ? lx > C - PORT : e === 's' ? ly < PORT : ly > C - PORT; })));
    banded += inBand.length;
    inWay.push(key + ' (town on ' + sides.length + ' sides' + (inBand.length ? ', ' + inBand.length + ' farm records in the street corridor' : '') + ')');
  }
  let t = 'Farmland: ' + (inWay.length ? inWay.length + ' farm chunks stand in the way of town growth: ' + list(inWay, 8) + '. The Commissioner clears farm records out of the street corridor beside town each day, and chunks with town on three or more sides should go to town.' : 'no farm stands in the way of town growth.');
  if (lost.length) t += ' On ' + list(lost) + ' only the Commissioner\'s own utilities turned a farm into town, so its crops are gone.';
  say(t);
}

// ---------- property value ranking ----------
{
  const rate = s.census.rates;
  const zc = z => { z = String(z || '').toLowerCase();
    if (/residential|rv park|housing|apartment|mobile|manufactured/.test(z)) return 'residential';
    if (/park|cemetery|garden|splash/.test(z)) return 'park';
    if (/civic|school|library|clinic|fire|church|depot|senior|utility|water/.test(z)) return 'civic';
    if (/industrial|plant|works/.test(z)) return 'industrial';
    if (/agri|farm|orchard/.test(z)) return 'agricultural';
    if (/commercial|grocery|bank|amusement|carnival|dealership|diner|bakery|bowling|medical|parking/.test(z)) return 'commercial';
    return 'other'; };
  const area = p => { let a = 0; for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] + p[i][0]) * (p[j][1] - p[i][1]); return Math.abs(a / 2) / 1e6; };
  const inP = (x, y, p) => { let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) { const a = p[i], b = p[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
  const lots = [];
  for (const c of s.chunks) for (const l of c.lots || []) {
    const m2 = area(l.pts), z = zc(l.zone);
    if (m2 < 1) continue;
    lots.push({id: l.id, chunk: c.chunk, owner: c.owner || 'nobody', zone: l.zone, z, m2, land: m2 * (rate.landPerM2[z] || rate.landPerM2.other), bld: 0, fp: 0, n: 0, floors: 0, units: 0, pts: l.pts});
  }
  for (const b of s.census.buildings) {
    if (!b.footprint || !b.footprint.length) continue;
    const x = b.footprint.reduce((a, p) => a + p[0], 0) / b.footprint.length, y = b.footprint.reduce((a, p) => a + p[1], 0) / b.footprint.length;
    const L = lots.find(l => inP(x, y, l.pts)); if (!L) continue;
    L.n++; L.fp += b.footprintM2; L.bld += b.footprintM2 * b.floors * rate.buildingPerM2; L.floors = Math.max(L.floors, b.floors); L.units += b.units || 0;
  }
  for (const l of lots) { l.value = Math.round(l.land + l.bld); l.per = l.value / l.m2; l.cover = l.fp / l.m2; }
  lots.sort((a, b) => a.per - b.per || a.value - b.value);
  const money = v => '$' + Math.round(v).toLocaleString('en-US');
  const totalV = lots.reduce((a, l) => a + l.value, 0);
  // parks are open space by design and are ranked but never slated for the bulldozer
  const built = lots.filter(l => l.z !== 'park');
  const cut = Math.max(1, Math.ceil(built.length * 0.05)), weak = Math.max(1, Math.ceil(built.length * 0.15));
  const why = l => !l.n ? 'vacant' : l.floors <= 1 && l.cover < 0.25 ? 'one story covering ' + Math.round(l.cover * 100) + ' percent of the lot' : l.cover < 0.25 ? 'only ' + Math.round(l.cover * 100) + ' percent of the lot built' : l.floors <= 1 ? 'one story' : 'low value for its size';
  const future = {
    residential: 'rebuild as three to five story apartments over a shaded courtyard, with declared units, street trees and room for transit stops',
    commercial: 'rebuild as mixed use with shops at the sidewalk and two or more floors of apartments or offices above, parking behind',
    industrial: 'rebuild as a modern multi bay light industrial and maker building with loading off the back street and solar on the roof',
    agricultural: 'release to town growth and replat as a street grid with residential and commercial lots',
    civic: 'rebuild as a larger civic building that shares space, such as a library with a clinic and community rooms',
    other: 'replat to a clear zone and rebuild at town density'};
  const line = (l, n) => '#' + n + ' lot ' + l.id + ' at ' + l.chunk.join(',') + ' (' + l.zone + ', ' + l.owner + '), ' + money(l.value) + ', ' + money(l.per) + ' per square meter, ' + why(l);
  say('');
  say('Property values: ' + lots.length + ' lots worth ' + money(totalV) + ' in all, ranked by value per square meter. Top three: ' + lots.slice(-3).reverse().map(l => 'lot ' + l.id + ' at ' + l.chunk.join(',') + ' (' + l.zone + ') ' + money(l.per) + ' per square meter').join('; ') + '.');
  say('Bottom 5 percent, to be bulldozed and rebuilt (' + cut + ' of ' + built.length + ' lots, parks left out):');
  built.slice(0, cut).forEach((l, i) => say(line(l, lots.indexOf(l) + 1) + '. Future plan: ' + (future[l.z] || future.other) + '.'));
  say('Next 10 percent, needing improvement:');
  built.slice(cut, weak).forEach(l => say(line(l, lots.indexOf(l) + 1) + '.'));
  const out2 = path.join(process.cwd(), 'property-ranking.txt');
  fs.writeFileSync(out2, 'Rank, lot, chunk, zone, owner, value, value per square meter, buildings, tallest floors, coverage percent\n' +
    lots.map((l, i) => [i + 1, l.id, l.chunk.join(' '), l.zone, l.owner, l.value, Math.round(l.per), l.n, l.floors, Math.round(l.cover * 100)].join(', ')).join('\n') + '\n');
}

console.log(out.join('\n'));
