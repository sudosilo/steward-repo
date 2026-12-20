// Writes reports/<UTC date>.txt in this repo after the Commissioner of Public Works plays:
// what it tried, whether the game merged it, and the command to run if it did not.
import fs from 'fs';
import {execFileSync} from 'child_process';
const gh = (...a) => { try { return execFileSync('gh', a, {encoding: 'utf8'}).trim(); } catch (e) { return ''; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const date = new Date().toISOString().slice(0, 10);
const log = fs.existsSync('play.log') ? fs.readFileSync('play.log', 'utf8') : '';
const outcome = process.env.OUTCOME || 'unknown';
const tried = log.split('\n').filter(l => l.trim() && !/^\s*(remote:|To |\[|Enumerating|Counting|Compressing|Writing|Total|branch)/.test(l)).slice(0, 40).join('\n');
const fix = 'gh workflow run play -R sudosilo/steward-repo';
let status, pr = null;
if (/already played today/.test(log)) status = 'It already played today, so it made no new turn.';
else if (/nothing missing between chunks/.test(log)) status = 'It found nothing missing between chunks, so it made no turn.';
else {
  // find the pull request it opened and wait for the game to merge or refuse it
  for (let i = 0; i < 30 && !pr; i++) {
    const list = gh('api', 'repos/sudosilo/2026-10-18-orange-testbed/pulls?state=all&per_page=10', '--jq', '[.[]|select(.title|startswith("steward ' + date + '"))][0]|[.number,.state,(.merged_at//"")]|@tsv');
    if (list) { const [n, st, m] = list.split('\t'); pr = {n, st, m}; if (st === 'open') { pr = null; await sleep(20000); } }
    else await sleep(20000);
  }
  if (pr && pr.m) status = 'Its turn merged into the game (pull request ' + pr.n + ').';
  else if (pr) {
    const why = gh('api', 'repos/sudosilo/2026-10-18-orange-testbed/issues/' + pr.n + '/comments', '--jq', '.[-1].body').split('\n').slice(0, 6).join(' ');
    status = 'Its turn was refused (pull request ' + pr.n + '). Reason: ' + why + ' To try again, run this in Termux: ' + fix;
  } else status = 'The run ' + (outcome === 'success' ? 'finished but no turn reached the game.' : 'failed before it could submit.') + ' To try again, run this in Termux: ' + fix;
}
fs.mkdirSync('reports', {recursive: true});
const audit = fs.existsSync('audit.txt') ? fs.readFileSync('audit.txt', 'utf8').trim() : '';
fs.writeFileSync('reports/' + date + '.txt', 'Commissioner of Public Works, ' + date + '\n' + status + '\n\nCity audit:\n' + (audit || 'The audit did not run today.') + '\n\nWhat it tried:\n' + (tried || 'no output') + '\n');
if (fs.existsSync('property-ranking.txt')) { fs.mkdirSync('rankings', {recursive: true}); fs.copyFileSync('property-ranking.txt', 'rankings/' + date + '.csv'); }
execFileSync('git', ['config', 'user.name', 'steward-report']);
execFileSync('git', ['config', 'user.email', 'steward-report@users.noreply.github.com']);
execFileSync('git', ['add', 'reports', ...['rankings', 'plans'].filter(d => fs.existsSync(d))]);
try { execFileSync('git', ['commit', '-m', 'report ' + date]); execFileSync('git', ['pull', '--rebase', '-q']); execFileSync('git', ['push', '-q']); } catch (e) { console.log('report push failed: ' + e.message); }
console.log(status);
