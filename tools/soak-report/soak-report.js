#!/usr/bin/env node
/*
 * Turnstile soak report — reproducible, all-API (no SSM in core), self-contained HTML.
 *   node soak-report.js [--env prod|preview] [--hours 72] [--out file.html] [--accounts]
 *     [--email-out email.html] [--history history.jsonl]
 *
 * ONE unified server-gate telemetry view across every surface that enforces Turnstile:
 *   Logon (register/forgot/resend) · estimator (share) · twproxy (feedback) · pdfreport (pdfshare).
 * The report is DATA-DRIVEN: it reads the per-system CloudWatch event groups, derives `system`
 * from the event field (falling back to the source group) and DISCOVERS endpoints from the data —
 * there is no hardcoded form→server map, so a new surface/form appears automatically in every panel.
 *
 * Lifecycle per form (each stage labeled with the OBSERVED disposition):
 *   [1] Cloudflare issuance (turnstileAdaptiveGroups)
 *   [2] widget mounted  (type=widget beacon; not-loaded = mount fail)
 *   [3] challenge solved (beacon solved; each fail `reason` is a separate exit)
 *   [4] server receipt   (type=turnstile: pass / fail / pass-ratelimited / bypassed = allowed;
 *                         fail/absent = 403 under Enforce; absent = tokenless direct-to-server bot)
 *   [4] rate-limit exit  (type=ratelimit: 429 — Logon only)
 * The centerpiece is a left→right STAGE FLOW DIAGRAM (inline SVG) quantifying flow-through vs
 * every drop-off, with the tokenless/`absent` bypass entering directly at the server stage.
 *
 * Sources (all API): CF GraphQL turnstileAdaptiveGroups + Logs Insights over /logon/events,
 * /twproxy/events, /estimator/events, /pdfreport/events (prod, lake-tapped) or their
 * /{surface}-preview/events counterparts (env split by the emitter's {surface}-{env}-events
 * filename, NOT by box) + twproxy-logs/* (pre-gate
 * plain text) + CloudWatch alarms. The new groups do not exist until their apps deploy; queries
 * against a missing group are swallowed and the surface renders "awaiting data" (never n/a, never
 * an error). The combined Athena `events` table (logon-telemetry.yaml) is the durable cross-surface
 * sink: this report reads it through athena() for the 4-week baselines, beside the WAF edge logs.
 *
 * "Organic" = curl user-agents and the house/figaro IP excluded. Deps: none (shells out to `aws` CLI + `curl`). Output: one rich
 * self-contained HTML (inline CSS + SVG) for the browser, plus with --email-out an email-safe
 * variant (inline styles + tables, literal hex; Gmail strips <style>, var(), grid, flex and SVG).
 * The email cannot carry the SVG, so it holds placeholders that soak-mail.py fills: {{FLOW_IMG}}
 * (a hosted PNG of the combined flow card; the <!--FLOW-->...<!--/FLOW--> block is dropped if
 * that fails), {{FULL_URL}} (link to the rich report) and <!--SIGNATURE-->.
 */
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
// aws CLI is Python; on Windows it renders JSON to cp1252 stdout and throws on non-latin1 bytes
// (e.g. SQLi payloads in twproxy logs), corrupting the JSON we parse. Force UTF-8 for all subprocesses.
process.env.PYTHONUTF8 = '1';
process.env.PYTHONIOENCODING = 'utf-8';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const ENV = (opt('env', 'prod') === 'preview') ? 'preview' : 'prod';
const ACCOUNTS = args.includes('--accounts');   // opt-in: query logon2.AspNetUsers via SSM/DB (breaks all-API purity)
const HOURS = parseInt(opt('hours', '72'), 10);
const OUT = opt('out', `soak-report-${ENV}.html`);
const EMAIL_OUT = opt('email-out', null);         // also write the email-safe render here
const HISTORY = opt('history', null);             // append this run's numbers as one JSON line
const REGION = 'us-west-1';
const CFG = { prod: { label: 'production' }, preview: { label: 'preview' } }[ENV];

// Per-system event sources. `system` here is the FALLBACK when an event lacks its own `system`
// field (the field is authoritative once each app deploys it). This is infra config, not a
// form→server map: endpoints are discovered from the data, so a new form appears automatically.
const SOURCES = ENV === 'prod'
  ? [
    { group: '/logon/events', system: 'logon', primary: true },
    { group: '/twproxy/events', system: 'twproxy' },
    { group: '/estimator/events', system: 'estimator' },
    { group: '/pdfreport/events', system: 'estimator' },
  ]
  : [
    { group: '/logon-preview/events', system: 'logon', primary: true },
    { group: '/twproxy-preview/events', system: 'twproxy' },
    { group: '/estimator-preview/events', system: 'estimator' },
    { group: '/pdfreport-preview/events', system: 'estimator' },
  ];
const PRIMARY = SOURCES.find(s => s.primary).group;
const SYSTEMS_CONFIGURED = [...new Set(SOURCES.map(s => s.system))];

// twproxy (feedback proxy) PRE-GATE plain-text group, per env box (web-06=public, web-04=preview2).
// This carries the attack detail that exits BEFORE the verify point (method/tags/SQLi) — the
// structured /twproxy/events group (above) will carry the verify-decision events once deployed.
const TWGROUP = { prod: 'twproxy-logs/ip-10-3-0-63.us-west-1.compute.internal', preview: 'twproxy-logs/ip-10-3-0-122.us-west-1.compute.internal' }[ENV];
const TW_HOURS = 24 * 14;   // twproxy files are month-accumulating + bulk re-shipped on rotation deploy — read the full retained window

// cosmetic sort orders only (NOT a system/endpoint map — anything unlisted still renders, sorted last)
const SYS_ORDER = ['logon', 'estimator', 'twproxy'];
const EP_ORDER = ['register', 'forgot', 'resend', 'share', 'pdfshare', 'feedback'];
const sysSort = (a, b) => (SYS_ORDER.indexOf(a) + 1 || 99) - (SYS_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b);
const epSort = (a, b) => (EP_ORDER.indexOf(a) + 1 || 99) - (EP_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b);
const MOUNTFAIL = new Set(['not-loaded', 'not-mounted', 'notloaded', 'notmounted']);  // beacon reasons that mean the widget never rendered

const TH = { failRed: 10, absentYellow: 40, ratelimitedRed: 3,   // weaponizing it takes volume; a lone one has been a person (2026-12-07)
  minCount: 3,            // fewer than this is never worth a line in Needs attention
  silenceRatio: 0.25,     // a form's passes below this share of its usual week = possible breakage
  silenceMinMedian: 10,   // ...only for forms busy enough that a quiet week means something
};
// test traffic: curl, and anything from the house/figaro IP (beacons carry no ip, so keep rows without one)
const HOUSE_IP = '45.28.138.65';
const BLOT = args.includes('--allua') ? 'ispresent(type)' : `not (ua like /curl/) and (not ispresent(ip) or ip != '${HOUSE_IP}')`;

// derived `layer` axis (forward-compat for WAF unification): a pure function of `system`, NOT a
// stored field. Every current surface is the app layer; the WAF edge layer prepends later (§5, Future).
const layerOf = (_system) => 'app';   // edge=WAF, app=Turnstile; edge added when the WAF lake joins

const now = Date.now(), startMs = now - HOURS * 3600 * 1000;
const twStartMs = now - TW_HOURS * 3600 * 1000;
// CF GraphQL rejects a range wider than 1w1h, and `date_geq` is INCLUSIVE whole calendar days --
// so a --hours 168 start date spans 8 days and the whole issuance leg errors out to 0. Clamp the CF
// leg to 6 days back (<=7 inclusive days) independently of HOURS; the lifecycle caveat prints the
// date actually queried.
const cfStartMs = Math.max(startMs, now - 6 * 24 * 3600 * 1000);
const aws = (a, region = REGION) => JSON.parse(execFileSync('aws', a.concat(['--region', region, '--output', 'json']), { encoding: 'utf8', maxBuffer: 64 << 20 }));
const iso = (ms) => new Date(ms).toISOString();
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (n) => n == null ? '—' : (+n).toLocaleString('en-US');
const sleep = (ms) => execFileSync(process.execPath, ['-e', `setTimeout(()=>{},${ms})`]);
const warn = [];
const tryd = (label, fn, d) => { try { return fn(); } catch (e) { warn.push(label + ': ' + e.message); return d; } };

function insights(q, group = PRIMARY, s0 = startMs, e0 = now) {
  const s = aws(['logs', 'start-query', '--log-group-name', group, '--start-time', String(Math.floor(s0 / 1000)), '--end-time', String(Math.floor(e0 / 1000)), '--query-string', q]);
  for (let i = 0; i < 40; i++) {
    const r = aws(['logs', 'get-query-results', '--query-id', s.queryId]);
    if (r.status === 'Complete') return r.results.map(row => Object.fromEntries(row.map(f => [f.field, f.value])));
    if (r.status === 'Failed' || r.status === 'Cancelled') throw new Error('Insights ' + r.status);
    sleep(1500);
  }
  throw new Error('Insights timeout');
}
function groupExists(g) {
  return tryd('probe ' + g, () => {
    const r = aws(['logs', 'describe-log-groups', '--log-group-name-prefix', g, '--query', 'logGroups[].logGroupName']);
    return Array.isArray(r) && r.includes(g);
  }, false);
}
// Last event ANY time (not window-bounded) -- turns "0 rows in window" into a datable fact:
// a live-but-quiet surface reports when it last spoke instead of being mislabeled "not deployed".
function lastEventMs(g) {
  return tryd('last-event ' + g, () => {
    const r = aws(['logs', 'describe-log-streams', '--log-group-name', g, '--order-by', 'LastEventTime',
      '--descending', '--max-items', '1', '--query', 'logStreams[0].lastEventTimestamp']);
    return typeof r === 'number' ? r : null;
  }, null);
}
const agoWords = (ms) => {
  if (ms == null) return null;
  const h = (now - ms) / 3600000;
  return h < 1 ? Math.max(1, Math.round(h * 60)) + 'm ago' : h < 48 ? h.toFixed(1) + 'h ago' : Math.round(h / 24) + 'd ago';
};

// Athena reads the durable sinks: the prod event lake (logon_telemetry, us-west-1, every event since
// 2026-07-10) for the 4-week baselines, and the WAF logs (efw_waf_logs, us-east-1) for the edge layer.
// Rows come back as objects keyed by column name.
function athena(sql, { region = REGION, workgroup = 'logon-telemetry' } = {}) {
  const id = aws(['athena', 'start-query-execution', '--query-string', sql, '--work-group', workgroup], region).QueryExecutionId;
  for (let i = 0; i < 120; i++) {
    const st = aws(['athena', 'get-query-execution', '--query-execution-id', id], region).QueryExecution.Status;
    if (st.State === 'SUCCEEDED') {
      // the CLI follows NextToken itself, so this is every row; row 0 is the header
      const [head, ...rows] = aws(['athena', 'get-query-results', '--query-execution-id', id], region).ResultSet.Rows.map(r => r.Data.map(c => c.VarCharValue));
      return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
    }
    if (st.State === 'FAILED' || st.State === 'CANCELLED') throw new Error(`Athena ${st.State}: ${(st.StateChangeReason || '').slice(0, 160)}`);
    sleep(2000);
  }
  throw new Error('Athena timeout');
}

// ---- gather: unified per-system event sources ----
const serverRows = [], beaconRows = [], beaconFailRows = [], rlRows = [], siteRows = [];
let serverDayRows = [];
for (const src of SOURCES) {
  src.exists = groupExists(src.group);
  if (!src.exists) continue;
  const g = src.group, sf = src.system;
  const tag = rows => { for (const r of rows) if (!r.system) r.system = sf; return rows; };
  const srvRows = tag(tryd(g + ' server', () => insights(`filter type='turnstile' and ${BLOT} | stats count() as n by system, endpoint, outcome, allowed`, g), []));
  src.serverN = srvRows.reduce((a, r) => a + (+r.n || 0), 0);
  serverRows.push(...srvRows);
  beaconRows.push(...tag(tryd(g + ' beacon', () => insights(`filter type='widget' and ${BLOT} | stats count() as n by system, action, event`, g), [])));
  beaconFailRows.push(...tag(tryd(g + ' beacon-fail', () => insights(`filter type='widget' and event='failed' and ${BLOT} | stats count() as n by system, action, reason | sort n desc`, g), [])));
  rlRows.push(...tag(tryd(g + ' ratelimit', () => insights(`filter type='ratelimit' and ${BLOT} | stats count() as n by system, action`, g), [])));
  siteRows.push(...tag(tryd(g + ' sites', () => insights(`filter type='turnstile' and ${BLOT} | stats count() as n by system, hostname, config, targetState, outcome | sort n desc | limit 80`, g), [])));
  if (src.primary) serverDayRows = tag(tryd(g + ' by-day', () => insights(`filter type='turnstile' and ${BLOT} | stats count() as n by outcome, bin(1d) as day | sort day asc`, g), []));
}
const alarms = tryd('alarms', () => (aws(['cloudwatch', 'describe-alarms', '--alarm-names', 'logon-widget-failed-spike', 'logon-verify-absent-spike']).MetricAlarms || []).map(a => ({ name: a.AlarmName, state: a.StateValue })), []);
const cfRowsRaw = tryd('CF issuance', () => {
  const { account_id, api_token } = JSON.parse(aws(['secretsmanager', 'get-secret-value', '--secret-id', 'cloudflare/api', '--query', 'SecretString']));
  const body = execFileSync('curl', ['-s', '-H', `Authorization: Bearer ${api_token}`, '-H', 'Content-Type: application/json',
    '--data', JSON.stringify({ query: `{ viewer { accounts(filter:{accountTag:"${account_id}"}) { turnstileAdaptiveGroups(limit:200, filter:{date_geq:"${iso(cfStartMs).slice(0, 10)}"}) { count dimensions { action } } } } }` }),
    'https://api.cloudflare.com/client/v4/graphql'], { encoding: 'utf8', maxBuffer: 32 << 20 });
  const j = JSON.parse(body); if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 120));
  return ((((j.data || {}).viewer || {}).accounts || [])[0] || { turnstileAdaptiveGroups: [] }).turnstileAdaptiveGroups;
}, []);

// ---- twproxy PRE-GATE (feedback surface) — plain-text log group, full retained window ----
const twG = (label, q) => tryd('twproxy ' + label, () => insights(q, TWGROUP, twStartMs, now), []);
const twStartRows = twG('start', `filter @message like /Start request/ | stats count() as n`);
const twOutcomeRows = twG('outcome', `parse @message /Turnstile outcome: (?<oc>[A-Za-z]+)/ | filter ispresent(oc) | stats count() as n by oc | sort n desc`);
const twExitRows = twG('exits', `parse @message /Exit: (?<ex>[A-Za-z][A-Za-z ]*\\([^)]*\\)|[A-Za-z]+)/ | filter ispresent(ex) | stats count() as n by ex | sort n desc | limit 20`);
const twSqliRows = twG('sqli', `parse @message /Exit: Invalid validationType (?<vt>.+)$/ | filter ispresent(vt) | stats count() as n by vt | sort n desc | limit 12`);
const twModeRows = twG('mode', `parse @message /observe=(?<obs>True|False)/ | filter ispresent(obs) | stats count() as n, latest(@timestamp) as t by obs`);
const twRobotLatest = twG('robot-latest', `filter @message like /think you.re a robot/ | stats latest(@timestamp) as t`);

const twTotal = +((twStartRows[0] || {}).n || 0);
const twExits = twExitRows.map(r => ({ ex: r.ex, n: +r.n }));
const twExitTotal = twExits.reduce((a, e) => a + e.n, 0);
const twRobot = twExits.filter(e => /robot/i.test(e.ex)).reduce((a, e) => a + e.n, 0);
const twReached = twOutcomeRows.reduce((a, r) => a + (+r.n), 0);
const twPass = twOutcomeRows.filter(r => /pass/i.test(r.oc)).reduce((a, r) => a + (+r.n), 0);
const twSqli = twSqliRows.map(r => ({ vt: r.vt, n: +r.n })).filter(r => /select|union|sleep|if\(|now\(|sysdate|char\(|concat|--|;|'|\bor\b|\band\b|=/i.test(r.vt));
const twSqliTotal = twSqli.reduce((a, r) => a + r.n, 0);
const twHostile = Math.max(0, twTotal - twReached);
const twHostilePct = twTotal ? Math.round(twHostile * 100 / twTotal) : null;
const twMode = { observe: 0, require: 0 };
let tObsTrue = 0, tObsFalse = 0;
for (const r of twModeRows) { if (r.obs === 'True') { twMode.observe += +r.n; tObsTrue = +r.t || 0; } else { twMode.require += +r.n; tObsFalse = +r.t || 0; } }
const tRobot = (twRobotLatest[0] && +twRobotLatest[0].t) || 0;
const tRequireSig = Math.max(tObsFalse, tRobot);
const twModeLive = (!tObsTrue && !tRequireSig) ? 'unknown' : (tRequireSig >= tObsTrue ? 'Require' : 'Observe');

// ---- baselines: the same per-form counts for each of the 4 weeks before this window (prod lake) ----
const DAY = 86400000, WEEK = 7 * DAY, baseStartMs = startMs - 4 * WEEK;
const athDate = (ms) => iso(ms - DAY).slice(0, 10).replace(/-/g, '/');   // partition filter, one day early to be safe
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
const tsMs = 'to_unixtime(from_iso8601_timestamp(ts)) * 1000';
const baseRows = ENV !== 'prod' ? [] : tryd('lake baseline', () => athena(`SELECT lower(regexp_replace(coalesce(endpoint, action), '([a-z])([A-Z])', '$1-$2')) AS ep,
  CAST(floor((${startMs} - ${tsMs}) / ${WEEK}) AS integer) AS k,
  sum(CASE WHEN type = 'turnstile' AND outcome = 'pass' THEN 1 ELSE 0 END) AS pass,
  sum(CASE WHEN type = 'turnstile' AND outcome = 'absent' AND allowed THEN 1 ELSE 0 END) AS absent_ok,
  sum(CASE WHEN type = 'widget' AND event = 'failed' AND reason = 'unsolved' THEN 1 ELSE 0 END) AS unsolved,
  sum(CASE WHEN type = 'widget' AND event = 'failed' AND reason <> 'unsolved' THEN 1 ELSE 0 END) AS werr,
  sum(CASE WHEN type = 'ratelimit' THEN 1 ELSE 0 END) AS rl429
  FROM logon_telemetry.events
  WHERE dt >= '${athDate(baseStartMs)}' AND ${tsMs} >= ${baseStartMs} AND ${tsMs} < ${startMs} AND NOT regexp_like(coalesce(ua, ''), 'curl') AND coalesce(ip, '') <> '${HOUSE_IP}'
  GROUP BY 1, 2`), []);
const haveBase = baseRows.length > 0;
// Distinct visitors this window: one stuck widget beacons once per Submit press, so one person can fill a
// week's count alone (2026-11-24: one mi.db101.org user, 11 presses, made the report YELLOW). Widget beacons
// carry no IP, so a visitor there is host + user agent + day.
const visRows = ENV !== 'prod' ? [] : tryd('lake visitors', () => athena(`SELECT lower(regexp_replace(coalesce(endpoint, action), '([a-z])([A-Z])', '$1-$2')) AS ep,
  count(DISTINCT CASE WHEN type = 'widget' AND event = 'failed' AND reason <> 'unsolved' THEN concat(coalesce(hostname, ''), '|', coalesce(ua, ''), '|', dt) END) AS werr_v,
  count(DISTINCT CASE WHEN type = 'turnstile' AND outcome = 'absent' AND allowed THEN coalesce(ip, rid) END) AS absent_ok_v
  FROM logon_telemetry.events
  WHERE dt >= '${athDate(startMs)}' AND ${tsMs} >= ${startMs} AND ${tsMs} < ${now} AND NOT regexp_like(coalesce(ua, ''), 'curl') AND coalesce(ip, '') <> '${HOUSE_IP}'
  GROUP BY 1`), []);
const visitors = {};   // ep -> { werr_v, absent_ok_v }; empty (no gate) when the lake is unreachable
for (const r of visRows) visitors[r.ep] = { werr_v: +r.werr_v, absent_ok_v: +r.absent_ok_v };
const visNote = (ep, f) => visitors[ep] ? ` (${visitors[ep][f]} visitor${visitors[ep][f] === 1 ? '' : 's'})` : '';
const base = {};   // ep -> metric -> [week0..week3]
for (const r of baseRows) {
  const b = base[r.ep] = base[r.ep] || {};
  for (const f of ['pass', 'absent_ok', 'unsolved', 'werr', 'rl429']) { (b[f] = b[f] || [0, 0, 0, 0])[+r.k] = +r[f]; }
}
const baseMed = (ep, f) => (base[ep] && base[ep][f]) ? median(base[ep][f]) : 0;
const baseMedAll = (f) => median([0, 1, 2, 3].map(k => Object.values(base).reduce((a, b) => a + (b[f] ? b[f][k] : 0), 0)));

// ---- WAF edge layer (Athena, us-east-1): this window, plus the 4 weeks before for "a usual week" ----
const WAF = { region: 'us-east-1', workgroup: 'efw-diagnostics' };
const WAF_TABLE = `efw_waf_logs.waf_${ENV === 'prod' ? 'public' : 'preview2'}`;
const wafRows = tryd('WAF actions', () => athena(`SELECT CASE WHEN timestamp >= ${startMs} THEN -1 ELSE CAST(floor((${startMs} - timestamp) / ${WEEK}) AS integer) END AS k,
  action, count(*) AS n FROM ${WAF_TABLE}
  WHERE date >= '${athDate(baseStartMs)}' AND timestamp >= ${baseStartMs} AND timestamp < ${now} GROUP BY 1, 2`, WAF), []);
const wafRuleRows = tryd('WAF rules', () => athena(`SELECT terminatingruleid AS rule, count(*) AS n FROM ${WAF_TABLE}
  WHERE date >= '${athDate(startMs)}' AND timestamp >= ${startMs} AND timestamp < ${now} AND action = 'BLOCK' GROUP BY 1 ORDER BY 2 DESC`, WAF), []);
const wafNow = {}; for (const r of wafRows) if (r.k === '-1') wafNow[r.action] = +r.n;
const wafBlockMed = median([0, 1, 2, 3].map(k => +((wafRows.find(r => +r.k === k && r.action === 'BLOCK') || {}).n || 0)));
// rule -> plain words a client understands; Count-mode rules never BLOCK, so they cannot appear here
const WAF_GROUPS = [
  [/^SensitivePaths$/, 'probing for admin pages and sensitive files'],
  [/IpReputation|Blocklist/, 'from known-malicious or blocklisted IP addresses'],
  [/CommonRuleSet|KnownBadInputs|SQLi|Windows|AdminProtection/, 'exploit attempts (injection, malformed or malicious requests)'],
  [/RateLimit/, 'request floods (rate limits)'],
];
const wafByGroup = {};
for (const r of wafRuleRows) { const g = (WAF_GROUPS.find(([re]) => re.test(r.rule || '')) || [, 'other rules'])[1]; wafByGroup[g] = (wafByGroup[g] || 0) + (+r.n); }

// ---- accounts (opt-in --accounts): ground truth from logon2.AspNetUsers via SSM ----
const PRE_TURNSTILE = ['2026-04-01', '2026-06-30'];   // the widget published 2026-06-30: the before-Turnstile account baseline
const acct = ACCOUNTS ? tryd('accounts', gatherAccounts, null) : null;

// ---- shape: unified, data-driven ----
const cfByEp = {}; for (const r of cfRowsRaw) { const ep = (r.dimensions.action || '').toLowerCase(); cfByEp[ep] = (cfByEp[ep] || 0) + r.count; }
const beaconByAction = {};   // ep -> {solved,failed}
for (const r of beaconRows) { const ep = (r.action || 'other'); const b = beaconByAction[ep] = beaconByAction[ep] || { solved: 0, failed: 0 }; b[r.event] = (b[r.event] || 0) + (+r.n); }
const reasonByAction = {};   // ep -> {reason:n}
for (const r of beaconFailRows) { const ep = (r.action || 'other'); const m = reasonByAction[ep] = reasonByAction[ep] || {}; const k = r.reason || '(none)'; m[k] = (m[k] || 0) + (+r.n); }
const serverByKey = {};      // "system|ep" -> {outcome:{a,b}}
const serverOf = {};         // ep -> system (discovered from whichever group's server events name it)
for (const r of serverRows) { const ep = r.endpoint || 'other'; const key = r.system + '|' + ep; const s = serverByKey[key] = serverByKey[key] || {}; const oc = s[r.outcome] = s[r.outcome] || { a: 0, b: 0 }; if (r.allowed === '0' || r.allowed === 'false') oc.b += +r.n; else oc.a += +r.n; if (!serverOf[ep]) serverOf[ep] = r.system; }
const rlByEp = {};           // ep -> 429 count (Logon only today)
// rate-limit events name the action in CamelCase (RegisterProvisional -> register-provisional)
for (const r of rlRows) { const ep = (r.action || 'other').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase(); rlByEp[ep] = (rlByEp[ep] || 0) + (+r.n); }

const systemsWithServer = [...new Set(serverRows.map(r => r.system))].sort(sysSort);

// ---- why is a surface silent? NOT-DEPLOYED vs LIVE-BUT-QUIET (never conflate the two) ----
// A group that exists but returned 0 verifies in the window is a TRUSTWORTHY ZERO -- the emitter
// shipped, the surface was simply unused. Only a group that does not exist is "not yet deployed".
const missingGroups = SOURCES.filter(s => !s.exists).map(s => s.group);
const idleGroups = SOURCES.filter(s => s.exists && !s.serverN)
  .map(s => ({ group: s.group, lastMs: lastEventMs(s.group) }));
const silentServerVal = missingGroups.length ? 'awaiting' : 'zero';
// copy for a form whose server stage produced nothing in the window (defined as a function: `esc`
// lands further down the file, so this must evaluate at render time, not here)
function silentServerNote() {
  if (missingGroups.length) return `server telemetry pending -- producer group not yet deployed (${esc(missingGroups.join(', '))})`;
  const idle = idleGroups.map(x => `<code>${esc(x.group)}</code>${x.lastMs ? ` (last event ${esc(iso(x.lastMs).slice(0, 16).replace('T', ' '))}Z, ${esc(agoWords(x.lastMs))})` : ' (no events ever)'}`).join(', ');
  return `no verifies in window -- every producer group is live${idle ? `: ${idle}` : ''}. Trustworthy zero, not a gap.`;
}
// live mode from the authoritative `mode` field on the primary (Logon) plane. The fleet rolls
// Observe→Enforce per site, so the window is often MIXED — reflect the split, and treat Enforce as
// "live" (fail/absent actually 403'd) if ANY Enforce verify or any blocked event is present.
const modeRows = tryd('mode', () => insights(`filter type='turnstile' and ${BLOT} | stats count() as n by mode`, PRIMARY), []);
const modeCounts = {}; for (const r of modeRows) modeCounts[r.mode || '?'] = (modeCounts[r.mode || '?'] || 0) + (+r.n);
const enfN = modeCounts.Enforce || 0, obsN = modeCounts.Observe || 0, modeTot = enfN + obsN;
const anyBlock = serverRows.some(r => (r.allowed === '0' || r.allowed === 'false'));
const enforceActive = enfN > 0 || anyBlock;
const modeWord = (enfN && obsN) ? `Observe→Enforce (${Math.round(enfN * 100 / modeTot)}% Enforce)` : enfN ? 'Enforce' : obsN ? 'Observe' : (anyBlock ? 'Enforce' : 'Observe');

// all endpoints seen anywhere (discovered from data)
const allEps = [...new Set([...Object.keys(beaconByAction), ...Object.keys(reasonByAction), ...Object.keys(cfByEp), ...serverRows.map(r => r.endpoint || 'other')])]
  .filter(e => e && e !== 'other').sort(epSort);

// aggregate a flow model over a set of endpoints
function collect(eps) {
  let cf = 0, solved = 0, failed = 0, mountFail = 0, pass = 0, fail = 0, rl = 0, byp = 0, absent = 0, absentBlock = 0, failBlock = 0, block = 0, rl429 = 0;
  const reasons = {};
  for (const ep of eps) {
    cf += cfByEp[ep] || 0;
    const b = beaconByAction[ep] || {}; solved += b.solved || 0; failed += b.failed || 0;
    for (const [k, n] of Object.entries(reasonByAction[ep] || {})) { if (MOUNTFAIL.has(k)) mountFail += n; else reasons[k] = (reasons[k] || 0) + n; }
    const sk = serverOf[ep]; if (sk) {
      const s = serverByKey[sk + '|' + ep] || {}; const g = oc => s[oc] || { a: 0, b: 0 };
      pass += g('pass').a + g('pass').b; fail += g('fail').a + g('fail').b; rl += g('pass-ratelimited').a + g('pass-ratelimited').b;
      byp += g('bypassed-auth').a + g('bypassed-auth').b; absent += g('absent').a + g('absent').b; absentBlock += g('absent').b; failBlock += g('fail').b;
      for (const oc of Object.keys(s)) block += s[oc].b;
    }
    rl429 += rlByEp[ep] || 0;
  }
  const beaconTot = solved + failed, mounted = beaconTot - mountFail;
  const reasonsArr = Object.entries(reasons).map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n);
  return { eps, cf, beaconTot, mounted, mountFail, solved, failed, reasons: reasonsArr, pass, fail, rl, byp, absent, absentBlock, failBlock, block, rl429, tokens: pass + fail + rl };
}
const epsOf = (sys) => allEps.filter(ep => serverOf[ep] === sys);
const combined = collect(allEps);
const perSystemFlows = systemsWithServer.map(sys => ({ sys, m: collect(epsOf(sys)) }));

// ---- verdict + prevention (auth = logon server surface) ----
const logonEps = epsOf('logon');
const v = collect(logonEps);
const vPass = v.pass, vFail = v.fail, vAbsent = v.absent, vRl = v.rl, vByp = v.byp, vBlocked = v.block, vRl429 = v.rl429;
const alarmFiring = alarms.some(a => a.state === 'ALARM');
const flags = [];   // threshold flags; folded into the Needs attention list below
if (alarmFiring) flags.push({ sev: 'critical', kind: 'report', msg: `A CloudWatch alarm is in ALARM state: ${alarms.filter(a => a.state === 'ALARM').map(a => a.name).join(', ')}.` });
if (vRl >= TH.ratelimitedRed) flags.push({ sev: 'critical', kind: 'attack', msg: `Cloudflare's global rate-limit let ${vRl} submissions through without a full check. That can be weaponized; consider turning Turnstile.AllowRateLimited off.` });
if (vFail > TH.failRed) flags.push({ sev: 'critical', kind: 'users', msg: `${vFail} Logon submissions failed the server check (invalid or expired token), above ${TH.failRed}.` });
if (vAbsent > TH.absentYellow) flags.push({ sev: 'warning', kind: 'attack', msg: `${vAbsent} tokenless submissions on Logon forms (above ${TH.absentYellow}); ${enforceActive ? 'the server gate 403s these' : 'the server gate would 403 these under Enforce'}.` });

const preventClient = logonEps.reduce((a, ep) => a + (beaconByAction[ep] ? beaconByAction[ep].failed || 0 : 0), 0);
const preventClientAll = combined.failed;
const preventServer = vAbsent + vFail;
const allowedHuman = vPass + vRl + vByp;
const preventedTotal = preventClient + preventServer;
const preventRate = (allowedHuman + preventedTotal) ? Math.round(preventedTotal * 100 / (allowedHuman + preventedTotal)) : null;

// cross-surface tokenless (absent) — per system, from server events (bypass = the obvious bot signal)
const absentBySystem = systemsWithServer.map(sys => { const m = collect(epsOf(sys)); return { sys, absent: m.absent, block: m.absentBlock }; }).filter(x => x.absent);
const absentTotal = absentBySystem.reduce((a, x) => a + x.absent, 0);
// Tokenless is two different things: on Logon forms it is the bot pattern and is 403'd; on Share/PDF
// (reachable only after a full Estimator walk) it is a real user's widget failing, soft-allowed by design.
const absentBlocked = combined.absentBlock, absentAllowed = absentTotal - absentBlocked;
const absentAllowedBy = allEps.map(ep => { const s = serverByKey[serverOf[ep] + '|' + ep] || {}; return { ep, n: s.absent ? s.absent.a : 0 }; }).filter(x => x.n);
const absentAllowedSub = absentAllowedBy.length ? 'soft-allowed: ' + absentAllowedBy.map(x => `${x.ep} ${x.n}`).join(', ') : 'none';
// reader-facing names for server outcomes (the event field values are internal)
const OC_LABEL = { pass: 'pass', 'pass-ratelimited': 'rate-limit pass', 'bypassed-auth': 'trusted caller', fail: 'fail', absent: 'no token' };
const ocLabel = (k) => OC_LABEL[k] || k;
const logonFormsWord = `Logon forms${logonEps.length ? ' (' + logonEps.join(', ') + ')' : ''}`;
const twDays = TW_HOURS / 24, winWords = HOURS % 24 ? `${HOURS}h` : `${HOURS / 24} days`;

// ===== what the report is for (Jack, 2026-10-22): (1) what needs action -- real users in trouble, attacks
// getting through; (2) bottom lines safe to tell clients. Every other section is supporting detail.
const ATTACK_FORMS = new Set(['register', 'forgot', 'resend', 'register-provisional']);   // bot targets: a failure elsewhere is a person
const scale = HOURS / 168;   // baselines are whole weeks
const usual = (med) => Math.round(med * scale);
const over = (cur, med) => cur >= TH.minCount && cur > 2 * med * scale;   // well above its usual week
const winUnit = HOURS === 168 ? 'week' : winWords;
// the press baseline bounds visitors from above, so visitors over it is a real rise
const overVisitors = (ep, f, med) => visitors[ep] === undefined || over(visitors[ep][f], med);
const usualNote = (med) => haveBase ? ` A usual ${winUnit} has ${fmt(usual(med))}.` : '';
const attention = flags.slice();   // { sev, kind: users|attack|report, msg }
const flag = (kind, msg, sev = 'warning') => attention.push({ sev, kind, msg });
let realTrouble = 0;
for (const ep of allEps) {
  const m = reasonByAction[ep] || {};
  const errs = Object.entries(m).filter(([k]) => k !== 'unsolved');
  const errN = errs.reduce((a, [, n]) => a + n, 0);
  const s = serverByKey[serverOf[ep] + '|' + ep] || {}, g = oc => s[oc] || { a: 0, b: 0 };
  const passN = g('pass').a + g('pass').b, absentOk = g('absent').a, failN = g('fail').a + g('fail').b;
  const people = !ATTACK_FORMS.has(ep);
  realTrouble += errN + (people ? (m.unsolved || 0) + absentOk : 0);
  if (over(errN, baseMed(ep, 'werr')) && overVisitors(ep, 'werr_v', baseMed(ep, 'werr'))) flag('users', `${ep}: ${errN} widget errors${visNote(ep, 'werr_v')} (${errs.map(([k, n]) => `${k} ${n}`).join(', ')}). These are visitors whose browser could not get a token.${usualNote(baseMed(ep, 'werr'))}`);
  if (people && over(m.unsolved || 0, baseMed(ep, 'unsolved'))) flag('users', `${ep}: ${m.unsolved} visitors stuck on an unsolved widget. Bots do not use this form, so these are people.${usualNote(baseMed(ep, 'unsolved'))}`);
  if (people && over(absentOk, baseMed(ep, 'absent_ok')) && overVisitors(ep, 'absent_ok_v', baseMed(ep, 'absent_ok'))) flag('users', `${ep}: ${absentOk} submissions${visNote(ep, 'absent_ok_v')} arrived with no token and were let through: the widget failed for real users.${usualNote(baseMed(ep, 'absent_ok'))}`);
  if (!people && absentOk) flag('attack', `${ep}: ${absentOk} tokenless submissions were let through on a form bots target. The server gate should refuse these.`, 'critical');
  if (failN >= TH.minCount && failN <= TH.failRed) flag('users', `${ep}: ${failN} submissions failed the server check (invalid or expired token). Usually a slow visitor's token expiring; a bot replaying tokens looks the same.`);
  const med = baseMed(ep, 'pass');
  if (haveBase && med >= TH.silenceMinMedian && passN < TH.silenceRatio * med * scale) flag('users', `${ep}: only ${passN} successful submissions against a usual ${fmt(usual(med))}. A broken widget or form looks like this: people stop arriving rather than erroring.`, 'critical');
}
const rl429N = Object.values(rlByEp).reduce((a, n) => a + n, 0);
if (over(rl429N, baseMedAll('rl429'))) flag('users', `${rl429N} Logon requests were rate-limited (429). People behind a shared office or agency IP can hit this.${usualNote(baseMedAll('rl429'))}`);
if (acct && acct.win.dottrick + acct.win.susptld) flag('attack', `${acct.win.dottrick + acct.win.susptld} new accounts look bot-made (dot-trick gmail ${acct.win.dottrick}, suspicious domain ${acct.win.susptld}). Something got past both gates; check logon2.AspNetUsers.`, 'critical');
if (twModeLive === 'Observe') flag('attack', 'twproxy logs show Turnstile in Observe mode: bots that fail the feedback-form check are being let through.', 'critical');
if (ENV === 'prod' && !haveBase) flag('report', 'No 4-week baseline from the event lake, so the "usual week" comparisons and the silence check are off this run.');
if (warn.length) flag('report', `Report incomplete: ${warn.length} data source(s) failed (see Data warnings at the end of the full report).`);

const unsolvedAttack = [...ATTACK_FORMS].reduce((a, ep) => a + ((reasonByAction[ep] || {}).unsolved || 0), 0);
const acctGarbage = acct ? acct.win.dottrick + acct.win.susptld : null;
const acctBaseWeekly = acct ? (acct.base.dottrick + acct.base.susptld) * WEEK / (Date.parse(PRE_TURNSTILE[1]) - Date.parse(PRE_TURNSTILE[0])) : null;
const bottom = [];   // HTML strings: numbers via fmt, all other text static
if (wafNow.BLOCK != null) bottom.push(`AWS WAF blocked <b>${fmt(wafNow.BLOCK)}</b> requests at the edge before they reached any site${wafBlockMed ? ` (a usual ${winUnit}: ${fmt(usual(wafBlockMed))})` : ''}:<br>${Object.entries(wafByGroup).sort((a, b) => b[1] - a[1]).map(([g, n]) => `&nbsp;&nbsp;${fmt(n)} ${esc(g)}`).join('<br>')}`);
bottom.push(`Turnstile refused <b>${fmt(combined.block)}</b> automated form submissions outright (no valid token, answered 403).`);
// not "bots stopped": each Submit press on a stuck widget beacons again, and on 2026-09-14 most unsolved
// beacons came from ordinary phones (memory: turnstile-unsolved-client-gate). Quote it as presses, not attackers.
bottom.push(`<b>${fmt(unsolvedAttack)}</b> sign-up and password-reset submissions were held back because the browser did not pass the bot check (counts button presses, not people; includes some real visitors).`);
if (twTotal) bottom.push(`Feedback form: <b>${fmt(twHostile)}</b> junk or attack requests rejected${twSqliTotal ? `, including ${fmt(twSqliTotal)} SQL-injection probes` : ''} (last ${twDays} days).`);
if (acct) bottom.push(`<b>${fmt(acctGarbage)}</b> bot-pattern accounts created in the last ${winWords}, against about <b>${fmt(Math.round(acctBaseWeekly * scale))}</b> a ${winUnit} before Turnstile (${fmt(acct.win.total)} accounts created in all).`);
bottom.push(`Real people who hit a problem: about <b>${fmt(realTrouble)}</b> (widget errors, or stuck on a form bots do not use).`);

const verdict = attention.some(f => f.sev === 'critical') ? 'critical' : attention.length ? 'warning' : 'good';
const verdictText = { good: 'GREEN -- nothing needs action', warning: `YELLOW -- ${attention.length} item(s) to look at`, critical: 'RED -- action needed' }[verdict];

// per-target-site attribution (§5d): group turnstile events by hostname (+ config / targetState)
const siteAgg = {};
for (const r of siteRows) {
  const host = r.hostname || '(none)';
  const extra = r.config || r.targetState || '';
  const key = host + '' + r.system + '' + extra;
  const a = siteAgg[key] = siteAgg[key] || { host, system: r.system, extra, total: 0, absent: 0, fail: 0, pass: 0 };
  const n = +r.n; a.total += n;
  if (r.outcome === 'absent') a.absent += n; else if (r.outcome === 'fail') a.fail += n; else if (/pass/.test(r.outcome || '')) a.pass += n;
}
const sites = Object.values(siteAgg).sort((a, b) => (b.absent + b.fail) - (a.absent + a.fail) || b.total - a.total).slice(0, 16);

// ---- render helpers ----
const pct = (a, b) => b ? Math.round(a * 100 / b) + '%' : '—';
const days = [...new Set(serverDayRows.map(r => (r.day || '').slice(0, 10)))].sort();
const OUTCOMES = ['pass', 'absent', 'fail', 'pass-ratelimited', 'bypassed-auth'];
const OC = { pass: 'var(--s2)', absent: 'var(--s3)', fail: 'var(--s6)', 'pass-ratelimited': 'var(--s5)', 'bypassed-auth': 'var(--s1)' };
const tile = (l, val, s, sev) => `<div class="tile ${sev || ''}"><div class="tile-val">${val}</div><div class="tile-lbl">${esc(l)}</div>${s ? `<div class="tile-sub">${esc(s)}</div>` : ''}</div>`;

// ===== §5a STAGE FLOW DIAGRAM (inline SVG) =====
// Fixed small topology, hand-rolled: 4 stage nodes L→R, quantified flow-through arrows, one labeled
// exit arrow per drop-off (not-loaded at [2]; each beacon reason at [3]; 403 + 429 at [4]), and the
// tokenless/absent bypass entering DIRECTLY at [4]. Renders identically in browser + PDF (Chromium).
function flowSvg(title, m, note) {
  const W = 980;
  // node geometry — 4 stages L→R, generous inter-node gaps so connector labels never touch a box
  const NODES = [
    { x: 14, w: 138, tier: 'CF issued', sub: 'adaptiveGroups', val: m.cf, accent: '#86b6ef' },
    { x: 244, w: 138, tier: 'widget mounted', sub: 'beacon', val: m.mounted, accent: '#5598e7' },
    { x: 474, w: 138, tier: 'challenge solved', sub: 'token issued', val: m.solved, accent: '#2a78d6' },
    { x: 706, w: 160, tier: 'server receipt', sub: 'turnstile verify', val: m.tokens + m.absent, accent: '#184f95' },
  ];
  const nh = 60, ntop = 30, ncy = ntop + nh / 2, base = ntop + nh;  // base = node bottom edge
  const cx = n => n.x + n.w / 2, rt = n => n.x + n.w;
  const n4 = NODES[3];
  const maxVal = Math.max(1, ...NODES.map(n => n.val));
  // vertical bands below the nodes
  const reasons = m.reasons.slice(0, 5);
  const listTop = base + 26, rowH = 17;
  const bottomOfReasons = reasons.length ? listTop + (reasons.length - 1) * rowH : (m.mountFail ? base + 41 : base + 12);
  const bottomOfServer = base + 16 + 49 + (m.rl429 ? 17 : 0);
  const H = Math.max(184, Math.ceil(Math.max(bottomOfReasons, bottomOfServer, m.mountFail ? base + 41 : 0, m.absent ? base + 122 : 0)) + 14);
  let s = `<svg viewBox="0 0 ${W} ${H}" class="flow-svg" role="img" aria-label="${esc(title)} stage flow" preserveAspectRatio="xMidYMid meet">`;
  s += `<defs><marker id="ah" markerWidth="9" markerHeight="9" refX="6.5" refY="3.2" orient="auto" markerUnits="userSpaceOnUse"><path d="M0,0 L7,3.2 L0,6.4 Z" fill="context-stroke"/></marker></defs>`;
  // stage-connector arrows (flow-through) — short labels centered in the wide gap
  const conn = (a, b, count, pctStr) => {
    const x1 = rt(a) + 3, x2 = b.x - 5, y = ncy, mid = (x1 + x2) / 2;
    s += `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="var(--ink2)" stroke-width="2" marker-end="url(#ah)"/>`;
    s += `<text x="${mid}" y="${y - 7}" text-anchor="middle" class="fl-flow">${esc(count)}</text>`;
    if (pctStr) s += `<text x="${mid}" y="${y + 14}" text-anchor="middle" class="fl-note">${esc(pctStr)}</text>`;
  };
  conn(NODES[0], NODES[1], fmt(m.beaconTot), m.cf ? pct(m.beaconTot, m.cf) + ' issued' : '');
  conn(NODES[1], NODES[2], fmt(m.solved), 'solved');
  conn(NODES[2], NODES[3], fmt(m.solved), '→token');
  // nodes
  for (const n of NODES) {
    const bw = Math.max(6, Math.round((n.w - 24) * Math.sqrt(n.val) / Math.sqrt(maxVal)));
    s += `<rect x="${n.x}" y="${ntop}" width="${n.w}" height="${nh}" rx="9" fill="var(--surface)" stroke="var(--ring)"/>`;
    s += `<rect x="${n.x + 9}" y="${ntop + 1}" width="${n.w - 18}" height="3" rx="1.5" fill="${n.accent}"/>`;
    s += `<text x="${cx(n)}" y="${ntop - 8}" text-anchor="middle" class="fl-tier">${esc(n.tier)}</text>`;
    s += `<text x="${cx(n)}" y="${ntop + 31}" text-anchor="middle" class="fl-val">${fmt(n.val)}</text>`;
    s += `<text x="${cx(n)}" y="${ntop + 48}" text-anchor="middle" class="fl-sub">${esc(n.sub)}</text>`;
    s += `<rect x="${cx(n) - bw / 2}" y="${ntop + nh - 8}" width="${bw}" height="3" rx="1.5" fill="${n.accent}" opacity="0.6"/>`;
  }
  // [2] not-loaded (mount-fail) exit — orthogonal elbow: straight down the box's left edge, then a
  // right-angle turn pointing right at the cause label.
  if (m.mountFail) {
    const trunkX = NODES[1].x + 6, armX = trunkX + 16, ay = base + 22;
    s += `<line x1="${trunkX}" y1="${base}" x2="${trunkX}" y2="${ay}" stroke="var(--warning)" stroke-width="2"/>`;
    s += `<line x1="${trunkX}" y1="${ay}" x2="${armX}" y2="${ay}" stroke="var(--warning)" stroke-width="2" marker-end="url(#ah)"/>`;
    s += `<text x="${armX + 6}" y="${ay + 4}" text-anchor="start" class="fl-drop">not-loaded <tspan class="fl-n">${fmt(m.mountFail)}</tspan> <tspan class="fl-note">· mount fail</tspan></text>`;
  }
  // [3] challenge fail reasons — orthogonal "comb": one trunk straight down the box's left edge, with a
  // right-angle branch peeling off to point right at each cause label.
  if (reasons.length) {
    const trunkX = NODES[2].x + 6, armX = trunkX + 16;
    s += `<text x="${armX}" y="${base + 12}" class="fl-caption">challenge exits</text>`;
    const arms = reasons.map((r, i) => ({ r, ay: listTop + i * rowH - 4 }));
    const lastY = arms[arms.length - 1].ay;
    s += `<line x1="${trunkX}" y1="${base}" x2="${trunkX}" y2="${lastY}" stroke="var(--s6)" stroke-width="1.4" opacity="0.6"/>`;
    arms.forEach(({ r, ay }) => {
      s += `<line x1="${trunkX}" y1="${ay}" x2="${armX}" y2="${ay}" stroke="var(--s6)" stroke-width="1.4" opacity="0.6" marker-end="url(#ah)"/>`;
      s += `<text x="${armX + 6}" y="${ay + 4}" class="fl-reason"><tspan fill="var(--s6)">◆</tspan> ${esc(r.reason)} <tspan class="fl-n">${fmt(r.n)}</tspan></text>`;
    });
  }
  // [4] server outcome split + exits (403 block, 429 rate-limit), stacked under node 4
  const splitY = base + 16, sx = n4.x, sw = n4.w;
  const segs = [{ n: m.pass, c: 'var(--s2)', t: 'pass' }, { n: m.rl, c: 'var(--s5)', t: 'pass-rl' }, { n: m.byp, c: 'var(--s1)', t: 'bypassed' }, { n: m.fail, c: 'var(--s6)', t: 'fail' }].filter(x => x.n);
  const stot = segs.reduce((a, x) => a + x.n, 0) || 1;
  s += `<text x="${sx}" y="${splitY - 1}" class="fl-caption">verify outcomes</text>`;
  let ox = sx;
  for (const g of segs) { const gw = Math.max(3, sw * g.n / stot); s += `<rect x="${ox}" y="${splitY + 4}" width="${Math.max(2, gw - 2)}" height="9" rx="2" fill="${g.c}"><title>${g.t}: ${g.n}</title></rect>`; ox += gw; }
  s += `<text x="${sx}" y="${splitY + 32}" class="fl-outk"><tspan fill="var(--s2)">●</tspan> allowed <tspan class="fl-n">${fmt(m.pass + m.rl + m.byp)}</tspan></text>`;
  const ex403 = m.block ? `<tspan fill="var(--critical)">■</tspan> 403'd <tspan class="fl-n">${fmt(m.block)}</tspan>` : `<tspan fill="var(--muted)">■</tspan> 403'd <tspan class="fl-n">0</tspan>`;
  s += `<text x="${sx}" y="${splitY + 49}" class="fl-outk">${ex403}</text>`;
  if (m.rl429) s += `<text x="${sx}" y="${splitY + 66}" class="fl-outk"><tspan fill="var(--critical)">▼</tspan> 429 rate-limit <tspan class="fl-n">${fmt(m.rl429)}</tspan></text>`;
  // [4] tokenless / absent bypass — a DISTINCT dashed inbound arrow entering node 4 from below (far
  // right, clear of the left-aligned outcome stack) — bots that skip [1]-[3] and POST straight to the server
  if (m.absent) {
    const ax = n4.x + n4.w - 24, py = base + 102, pw = 116;
    s += `<line x1="${ax}" y1="${py - 16}" x2="${ax}" y2="${base + 2}" stroke="var(--critical)" stroke-width="2" stroke-dasharray="4 2" marker-end="url(#ah)"/>`;
    s += `<rect x="${ax - pw / 2}" y="${py - 15}" width="${pw}" height="21" rx="10.5" fill="none" stroke="var(--critical)" stroke-dasharray="3 2"/>`;
    s += `<text x="${ax}" y="${py - 1}" text-anchor="middle" class="fl-bypass"><tspan fill="var(--critical)">⇧</tspan> absent <tspan class="fl-n">${fmt(m.absent)}</tspan></text>`;
    s += `<text x="${ax}" y="${py + 16}" text-anchor="middle" class="fl-note">tokenless — skips [1]–[3]${m.absentBlock ? ' · ' + fmt(m.absentBlock) + " 403'd" : ''}</text>`;
  }
  if (note) s += `<text x="${W - 6}" y="14" text-anchor="end" class="fl-note">${esc(note)}</text>`;
  s += `</svg>`;
  return s;
}

function flowSection() {
  const one = systemsWithServer.length <= 1;
  const modeTag = (enfN && obsN) ? `${Math.round(enfN * 100 / modeTot)}% Enforce` : modeWord;
  let body = '';
  if (!allEps.length) {
    body = `<div class="card"><p class="muted">No Turnstile events in the window across any source group.</p></div>`;
  } else if (one) {
    const sys = systemsWithServer[0] || 'logon';
    body = `<div class="card flow-card"><div class="flow-title">${esc(sys)} <span class="muted">— all active app surfaces (${esc(allEps.length)} forms)</span></div>${flowSvg(sys, combined, modeTag)}</div>`;
  } else {
    body = `<div class="card flow-card"><div class="flow-title">combined <span class="muted">— all surfaces</span></div>${flowSvg('combined', combined, modeTag)}</div>`;
    for (const f of perSystemFlows) body += `<div class="card flow-card"><div class="flow-title">${esc(f.sys)} <span class="muted">(${esc(f.m.eps.length)} forms · layer ${layerOf(f.sys)})</span></div>${flowSvg(f.sys, f.m)}</div>`;
  }
  // awaiting-data strips for configured systems with no server telemetry yet
  const awaiting = SYSTEMS_CONFIGURED.filter(s => !systemsWithServer.includes(s));
  if (awaiting.length) {
    body += `<div class="await-wrap">` + awaiting.map(sys => {
      const srcs = SOURCES.filter(x => x.system === sys);
      const missing = srcs.filter(x => !x.exists).map(x => x.group);
      const beaconOnly = allEps.filter(ep => !serverOf[ep] && (beaconByAction[ep] || reasonByAction[ep]));
      const bnote = (sys === 'estimator' || sys === 'twproxy') && beaconOnly.length ? ` · client-gate already visible via Logon beacon for ${beaconOnly.filter(ep => (sys === 'twproxy' ? ep === 'feedback' : ep === 'share' || ep === 'pdfshare')).join(', ') || 'shared forms'}` : '';
      const idle = srcs.map(x => idleGroups.find(i => i.group === x.group)).filter(i => i && i.lastMs);
      const quiet = idle.length ? ` (group live, no events in window -- last event ${esc(iso(idle[0].lastMs).slice(0, 16).replace('T', ' '))}Z, ${esc(agoWords(idle[0].lastMs))})` : ' (group present, no events in window)';
      return `<div class="await"><b>${esc(sys)}</b> -- ${missing.length ? `awaiting server telemetry (${esc(missing.join(', '))} not yet deployed)` : `no server verifies in window${quiet}`}${bnote}</div>`;
    }).join('') + `</div>`;
  }
  return body;
}

// ===== §5b lifecycle (data-driven; no hardcoded n/a) =====
function lifecycleRow(ep) {
  const b = beaconByAction[ep] || { solved: 0, failed: 0 };
  const bTot = (b.solved || 0) + (b.failed || 0);
  const sys = serverOf[ep];
  const cf = cfByEp[ep] || 0;
  const cfPct = (cf && bTot) ? (bTot * 100 / cf).toFixed(1) + '%' : '';
  const clientBar = bTot
    ? `<div class="sbar">${[{ n: b.solved, color: 'var(--s2)' }, { n: b.failed, color: 'var(--s6)' }].filter(x => x.n).map(x => `<div style="flex:${x.n};background:${x.color}"></div>`).join('') || '<div class="empty"></div>'}</div>`
    : `<div class="sbar"><div class="empty"></div></div>`;
  let serverCell;
  if (sys) {
    const s = serverByKey[sys + '|' + ep] || {};
    const g = oc => s[oc] || { a: 0, b: 0 };
    const tokens = g('pass').a + g('pass').b + g('fail').a + g('fail').b + g('pass-ratelimited').a + g('pass-ratelimited').b;
    const absent = g('absent').a + g('absent').b, block = Object.keys(s).reduce((a, oc) => a + s[oc].b, 0);
    const parts = [];
    for (const k of ['pass', 'pass-ratelimited', 'bypassed-auth']) { const t = g(k).a + g(k).b; if (t || k === 'pass') parts.push(`<span class="o ok" title="allowed"><b>●</b>${esc(ocLabel(k))} <em>${t}</em></span>`); }
    for (const k of ['fail', 'absent']) { const x = g(k); if (x.b) parts.push(`<span class="o blk" title="403'd"><b>■</b>${esc(ocLabel(k))} <em>${x.b}</em> 403'd</span>`); if (x.a) parts.push(`<span class="o enf" title="${enforceActive ? 'allowed this event' : 'allow now · 403 under Enforce'}${k === 'absent' ? ' · tokenless' : ''}"><b>◑</b>${esc(ocLabel(k))} <em>${x.a}</em></span>`); }
    const bar = [{ n: g('pass').a + g('pass').b, color: 'var(--s2)' }, { n: g('pass-ratelimited').a + g('pass-ratelimited').b, color: 'var(--s5)' }, { n: g('bypassed-auth').a + g('bypassed-auth').b, color: 'var(--s1)' }, { n: g('fail').a + g('fail').b, color: 'var(--s6)' }, { n: absent, color: 'var(--s3)' }].filter(x => x.n);
    serverCell = `<div class="lc-v">${fmt(tokens)}</div><div class="lc-s">tokens${absent ? ` · +${absent} tokenless` : ''}${block ? ` · <b style="color:var(--critical)">${block} 403'd</b>` : ''}</div>
      <div class="sbar">${bar.map(x => `<div style="flex:${x.n};background:${x.color}"></div>`).join('') || '<div class="empty"></div>'}</div>
      <div class="lc-out">${parts.join('')}</div>`;
  } else {
    // No server events for this endpoint IN WINDOW. That is NOT evidence the emitter is missing:
    // `serverOf` is discovered from in-window rows, so a live-but-unused surface lands here too.
    // Distinguish the two off `SOURCES[].exists` (same test flowSection uses) -- never claim
    // "not deployed" when every producer group is present and merely quiet.
    serverCell = `<div class="lc-v await-v">${silentServerVal}</div><div class="lc-s">${silentServerNote()}</div>`;
  }
  const badge = sys ? (sys === 'logon' ? '' : `<span class="tag">${esc(sys)}</span>`)
    : `<span class="tag await-tag">${missingGroups.length ? 'pending' : 'quiet'}</span>`;
  return `<div class="lc">
    <div class="lc-form">${esc(ep)}${badge}</div>
    <div class="lc-stage"><div class="lc-k">Cloudflare</div><div class="lc-v">${fmt(cf)}</div><div class="lc-s">issued</div><div class="sbar"><div style="flex:1;background:var(--s1)"></div></div></div>
    <div class="lc-arr">${cfPct}<span>&rarr;</span></div>
    <div class="lc-stage"><div class="lc-k">Client gate <i>widget</i></div><div class="lc-v">${fmt(bTot)}</div><div class="lc-s">${bTot ? Math.round((b.solved || 0) * 100 / bTot) + '% solved' : 'no beacons'}</div>
      ${clientBar}
      <div class="lc-out"><span class="o ok" title="solved → token → server"><b>✓</b>${b.solved || 0} →server</span><span class="o blk" title="failed → no token → blocked at client"><b>✗</b>${b.failed || 0} blocked</span></div></div>
    <div class="lc-arr"><span>&rarr;</span></div>
    <div class="lc-stage"><div class="lc-k">Server gate <i>${esc(sys || '…')}</i></div>${serverCell}</div>
  </div>`;
}

function trend() {
  if (!days.length) return '<p class="muted">No server-verify events in window.</p>';
  const per = days.map(d => { const o = {}; for (const r of serverDayRows.filter(x => (x.day || '').slice(0, 10) === d)) o[r.outcome] = +r.n; return { d, o, tot: OUTCOMES.reduce((a, oc) => a + (o[oc] || 0), 0) }; });
  return `<div class="days">${per.map(p => `<div class="day-col" title="${p.d}: ${p.tot}"><div class="day-stack" style="height:92px">
    ${OUTCOMES.filter(oc => p.o[oc]).map(oc => `<div style="flex:${p.o[oc]};background:${OC[oc]}" title="${oc}: ${p.o[oc]}"></div>`).join('') || '<div class="empty" style="flex:1"></div>'}
    </div><div class="day-lbl">${p.d.slice(5)}</div></div>`).join('')}</div>
    <div class="legend">${OUTCOMES.map(oc => `<span class="lg"><i style="background:${OC[oc]}"></i>${oc}</span>`).join('')}</div>`;
}

function prevBar() {
  const segs = [{ n: allowedHuman, color: 'var(--s2)', label: 'passed' }, { n: preventClient, color: 'var(--s6)', label: 'client-gate blocked' }, { n: preventServer, color: 'var(--s3)', label: 'server-gate (tokenless/invalid)' }];
  return `<div class="pbar">${segs.some(s => s.n) ? segs.filter(s => s.n).map(s => `<div style="flex:${s.n};background:${s.color}" title="${esc(s.label)}: ${s.n}"></div>`).join('') : '<div class="empty" style="flex:1"></div>'}</div>
    <div class="legend">${segs.map(s => `<span class="lg"><i style="background:${s.color}"></i>${esc(s.label)} <b>${s.n}</b></span>`).join('')}</div>`;
}

// §5c tokenless panel
function tokenlessSection() {
  return `<h2>Tokenless / direct-to-server <span class="muted">(the bot bypass — <code>outcome=absent</code>, all surfaces)</span></h2>
  <p class="sub">POSTs that carry no Turnstile token. On Logon forms that is the bot pattern (a direct POST that skipped the page) and the gate ${enforceActive ? "403s it" : 'will 403 it under Enforce'}. On Share/PDF, which a visitor reaches only after a full Estimator walk, a missing token means the widget failed for a real user; those are soft-allowed by design.</p>
  <div class="card"><div class="tiles">
    ${tile('no token, blocked', fmt(absentBlocked), "403'd", absentBlocked > TH.absentYellow ? 'warning' : absentBlocked ? '' : 'good')}
    ${tile('no token, let through', fmt(absentAllowed), absentAllowedSub)}
    ${absentBySystem.map(x => tile(esc(x.sys), fmt(x.absent), x.block ? `${x.block} 403'd` : 'all let through')).join('')}
  </div>
  </div>`;
}

// §5d per-target-site attack breakdown
function siteSection() {
  if (!sites.length) return `<h2>Per-target-site attack breakdown</h2><div class="card"><p class="muted">No per-hostname server events in the window.</p></div>`;
  const max = Math.max(1, ...sites.map(s => s.total));
  return `<h2>Per-target-site attack breakdown <span class="muted">(who is being attacked — by CF-signed hostname)</span></h2>
  <div class="card"><table><thead><tr><th>target site</th><th>surface</th><th class="n">verifies</th><th class="n">tokenless</th><th class="n">fail</th><th style="width:34%">volume</th></tr></thead><tbody>
  ${sites.map(s => `<tr>
    <td>${esc(s.host)}${s.extra ? ` <span class="pill">${esc(s.extra)}</span>` : ''}</td>
    <td>${esc(s.system)}</td>
    <td class="n">${fmt(s.total)}</td>
    <td class="n">${s.absent ? `<b style="color:var(--warning)">${fmt(s.absent)}</b>` : '·'}</td>
    <td class="n">${s.fail ? `<b style="color:var(--critical)">${fmt(s.fail)}</b>` : '·'}</td>
    <td><div class="hbar"><div style="width:${Math.max(2, Math.round(s.total / max * 100))}%;background:var(--s1)"></div></div></td>
  </tr>`).join('')}
  </tbody></table>
  <p class="muted" style="margin-top:8px">Attribution: Logon = CF-signed siteverify hostname; twproxy adds <code>config</code>, estimator adds <code>targetState</code> (shown as a pill).</p>
  </div>`;
}

// --accounts (opt-in): ground-truth account creation from logon2.AspNetUsers via SSM/DB
// ground truth: actual accounts created. Returns { daily, sum (30d), win (this window), base (before
// Turnstile) }; sum/win/base = { total, conf, dottrick, susptld }. Throws if SSM or the DB fails.
function gatherAccounts() {
  const INST = 'i-0997a73b08f6e5862';
  const sqlTs = (ms) => iso(ms).slice(0, 19).replace('T', ' ');
  const garbage = (where) => `Q "SELECT COUNT(*),SUM(CAST(EmailConfirmed AS int)),SUM(CASE WHEN Email LIKE '%@gmail.com' AND $dot THEN 1 ELSE 0 END),SUM(CASE WHEN $susp THEN 1 ELSE 0 END) FROM AspNetUsers WHERE ${where}"`;
  const ps = [
    "$j=(Get-SECSecretValue -SecretId 'efw/logon/db-production' -Region us-west-1).SecretString|ConvertFrom-Json",
    '$cs="Server=$($j.host),$($j.port);Database=$($j.database);User Id=$($j.username);Password=$($j.password);TrustServerCertificate=true;Connect Timeout=20"',
    '$cn=New-Object System.Data.SqlClient.SqlConnection $cs;$cn.Open()',
    'function Q($sql){$c=$cn.CreateCommand();$c.CommandTimeout=90;$c.CommandText=$sql;$r=$c.ExecuteReader();while($r.Read()){$o=@();for($i=0;$i -lt $r.FieldCount;$i++){$o+="$($r.GetValue($i))"};($o -join [char]9)};$r.Close()}',
    "$dot=\"(LEN(LEFT(Email,CHARINDEX('@',Email)-1))-LEN(REPLACE(LEFT(Email,CHARINDEX('@',Email)-1),'.','')))>=3\"",
    "$susp=\"(Email LIKE '%.ru' OR Email LIKE '%.xyz' OR Email LIKE '%.top' OR Email LIKE '%.click' OR Email LIKE '%.icu' OR Email LIKE '%.buzz')\"",
    '"DAILY"',
    'Q "SELECT CONVERT(varchar(10),Created,120),COUNT(*),SUM(CAST(EmailConfirmed AS int)) FROM AspNetUsers WHERE Created>=DATEADD(day,-30,GETUTCDATE()) GROUP BY CONVERT(varchar(10),Created,120) ORDER BY 1"',
    '"SUMMARY"', garbage('Created>=DATEADD(day,-30,GETUTCDATE())'),
    '"WINDOW"', garbage(`Created>='${sqlTs(startMs)}'`),
    '"BASE"', garbage(`Created>='${PRE_TURNSTILE[0]}' AND Created<'${PRE_TURNSTILE[1]}'`),
    '$cn.Close()',
  ].join("\n");
  const tmp = require('os').tmpdir() + '/soak-acct-' + process.pid + '.json';
  fs.writeFileSync(tmp, JSON.stringify({ commands: [ps] }));
  let out = null;
  try {
    const cid = execFileSync('aws', ['ssm', 'send-command', '--region', REGION, '--instance-ids', INST, '--document-name', 'AWS-RunPowerShellScript', '--parameters', 'file://' + tmp, '--query', 'Command.CommandId', '--output', 'text'], { encoding: 'utf8' }).trim();
    for (let i = 0; i < 40 && out == null; i++) {
      sleep(3000);
      const inv = tryd('ssm poll', () => aws(['ssm', 'get-command-invocation', '--command-id', cid, '--instance-id', INST]), { Status: 'Pending' });
      if (inv.Status === 'Success') out = inv.StandardOutputContent || '';
      else if (inv.Status === 'Failed' || inv.Status === 'Cancelled' || inv.Status === 'TimedOut') throw new Error('SSM ' + inv.Status + ': ' + (inv.StandardErrorContent || '').slice(0, 100));
    }
  } finally { fs.unlinkSync(tmp); }
  if (out == null) throw new Error('SSM command did not finish in 2 minutes');
  const r = { daily: [], sum: null, win: null, base: null };
  const four = (p) => ({ total: +p[0], conf: +p[1] || 0, dottrick: +p[2] || 0, susptld: +p[3] || 0 });
  let mode = '';
  for (const ln of out.split(/\r?\n/)) {
    const t = ln.trim(), p = ln.split('\t');
    if (['DAILY', 'SUMMARY', 'WINDOW', 'BASE'].includes(t)) { mode = t; continue; }
    if (mode === 'DAILY' && /^\d{4}-\d\d-\d\d/.test(p[0])) r.daily.push({ day: p[0], n: +p[1], conf: +p[2] });
    else if (/^\d/.test(p[0] || '')) r[{ SUMMARY: 'sum', WINDOW: 'win', BASE: 'base' }[mode]] = four(p);
  }
  if (!r.win || !r.base) throw new Error('accounts output missing WINDOW/BASE rows');
  return r;
}

function accountsSection() {
  if (!ACCOUNTS) return '';
  if (!acct) return `<h2>Account creation</h2><div class="card"><p class="muted">unavailable (see Data warnings)</p></div>`;
  const { daily, sum } = acct;
  const mean = daily.length ? Math.round(daily.reduce((a, d) => a + d.n, 0) / daily.length) : 0;
  const max = Math.max(1, ...daily.map(d => d.n));
  const bars = daily.map(d => `<div class="day-col" title="${d.day}: ${d.n} created, ${d.conf} confirmed"><div class="day-stack" style="height:${Math.round(d.n / max * 78) + 4}px"><div style="flex:1;background:var(--s1)"></div></div><div class="day-lbl">${d.day.slice(5)}</div></div>`).join('');
  return `<h2>Account creation <span class="muted">(logon2.AspNetUsers · 30d · ground truth via SSM/DB)</span></h2>
    <div class="card">
      <div class="tiles">
        ${tile('mean / day', fmt(mean), '30-day')}
        ${sum ? tile('total (30d)', fmt(sum.total), (sum.total ? Math.round(sum.conf * 100 / sum.total) : 0) + '% confirmed') : ''}
        ${sum ? tile('dot-trick gmail', fmt(sum.dottrick), 'bot signature (30d)', sum.dottrick > 5 ? 'warning' : 'good') : ''}
        ${sum ? tile('suspicious TLD', fmt(sum.susptld), '.ru/.xyz/… (30d)', sum.susptld > 3 ? 'warning' : 'good') : ''}
      </div>
      <div class="days">${bars || '<span class="muted">no rows</span>'}</div>
      <p class="muted" style="margin-top:8px">Ground truth: actual accounts created (not a gate metric). Garbage indicators should stay near-zero post-Turnstile. Needs SSM/DB (opt-in <code>--accounts</code>).</p>
    </div>`;
}

function twproxySection() {
  if (!twTotal && !twExitTotal) return `<h2>Feedback proxy — pre-gate <span class="muted">(twproxy plain-text)</span></h2><div class="card"><p class="muted">No twproxy events in <code>${esc(TWGROUP)}</code> for the retained window.</p></div>`;
  const funnel = [
    { n: twReached, color: 'var(--s2)', label: 'reached Turnstile check' },
    { n: twRobot, color: 'var(--s6)', label: 'Turnstile-blocked (robot)' },
    { n: Math.max(0, twHostile - twRobot), color: 'var(--s3)', label: 'rejected pre-gate (method/tags/payload)' },
  ];
  const modeCls = twModeLive === 'Observe' ? 'warning' : twModeLive === 'Require' ? 'good' : '';
  return `<h2>Feedback proxy — pre-gate detail <span class="muted">(twproxy · ${esc(ENV === 'prod' ? 'web-06 public' : 'web-04 preview2')} · last ${twDays} days)</span></h2>
  <p class="sub">The pre-gate attack detail that exits <b>before</b> the verify point (method/tag/payload/SQLi) -- not visible to the structured funnel above. The verify-decision (pass/absent/fail) already rides the unified funnel via <code>/twproxy/events</code>; this panel remains the source for pre-gate floods.<br>
  <b>Different window:</b> every number below covers the last <b>${twDays} days</b> (all the twproxy log keeps); the rest of this report covers ${esc(winWords)}. Do not compare the two directly.</p>
  <div class="card">
    <div class="tiles">
      ${tile('total requests', fmt(twTotal), `last ${twDays} days`, twHostilePct >= 80 ? 'critical' : twHostilePct >= 50 ? 'warning' : '')}
      ${tile('hostile / non-legit', twHostilePct != null ? twHostilePct + '%' : '--', `${fmt(twHostile)} never reached the Turnstile check`, twHostilePct >= 80 ? 'critical' : twHostilePct >= 50 ? 'warning' : 'good')}
      ${tile('Turnstile robot-blocks', fmt(twRobot), twRobot ? 'gate denied (Require mode)' : 'none in window', twRobot ? 'good' : '')}
      ${tile('SQLi probes', fmt(twSqliTotal), twSqliTotal ? 'in validationType field' : 'none', twSqliTotal ? 'critical' : 'good')}
      ${tile('reached Turnstile check', fmt(twReached), `${fmt(twPass)} passed`, 'good')}
      ${tile('Turnstile mode', twModeLive, twModeLive === 'unknown' ? 'not seen in twproxy logs' : 'as seen in twproxy logs', modeCls)}
    </div>
    <div class="pbar">${funnel.some(s => s.n) ? funnel.filter(s => s.n).map(s => `<div style="flex:${s.n};background:${s.color}" title="${esc(s.label)}: ${s.n}"></div>`).join('') : '<div class="empty" style="flex:1"></div>'}</div>
    <div class="legend">${funnel.map(s => `<span class="lg"><i style="background:${s.color}"></i>${esc(s.label)} <b>${fmt(s.n)}</b></span>`).join('')}</div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:16px">
      <div><div class="lc-k" style="margin-bottom:5px">Rejected requests, by reason</div><table><tbody>
        ${twExits.length ? twExits.map(e => `<tr><td>${esc(e.ex)}</td><td class="n">${fmt(e.n)}</td></tr>`).join('') : '<tr><td class="muted">no rejected requests</td></tr>'}
      </tbody></table></div>
      <div><div class="lc-k" style="margin-bottom:5px">SQL-injection probes <span class="muted">(validationType)</span></div><table><tbody>
        ${twSqli.length ? twSqli.map(r => `<tr><td><code>${esc(r.vt.slice(0, 48))}</code></td><td class="n">${fmt(r.n)}</td></tr>`).join('') : '<tr><td class="muted">none detected</td></tr>'}
      </tbody></table></div>
    </div>
    <p class="muted" style="margin-top:12px">${twModeLive === 'Observe' ? '<b style="color:var(--warning)">twproxy logs show Observe</b> -- Turnstile-only bot failures are NOT blocked here today.' : twModeLive === 'Require' ? '<b style="color:var(--good)">twproxy logs show Require</b> -- the gate is denying bots.' : 'twproxy logs do not show the mode in this window.'}</p>
  </div>`;
}

// the two sections the report exists for, as inline-styled HTML so the browser and the email share them
function topSectionsHtml(c) {
  const kindWord = { users: 'Real users', attack: 'Attack', report: 'Report' };
  const rows = attention.length
    ? attention.map(a => `<tr><td style="padding:5px 12px 5px 0;vertical-align:top;white-space:nowrap;font-weight:700;color:${a.sev === 'critical' ? c.crit : c.warn}">${kindWord[a.kind] || esc(a.kind)}</td><td style="padding:5px 0;vertical-align:top">${esc(a.msg)}</td></tr>`).join('')
    : `<tr><td style="padding:5px 0;font-weight:700;color:${c.good}">Nothing needs action.</td></tr>`;
  return `<div style="font-size:16px;font-weight:700;margin:4px 0 6px">Needs attention</div>
  <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13px;border-collapse:collapse">${rows}</table>
  <div style="font-size:16px;font-weight:700;margin:18px 0 6px">Bottom line <span style="font-weight:400;font-size:13px;color:${c.mut}">(last ${esc(winWords)}; safe to quote to clients)</span></div>
  <ul style="margin:0;padding-left:20px;font-size:13px;line-height:1.55">${bottom.map(b => `<li style="margin-bottom:6px">${b}</li>`).join('')}</ul>`;
}

// ---- assemble ----
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Turnstile report -- ${esc(CFG.label)}</title><style>
:root{--surface:#fcfcfb;--plane:#f9f9f7;--ink:#0b0b0b;--ink2:#52514e;--muted:#898781;--grid:#e1e0d9;--ring:rgba(11,11,11,.12);
--s1:#2a78d6;--s2:#1baf7a;--s3:#eda100;--s5:#4a3aa7;--s6:#e34948;--good:#0ca30c;--warning:#e08600;--critical:#d03b3b;}
@media(prefers-color-scheme:dark){:root{--surface:#1a1a19;--plane:#0d0d0d;--ink:#fff;--ink2:#c3c2b7;--muted:#898781;--grid:#2c2c2a;--ring:rgba(255,255,255,.14);
--s1:#3987e5;--s2:#199e70;--s3:#c98500;--s5:#9085e9;--s6:#e66767;--good:#0ca30c;--warning:#fab219;}}
*{box-sizing:border-box}body{margin:0;background:var(--plane);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:1040px;margin:0 auto;padding:28px 20px 60px}h1{font-size:1.5em;margin:0 0 2px}
h2{font-size:1.05em;margin:30px 0 4px}.sub{color:var(--muted);font-size:.82em;margin:0 0 12px}
.meta{color:var(--ink2);font-size:.85em;margin-bottom:20px}.muted{color:var(--muted)}code{font-size:.92em}
.banner{border-radius:10px;padding:15px 20px;display:flex;align-items:center;gap:14px;font-weight:600;color:#fff}
.banner.good{background:var(--good)}.banner.warning{background:var(--warning);color:#fff}.banner.critical{background:var(--critical)}.banner .dot{font-size:1.4em}
.card{background:var(--surface);border:1px solid var(--ring);border-radius:10px;padding:16px 18px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0}
.tile{background:var(--surface);border:1px solid var(--ring);border-radius:10px;padding:13px 15px}
.tile-val{font-size:1.8em;font-weight:650;letter-spacing:-.02em}.tile-lbl{color:var(--ink2);font-size:.82em;margin-top:2px}.tile-sub{color:var(--muted);font-size:.74em;margin-top:4px}
.tile.good .tile-val{color:var(--good)}.tile.warning .tile-val{color:var(--warning)}.tile.critical .tile-val{color:var(--critical)}
.o{display:inline-flex;align-items:center;gap:3px;color:var(--ink2);white-space:nowrap}.o b{font-size:1.1em;line-height:1}.o em{font-style:normal;font-weight:650;color:var(--ink)}
.o.ok b{color:var(--good)}.o.enf b{color:var(--warning)}.o.blk b{color:var(--critical)}
/* flow diagram */
.flow-card{padding:10px 14px 14px}.flow-title{font-weight:600;font-size:.92em;margin:4px 2px 2px}
.flow-svg{width:100%;height:auto;display:block}
.fl-tier{fill:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.03em}
.fl-val{fill:var(--ink);font-size:21px;font-weight:650}
.fl-sub{fill:var(--muted);font-size:10px}
.fl-flow{fill:var(--ink2);font-size:11px;font-weight:600}
.fl-caption{fill:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.03em}
.fl-drop,.fl-reason,.fl-bypass,.fl-outk{fill:var(--ink2);font-size:11px}
.fl-n{fill:var(--ink);font-weight:650}
.fl-note{fill:var(--muted);font-size:10px}
.await-wrap{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.await{background:var(--surface);border:1px dashed var(--ring);border-radius:8px;padding:8px 12px;font-size:.82em;color:var(--ink2)}
.await-v{color:var(--muted);font-weight:500;font-style:italic}.await-tag{background:transparent;border:1px dashed var(--muted);color:var(--muted)}
.lc{display:grid;grid-template-columns:96px 1fr 44px 1.1fr 26px 1.55fr;gap:9px;align-items:start;padding:14px 2px;border-top:1px solid var(--grid)}
.lc-form{font-weight:600;font-size:.92em;padding-top:14px;display:flex;flex-direction:column;gap:3px}.tag{display:inline-block;background:var(--grid);border-radius:20px;padding:0 6px;font-size:.68em;color:var(--ink2);font-weight:500;width:fit-content}
.lc-k{font-size:.66em;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin-bottom:1px}.lc-k i{font-style:normal;text-transform:none;letter-spacing:0;background:var(--grid);border-radius:20px;padding:0 6px;color:var(--ink2);font-size:1.05em}
.lc-v{font-size:1.25em;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.1}
.lc-s{font-size:.7em;color:var(--muted)}
.lc-arr{text-align:center;color:var(--muted);font-size:.66em;font-variant-numeric:tabular-nums;padding-top:16px}.lc-arr span{display:block;font-size:1.2em;color:var(--grid)}
.lc-out{display:flex;flex-wrap:wrap;gap:3px 9px;margin-top:6px;font-size:.72em;font-variant-numeric:tabular-nums}
.sbar{height:8px;border-radius:3px;overflow:hidden;display:flex;gap:1.5px;margin-top:5px;background:var(--grid)}.sbar>div{min-width:2px}
.pbar{height:22px;border-radius:5px;overflow:hidden;display:flex;gap:2px;background:var(--grid);margin-top:4px}.pbar>div{min-width:3px}
.hbar{height:11px;border-radius:3px;overflow:hidden;background:var(--grid)}.hbar>div{height:100%}
.empty{background:var(--grid);opacity:.4;flex:1}
.days{display:flex;gap:7px;align-items:flex-end;padding:6px 0}.day-col{flex:1;display:flex;flex-direction:column;align-items:center;min-width:24px}
.day-stack{width:100%;max-width:42px;display:flex;flex-direction:column-reverse;border-radius:4px 4px 0 0;overflow:hidden;gap:2px}
.day-lbl{font-size:.7em;color:var(--muted);margin-top:5px;font-variant-numeric:tabular-nums}
.legend{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;font-size:.76em;color:var(--ink2)}.lg{display:flex;gap:5px;align-items:center}.lg i{width:10px;height:10px;border-radius:3px}
.flags{list-style:none;padding:0;margin:12px 0}.flags li{padding:8px 12px;border-radius:8px;margin-bottom:6px;border:1px solid var(--ring)}
.flags .critical{border-left:3px solid var(--critical)}.flags .warning{border-left:3px solid var(--warning)}
table{width:100%;border-collapse:collapse;font-size:.82em;margin-top:8px}th,td{text-align:left;padding:5px 9px;border-bottom:1px solid var(--grid)}th{color:var(--muted);font-weight:600}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.foot{color:var(--muted);font-size:.77em;margin-top:32px;border-top:1px solid var(--grid);padding-top:13px}
.pill{display:inline-block;background:var(--grid);border-radius:20px;padding:1px 9px;color:var(--ink2);font-size:.9em}
/* PDF/print: A3-portrait is ~1123px wide (fits the 1040px report at full width); keep cards/rows
   whole across page breaks and preserve the colored fills. Chromium headless renders light by default. */
@media print{body{background:#fff}.wrap{max-width:none;padding:10px 16px}
.card,.flow-card,.lc,.tile,.await,.flow-svg,table{break-inside:avoid}h1,h2{break-after:avoid}
body,.banner,.tile,.card{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body><div class="wrap">
<h1>Turnstile report</h1>
<div class="meta"><span class="pill">${esc(CFG.label)}</span> &middot; <span class="pill">${esc(modeWord)} mode</span> &middot; last ${HOURS}h &middot; ${esc(iso(startMs))} → ${esc(iso(now))}<br>
Unified per-system Insights (${SOURCES.map(s => `<code>${esc(s.group)}</code>${s.exists ? '' : ' <span class="muted">(pending)</span>'}`).join(' · ')}) + CF GraphQL issuance + <code>twproxy-logs</code> pre-gate + CloudWatch alarms &middot; organic (curl and the house IP excluded)</div>
<div class="banner ${verdict}"><span class="dot">${verdict === 'good' ? '●' : verdict === 'warning' ? '▲' : '■'}</span><span>${esc(verdictText)}</span></div>
<div class="card" style="margin-top:14px">${topSectionsHtml({ crit: 'var(--critical)', warn: 'var(--warning)', good: 'var(--good)', mut: 'var(--muted)' })}</div>

<div class="tiles">
${tile('server pass', fmt(vPass), logonFormsWord + ', excl. test traffic', 'good')}
${tile('server fail', fmt(vFail), 'invalid token', vFail > TH.failRed ? 'critical' : vFail ? 'warning' : 'good')}
${tile('no token, blocked', fmt(absentBlocked), 'tokenless POST, 403 (bot pattern)', absentBlocked > TH.absentYellow ? 'warning' : '')}
${tile('no token, let through', fmt(absentAllowed), absentAllowedSub)}
${tile('server 403s served', fmt(vBlocked), vBlocked ? 'blocked (403)' : (enforceActive ? 'none in window' : 'Observe: recorded, not blocked'), vBlocked ? 'warning' : 'good')}
${tile('429 rate-limit', fmt(vRl429), 'Logon per-IP throttle', vRl429 ? 'warning' : 'good')}
${tile('rate-limit pass', fmt(vRl), 'Cloudflare rate-limited the check; let through', vRl >= TH.ratelimitedRed ? 'critical' : 'good')}
${tile('widget solve rate', combined.beaconTot ? Math.round(combined.solved * 100 / combined.beaconTot) + '%' : '—', `${fmt(combined.solved)}/${fmt(combined.beaconTot)} all forms`)}
${tile('alarms', alarmFiring ? 'FIRING' : 'OK', alarms.map(a => a.name.replace('logon-', '')).join(', ') || 'n/a', alarmFiring ? 'critical' : 'good')}
</div>

<h2>Stage flow <span class="muted">(the funnel — issuance → widget → challenge → server, quantified end-to-end)</span></h2>
<p class="sub">Each node is the volume reaching that stage; each arrow is quantified flow-through. Drop-offs exit as labeled arrows: <b>not-loaded</b> (mount fail) at the widget, one arrow <b>per challenge fail reason</b>, and <b>403 / 429</b> at the server. The <b style="color:var(--critical)">tokenless/absent</b> bypass enters directly at the server — bots that skip [1]–[3].</p>
${flowSection()}

<h2>Bot / non-human prevention <span class="muted">(two gates · auth forms)</span></h2>
<p class="sub"><b>Client gate</b> (widget): page-loading bots that can't solve → no token → blocked before the server (mode-independent). <b>Server gate</b> (turnstile): <b>direct-to-server</b> bots that skip the page and POST tokenless/invalid → ${enforceActive ? '403 under Enforce (live)' : 'allowed under Observe, 403 under Enforce'}.</p>
<div class="card">
  <div class="tiles">
    ${tile('bot-like prevented', fmt(preventedTotal), preventRate != null ? preventRate + '% of submit attempts' : '', preventedTotal ? 'good' : '')}
    ${tile('client gate', fmt(preventClient), 'widget failed → no token')}
    ${tile('server gate', fmt(preventServer), 'tokenless/invalid → 403', preventServer > TH.absentYellow ? 'warning' : '')}
    ${tile('passed', fmt(allowedHuman), 'pass + rate-limit pass + trusted caller', 'good')}
  </div>
  ${prevBar()}
  <p class="muted" style="margin-top:11px">Widget-gate friction across <b>all</b> forms (incl estimator/twproxy beacons): <b>${fmt(preventClientAll)}</b> failed beacons blocked before any server. Caveat: "client-gate blocked" includes real users who couldn't load the widget (iOS ratelimited, slow networks, blockers) — <i>bot-like</i>, not certified bots (the beacon carries no IP).</p>
</div>

${tokenlessSection()}

<h2>Full form lifecycle <span class="muted">(per form · exact numbers)</span></h2>
<p class="sub">Cloudflare issuance → client gate (widget) → server gate (siteverify), per discovered form. A silent server cell reads <b>awaiting</b> only when that producer log group does not exist yet; when the group is live and merely had no traffic it reads <b>zero</b> with the group's last-event time -- a trustworthy zero, not a blind spot.<br>
<b>Window caveat:</b> the Cloudflare column comes from <code>turnstileAdaptiveGroups</code>, which is <b>day-granular and fleet-wide</b> (whole calendar days from ${esc(iso(cfStartMs).slice(0, 10))}, every host, both tiers) -- the beacon and server columns are the exact ${esc(HOURS)}h window.${cfStartMs > startMs ? ` The Cloudflare start is clamped to 6 days back (its API caps a query at 1w1h), so on a ${esc(HOURS)}h run this column covers <b>less</b> time than the rest of the report.` : ''} Issued ≫ beacon is expected and the ratio is <i>not</i> a drop-off rate.</p>
<div class="key" style="display:flex;gap:16px;flex-wrap:wrap;font-size:.76em;color:var(--ink2);margin:4px 0 10px">
  <span class="o ok"><b>●</b>allowed</span>
  <span class="o enf"><b>◑</b>${enforceActive ? 'allowed this event' : 'allow now → 403 Enforce'}</span>
  <span class="o blk"><b>■</b>403'd</span>
  <span class="o blk"><b>✗</b>client-gate blocked</span>
</div>
<div class="card">${allEps.map(lifecycleRow).join('')}</div>

<h2>Server verify — outcomes by day <span class="muted">(Logon plane)</span></h2>
<div class="card">${trend()}</div>

${siteSection()}

<h2>Widget failure reasons — by form</h2>
<div class="card"><table><thead><tr><th>form</th><th>reason</th><th class="n">count</th></tr></thead><tbody>
${beaconFailRows.length ? beaconFailRows.map(r => `<tr><td>${esc(r.action)}</td><td>${esc(r.reason || '(none)')}</td><td class="n">${r.n}</td></tr>`).join('') : '<tr><td colspan="3" class="muted">no organic beacon failures</td></tr>'}
</tbody></table></div>

${twproxySection()}

${accountsSection()}

${warn.length ? `<h2>Data warnings</h2><div class="card"><ul>${warn.map(w => `<li class="muted">${esc(w)}</li>`).join('')}</ul></div>` : ''}

<div class="foot">
<b>One unified schema across every surface.</b> Each system emits <code>{system, endpoint, outcome, allowed, hostname, …}</code> to its own CloudWatch group; the report derives <code>system</code> from the event (or its source group) and discovers <code>endpoint</code>s from the data, so a new form/surface appears automatically with no report edit. Live mode is <b>${esc(modeWord)}</b>.<br>
Two gates: the <b>client gate</b> (widget) blocks page-loading bots that fail the challenge (mode-independent); the <b>server gate</b> (turnstile siteverify) blocks direct-to-server bots that skip the page and POST tokenless/invalid. pass / pass-ratelimited (softpass) / bypassed-auth are allowed; fail / absent are 403'd under Enforce; <b>429</b> is the Logon per-IP rate-limit (a distinct exit). The <b>layer</b> axis (edge=WAF, app=Turnstile; all surfaces here = <code>app</code>) is derived from <code>system</code>, reserved for the future WAF-edge join.<br>
Thresholds (tunable): fail&gt;${TH.failRed}=RED, absent&gt;${TH.absentYellow}=YELLOW, ratelimited-softpass&ge;${TH.ratelimitedRed}=RED. The verdict is the Needs attention list: RED if any item is critical, YELLOW if any item at all. CF issuance is fleet-wide (issued ≫ beacon ≫ verified is expected). "Organic" excludes curl and the house IP only -- it does not separate bots from humans (beacon has no IP).<br>
Regenerate: <code>node soak-report.js --env ${ENV} --hours ${HOURS}</code> &middot; generated ${esc(iso(now))}
</div>
</div></body></html>`;

// ---- email-safe render: inline styles + tables only, literal hex (Gmail strips everything else) ----
function emailHtml() {
  const C = { s1: '#2a78d6', s2: '#1baf7a', s3: '#c07d00', s5: '#4a3aa7', s6: '#d63a39', good: '#0ca30c', warn: '#c47000', crit: '#c8322f', ink: '#111111', ink2: '#4a4a47', mut: '#7a7873', line: '#dedcd4', card: '#ffffff', plane: '#f3f3f1' };
  const vC = verdict === 'good' ? C.good : verdict === 'warning' ? C.warn : C.crit;
  const td = 'padding:5px 8px;border-bottom:1px solid ' + C.line;
  const et = (val, lbl, sub, col) => `<td width="25%" valign="top" style="padding:5px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ${C.line};border-radius:8px;background:${C.card}"><tr><td style="padding:9px 12px">
    <div style="font-size:21px;font-weight:700;color:${col || C.ink};line-height:1.15">${val}</div>
    <div style="font-size:12px;color:${C.ink2};margin-top:2px">${esc(lbl)}</div>
    ${sub ? `<div style="font-size:11px;color:${C.mut};margin-top:3px">${esc(sub)}</div>` : ''}</td></tr></table></td>`;
  const rows2 = (cells) => { let o = ''; for (let i = 0; i < cells.length; i += 4) o += `<tr>${[0, 1, 2, 3].map(k => cells[i + k] || '<td width="25%"></td>').join('')}</tr>`; return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${o}</table>`; };
  const bar = (segs) => { const t = segs.reduce((a, s) => a + s.n, 0) || 1; const on = segs.filter(s => s.n); return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="table-layout:fixed;border-collapse:separate;border-spacing:2px 0"><tr>${on.length ? on.map(s => `<td style="background:${s.color};height:15px;border-radius:3px;width:${Math.max(2, Math.round(s.n / t * 100))}%;font-size:0;line-height:0">&nbsp;</td>`).join('') : `<td style="background:${C.line};height:15px">&nbsp;</td>`}</tr></table>`; };
  const legend = (segs) => `<div style="font-size:11px;color:${C.ink2};margin-top:6px">${segs.map(s => `<span style="white-space:nowrap"><span style="color:${s.color};font-size:13px">&#9632;</span> ${esc(s.label)} <b>${fmt(s.n)}</b></span>`).join('&nbsp;&nbsp;&nbsp;')}</div>`;
  const h2 = (t, sub) => `<div style="font-size:15px;font-weight:700;color:${C.ink};margin:22px 0 8px">${t}${sub ? ` <span style="font-weight:400;color:${C.mut}">${sub}</span>` : ''}</div>`;
  const note = (t) => `<div style="font-size:11px;color:${C.mut};margin-top:6px">${t}</div>`;

  const kpis = rows2([
    et(fmt(vPass), 'server pass', logonFormsWord + ', excl. test traffic', C.good),
    et(fmt(vFail), 'server fail', 'invalid token', vFail > TH.failRed ? C.crit : vFail ? C.warn : C.good),
    et(fmt(absentBlocked), 'no token, blocked', 'tokenless POST, 403 (bot pattern)', absentBlocked > TH.absentYellow ? C.warn : C.ink),
    et(fmt(absentAllowed), 'no token, let through', absentAllowedSub),
    et(fmt(vBlocked), 'server 403s served', vBlocked ? 'blocked (403)' : (enforceActive ? 'none in window' : 'Observe: recorded, not blocked'), vBlocked ? C.warn : C.good),
    et(fmt(vRl429), '429 rate-limit', 'Logon per-IP throttle', vRl429 ? C.warn : C.good),
    et(fmt(vRl), 'rate-limit pass', 'Cloudflare rate-limited the check; let through', vRl >= TH.ratelimitedRed ? C.crit : C.good),
    et(combined.beaconTot ? Math.round(combined.solved * 100 / combined.beaconTot) + '%' : '--', 'widget solve rate', `${fmt(combined.solved)}/${fmt(combined.beaconTot)} all forms`),
    et(alarmFiring ? 'FIRING' : 'OK', 'alarms', alarms.map(a => a.name.replace('logon-', '')).join(', ') || 'n/a', alarmFiring ? C.crit : C.good),
  ]);
  const prevSegs = [{ n: allowedHuman, color: C.s2, label: 'passed' }, { n: preventClient, color: C.s6, label: 'client-gate blocked' }, { n: preventServer, color: C.s3, label: 'server-gate (tokenless/invalid)' }];

  // lifecycle: one row per discovered form, same data as lifecycleRow() in the rich report
  const lc = allEps.map(ep => {
    const b = beaconByAction[ep] || {}, bTot = (b.solved || 0) + (b.failed || 0), sys = serverOf[ep];
    let sv;
    if (sys) {
      const s = serverByKey[sys + '|' + ep] || {}, t = oc => (s[oc] ? s[oc].a + s[oc].b : 0);
      const blk = Object.keys(s).reduce((a, oc) => a + s[oc].b, 0);
      sv = ['pass', 'pass-ratelimited', 'bypassed-auth', 'fail', 'absent'].filter(k => t(k) || k === 'pass').map(k => `${esc(ocLabel(k))} <b>${fmt(t(k))}</b>`).join(' &middot; ')
        + (blk ? ` &middot; <b style="color:${C.crit}">${fmt(blk)} 403'd</b>` : '') + (sys !== 'logon' ? ` <span style="color:${C.mut}">(${esc(sys)})</span>` : '');
    } else sv = `<span style="color:${C.mut}">${silentServerVal}: ${silentServerNote()}</span>`;
    return `<tr><td style="${td};font-weight:600">${esc(ep)}</td><td style="${td};text-align:right">${fmt(cfByEp[ep] || 0)}</td><td style="${td};text-align:right">${bTot ? `${fmt(b.solved || 0)}/${fmt(bTot)} <span style="color:${C.mut}">(${Math.round((b.solved || 0) * 100 / bTot)}%)</span>` : '--'}</td><td style="${td}">${sv}</td></tr>`;
  }).join('');

  const failRows = beaconFailRows.map(r => `<tr><td style="${td}">${esc(r.action)}</td><td style="${td}">${esc(r.reason || '(none)')}</td><td style="${td};text-align:right">${fmt(r.n)}</td></tr>`).join('');

  const twSegs = [{ n: twReached, color: C.s2, label: 'reached Turnstile check' }, { n: twRobot, color: C.s6, label: 'Turnstile-blocked' }, { n: Math.max(0, twHostile - twRobot), color: C.s3, label: 'rejected pre-gate' }];
  const twTiles = rows2([
    et(fmt(twTotal), 'total requests', `last ${twDays} days`, twHostilePct >= 80 ? C.crit : C.ink),
    et(twHostilePct != null ? twHostilePct + '%' : '--', 'hostile / non-legit', `${fmt(twHostile)} never reached the Turnstile check`, twHostilePct >= 80 ? C.crit : twHostilePct >= 50 ? C.warn : C.good),
    et(fmt(twRobot), 'Turnstile robot-blocks', twRobot ? 'gate denied (Require)' : 'none in window', twRobot ? C.good : C.ink),
    et(fmt(twSqliTotal), 'SQLi probes', 'in validationType field', twSqliTotal ? C.crit : C.good),
    et(esc(twModeLive), 'Turnstile mode', twModeLive === 'unknown' ? 'not seen in twproxy logs' : 'as seen in twproxy logs', twModeLive === 'Require' ? C.good : twModeLive === 'Observe' ? C.warn : C.ink),
    et(fmt(twReached), 'reached Turnstile check', `${fmt(twPass)} passed`, C.good),
  ]);
  const exitRows = twExits.slice(0, 8).map(e => `<tr><td style="${td}">${esc(e.ex)}</td><td style="${td};text-align:right">${fmt(e.n)}</td></tr>`).join('');
  const cfClamp = cfStartMs > startMs ? ` Cloudflare column covers from ${esc(iso(cfStartMs).slice(0, 10))} only (its API caps a query at 1w1h).` : '';

  return `<!doctype html><html><body style="margin:0;padding:0;background:${C.plane};font-family:-apple-system,'Segoe UI',Arial,sans-serif;color:${C.ink}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.plane}"><tr><td align="center" style="padding:16px">
<table role="presentation" width="1040" cellpadding="0" cellspacing="0" style="width:1040px;max-width:100%;background:${C.card};border:1px solid ${C.line};border-radius:10px"><tr><td style="padding:22px 22px 26px">
  <div style="font-size:20px;font-weight:700">Turnstile weekly report</div>
  <div style="font-size:12px;color:${C.mut};margin:3px 0 14px">${esc(CFG.label)} &middot; ${esc(modeWord)} mode &middot; last ${HOURS}h &middot; ${esc(iso(startMs).slice(0, 16))}Z to ${esc(iso(now).slice(0, 16))}Z</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${vC};border-radius:8px"><tr><td style="padding:12px 16px;color:#ffffff;font-weight:700;font-size:15px">${esc(verdictText)}</td></tr></table>
  <div style="height:12px"></div>
  ${topSectionsHtml({ crit: C.crit, warn: C.warn, good: C.good, mut: C.mut })}
  <div style="height:14px"></div>
  ${kpis}

  <!--FLOW-->${h2('Stage flow', '(combined, all surfaces)')}
  <img src="{{FLOW_IMG}}" width="996" alt="Turnstile stage flow diagram" style="display:block;width:100%;max-width:996px;height:auto;border:1px solid ${C.line};border-radius:8px"><!--/FLOW-->

  ${h2('Bot / non-human prevention', '(two gates, auth forms)')}
  ${bar(prevSegs)}${legend(prevSegs)}
  ${note(`Client gate blocks page-loading bots that fail the widget (mode-independent). Server gate blocks direct-to-server tokenless/invalid POSTs ${enforceActive ? '(403, live)' : '(403 only under Enforce)'}. "Client-gate blocked" includes real users whose widget failed.`)}

  ${h2('Full form lifecycle', '(per form)')}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:12px"><tr style="color:${C.mut}"><td style="padding:4px 8px">form</td><td style="padding:4px 8px;text-align:right">CF issued</td><td style="padding:4px 8px;text-align:right">widget solved</td><td style="padding:4px 8px">server gate</td></tr>${lc || `<tr><td style="${td};color:${C.mut}" colspan="4">No Turnstile events in the window.</td></tr>`}</table>
  ${note(`Cloudflare issuance is day-granular and fleet-wide, so issued is much larger than beacons by design; the ratio is not a drop-off rate.${cfClamp}`)}

  ${h2('Widget failure reasons', '(by form)')}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:12px">${failRows || `<tr><td style="${td};color:${C.mut}">no organic beacon failures</td></tr>`}</table>

  ${h2('Feedback proxy pre-gate', `(twproxy &middot; ${ENV === 'prod' ? 'web-06 public' : 'web-04 preview2'} &middot; last ${twDays} days)`)}
  ${twTiles}
  <div style="height:8px"></div>
  ${bar(twSegs)}${legend(twSegs)}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:12px;margin-top:10px"><tr style="color:${C.mut}"><td style="padding:4px 8px">rejected requests, by reason</td><td style="padding:4px 8px;text-align:right">count</td></tr>${exitRows || `<tr><td style="${td};color:${C.mut}" colspan="2">no rejected requests</td></tr>`}</table>
  ${note(`twproxy numbers cover the last ${twDays} days (all the twproxy log keeps); the rest of this report covers ${winWords}.`)}

  ${warn.length ? h2('Data warnings') + `<div style="font-size:11px;color:${C.mut}">${warn.map(w => esc(w)).join('<br>')}</div>` : ''}

  <div style="font-size:11px;color:${C.mut};margin-top:22px;border-top:1px solid ${C.line};padding-top:12px">
  Per-site breakdown, daily trend and per-surface flow diagrams are in the <a href="{{FULL_URL}}" style="color:${C.s1}">full interactive report</a> (tailnet). The verdict is the Needs attention list. Regenerate: <code>node soak-report.js --env ${ENV} --hours ${HOURS}</code>. Generated ${esc(iso(now).slice(0, 16))}Z.
  </div>
  <!--SIGNATURE-->
</td></tr></table>
</td></tr></table>
</body></html>`;
}

fs.writeFileSync(OUT, html);
if (EMAIL_OUT) fs.writeFileSync(EMAIL_OUT, emailHtml());
// one JSON line per run: the durable weekly record (and the feed efw-analytics will read later)
if (HISTORY) fs.appendFileSync(HISTORY, JSON.stringify({
  generated: iso(now), env: ENV, hours: HOURS, verdict, attention: attention.map(a => ({ sev: a.sev, kind: a.kind, msg: a.msg })),
  waf: { ...wafNow, blockUsualWeek: wafBlockMed, byGroup: wafByGroup },
  turnstile: { refused: combined.block, absentBlocked, absentAllowed, unsolvedAttack, realTrouble, rl429: rl429N,
    passByForm: Object.fromEntries(allEps.map(ep => { const s = serverByKey[serverOf[ep] + '|' + ep] || {}; return [ep, s.pass ? s.pass.a + s.pass.b : 0]; })) },
  twproxy: { total: twTotal, hostile: twHostile, sqli: twSqliTotal, mode: twModeLive, days: twDays },
  accounts: acct && { window: acct.win, preTurnstileWeekly: acctBaseWeekly },
}) + '\n');
console.log(`wrote ${OUT}  verdict=${verdict}  mode=${modeWord}  auth pass=${vPass} fail=${vFail} absent=${vAbsent} rl=${vRl} 429=${vRl429} 403s=${vBlocked}  prevented=${preventedTotal} (client ${preventClient}/server ${preventServer})  forms=${allEps.length} [${allEps.join(',')}]  systems=[${systemsWithServer.join(',')||'none'}]  sites=${sites.length}  twproxy=${twTotal}req/${twHostilePct}%hostile  warnings=${warn.length}`);
