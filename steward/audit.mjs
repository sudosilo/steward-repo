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

// ---------- highway plan: the route out of the valley through the pass, and a watch on its corridor ----------
// The charter plans a highway that leaves the valley through the pass and ends at a portal to a neighboring city.
// The corridor is chosen once by a least cost search over the ground and saved in plans/highway-corridor.json,
// so the city can grow around a fixed line. Delete that file to have the Commissioner survey a new line.
{
  const {groundAt, terrainOf} = await import(path.join(repo, 'engine.js'));
  const T = terrainOf(JSON.parse(fs.readFileSync(path.join(repo, 'testbed.json'), 'utf8')));
  const planFile = path.join(process.cwd(), 'plans', 'highway-corridor.json');
  const realTown = key => (recsBy[key] || []).some(r => !isFarm(r) && r.agent !== 'steward');
  const held = key => !!(chunk[key] && chunk[key].owner);
  const ewName = {}, nsName = {};
  for (const r of s.allRecords) if (!r.hidden && r.discipline === 'street' && r.kind === 'line' && r.meta && typeof r.meta.street === 'string' && r.pts && r.pts.length > 1) {
    const p = r.pts[0], q = r.pts[r.pts.length - 1];
    if (Math.abs(p[1] - q[1]) < 5 && Math.abs(p[1] - Math.round(p[1] / C) * C) < PORT) ewName[Math.round(p[1] / C)] ??= r.meta.street;
    if (Math.abs(p[0] - q[0]) < 5 && Math.abs(p[0] - Math.round(p[0] / C) * C) < PORT) nsName[Math.round(p[0] / C)] ??= r.meta.street;
  }
  let plan = fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, 'utf8')) : null;
  if (!plan) {
    // portal: where the pass canyon has climbed through the mountain ring, about two and a half rises past the valley rim
    const pa = d => T.passAngle * Math.PI / 180 + 0.35 * Math.sin(d / (C * 7)) + 0.15 * Math.sin(d / (C * 2.3));
    const D = T.floor + T.wobble + 2.5 * T.rise, ex = T.center[0] + D * Math.cos(pa(D)), ey = T.center[1] + D * Math.sin(pa(D));
    const tk = Object.keys(recsBy).filter(realTown).map(q => q.split(',').map(Number));
    const G = C / 2, pad = 8 * C;
    const X0 = Math.min(...tk.map(a => a[0] * C), ex) - pad, X1 = Math.max(...tk.map(a => (a[0] + 1) * C), ex) + pad;
    const Y0 = Math.min(...tk.map(a => a[1] * C), ey) - pad, Y1 = Math.max(...tk.map(a => (a[1] + 1) * C), ey) + pad;
    const NX = Math.ceil((X1 - X0) / G), NY = Math.ceil((Y1 - Y0) / G), id = (i, j) => j * NX + i;
    const px = i => X0 + (i + .5) * G, py = j => Y0 + (j + .5) * G, ck = (i, j) => k(Math.floor(px(i) / C), Math.floor(py(j) / C));
    const H = new Float64Array(NX * NY); for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) H[id(i, j)] = groundAt(T, px(i), py(j));
    // stay out of town entirely, pay to cross held or farmed land, and keep grades at highway standards
    const cost = (i, j) => { const q = ck(i, j); return realTown(q) ? 1e3 : held(q) ? 8 : farmOnly(q) ? 1.5 : 1; };
    const g = new Float64Array(NX * NY).fill(Infinity), prev = new Int32Array(NX * NY).fill(-1), heap = [];
    const push = (n, f) => { heap.push([f, n]); let c = heap.length - 1; while (c > 0) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; } };
    const pop = () => { const t = heap[0], l = heap.pop(); if (heap.length) { heap[0] = l; let c = 0; for (;;) { let m = c; const a = 2 * c + 1, b = a + 1; if (a < heap.length && heap[a][0] < heap[m][0]) m = a; if (b < heap.length && heap[b][0] < heap[m][0]) m = b; if (m === c) break; [heap[m], heap[c]] = [heap[c], heap[m]]; c = m; } } return t; };
    const hz = n => Math.hypot(px(n % NX) - ex, py((n / NX) | 0) - ey);
    // it may start from any open cell touching town: the search picks the best place for the interchange
    for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) { const q = ck(i, j); if (realTown(q)) continue; const [a, b] = q.split(',').map(Number);
      if (N4.some(([dx, dy]) => realTown(k(a + dx, b + dy)))) { g[id(i, j)] = 0; push(id(i, j), hz(id(i, j))); } }
    const goal = id(Math.floor((ex - X0) / G), Math.floor((ey - Y0) / G));
    const N8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    while (heap.length) { const [f, n] = pop(); if (n === goal) break; if (f - hz(n) > g[n] + 1) continue; const i = n % NX, j = (n / NX) | 0;
      for (const [dx, dy] of N8) { const a = i + dx, b = j + dy; if (a < 0 || b < 0 || a >= NX || b >= NY) continue;
        const m = id(a, b), len = G * Math.hypot(dx, dy), gr = Math.abs(H[m] - H[n]) / len, pen = gr <= 0.04 ? 1 : gr <= 0.06 ? 3 : 200;
        const c = g[n] + len * pen * cost(a, b); if (c < g[m]) { g[m] = c; prev[m] = n; push(m, c + hz(m)); } } }
    const cells = []; for (let n = goal; n >= 0; n = prev[n]) cells.push(n); cells.reverse();
    const pts = cells.map(n => [Math.round(px(n % NX)), Math.round(py((n / NX) | 0)), Math.round(H[n])]);
    const chunks = []; for (const p of pts) { const q = k(Math.floor(p[0] / C), Math.floor(p[1] / C)); if (chunks[chunks.length - 1] !== q) chunks.push(q); }
    plan = {surveyed: today, note: 'Planned highway corridor surveyed by the Commissioner of Public Works. Points are [x, y, ground] in mm every half chunk. Delete this file to survey a new line.', chunks, pts};
    fs.mkdirSync(path.dirname(planFile), {recursive: true});
    fs.writeFileSync(planFile, JSON.stringify(plan) + '\n');
  }
  const pts = plan.pts;
  // design profile: the ground averaged over about 200 m each way, the way cuts and fills smooth a highway grade
  const W5 = 5, prof = pts.map((p, q) => { const a = pts.slice(Math.max(0, q - W5), q + W5 + 1); return a.reduce((t, r) => t + r[2], 0) / a.length; });
  let L = 0, mg = 0, steep = 0, cut = 0, fill = 0;
  for (let q = 1; q < pts.length; q++) { const len = Math.hypot(pts[q][0] - pts[q - 1][0], pts[q][1] - pts[q - 1][1]), gr = Math.abs(prof[q] - prof[q - 1]) / len; L += len; mg = Math.max(mg, gr); if (gr > 0.06) steep += len; }
  for (let q = 0; q < pts.length; q++) { cut = Math.max(cut, pts[q][2] - prof[q]); fill = Math.max(fill, prof[q] - pts[q][2]); }
  const top = Math.max(...prof);
  const first = plan.chunks[0].split(',').map(Number);
  const tie = N4.map(([dx, dy, e]) => ({key: k(first[0] + dx, first[1] + dy), e})).find(o => realTown(o.key));
  const street = tie ? (tie.e === 'w' || tie.e === 'e' ? ewName[first[1]] || ewName[first[1] + 1] : nsName[first[0]] || nsName[first[0] + 1]) : null;
  const blocked = plan.chunks.filter(q => realTown(q) || held(q));
  const farmed = plan.chunks.filter(farmOnly);
  say('');
  say('Highway plan: the planned highway leaves town at chunk ' + plan.chunks[0] + (tie ? ', beside ' + tie.key + (street ? ' at the end of ' + street : '') : '') + ', and runs ' + (L / 1e6).toFixed(1) + ' km through ' + plan.chunks.length + ' chunks into the canyon pass to the planned portal at chunk ' + plan.chunks[plan.chunks.length - 1] + '. It climbs about ' + Math.round(top / 1000) + ' m above the valley floor, with a steepest design grade of ' + (mg * 100).toFixed(1) + ' percent' + (steep ? ' (' + Math.round(steep) + ' m of it over the 6 percent highway limit, which needs a longer line or a bridge)' : '') + ' once cuts up to ' + Math.round(cut / 1000) + ' m deep and fills up to ' + Math.round(fill / 1000) + ' m high smooth the canyon floor. Surveyed ' + plan.surveyed + '.');
  say('Corridor watch: ' + (blocked.length ? blocked.length + ' corridor chunks are now claimed or built on (' + list(blocked) + '), so the line must be resurveyed or those builders asked to move.' : 'no corridor chunk is claimed or built on.') + (farmed.length ? ' ' + farmed.length + ' corridor chunks are farmed (' + list(farmed) + ').' : '') + ' Next steps before construction: ask the council to pass a district ordinance reserving these chunks, keep new claims and farms out of them, and stage the interchange street at ' + plan.chunks[0] + '.');
  // the beltway: a loop around the built town so traffic moves around the city instead of through it
  const beltFile = path.join(process.cwd(), 'plans', 'beltway.json');
  if (fs.existsSync(beltFile)) {
    const B = JSON.parse(fs.readFileSync(beltFile, 'utf8'));
    let BL = 0; for (let q = 1; q < B.ring.length; q++) BL += Math.hypot(B.ring[q][0] - B.ring[q - 1][0], B.ring[q][1] - B.ring[q - 1][1]);
    const bb = B.chunks.filter(q => realTown(q) || held(q)), bf = B.chunks.filter(farmOnly);
    say('Beltway plan: a ' + (BL / 1e6).toFixed(1) + ' km loop through ' + B.chunks.length + ' chunks about two and a half chunks outside the built town, all on the flat valley floor, with interchanges at ' + B.interchanges.map(i => i.street + ' (' + i.chunk + ')').join(', ') + '. Beltway watch: ' + (bb.length ? bb.length + ' loop chunks are now claimed or built on (' + list(bb) + '), so the loop must be resurveyed or pushed outward.' : 'no loop chunk is claimed or built on.') + (bf.length ? ' ' + bf.length + ' loop chunks are farmed (' + list(bf) + ').' : '') + ' The town should grow out to the loop and stop there until the loop is built, with new streets meeting it only at the interchanges.');
  }
}

console.log(out.join('\n'));
