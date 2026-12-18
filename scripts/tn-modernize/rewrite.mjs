#!/usr/bin/env node
// rewrite.mjs — rewrite one book's candidate notes, gate them, record results.
//
//   node scripts/tn-modernize/rewrite.mjs --skill <bp-assistant-skills>/.claude/skills/tn-modernize \
//     [--limits ~/.claude/rate-limits.<uuid8>.json] [--stop-pct 60] [--judge haiku|jev|both] [--primary haiku|jev] \
//     [--threshold 0.8] [--batch 20] [--limit N] [--model claude-sonnet-5-5] [--edits edits.jsonl] [--dry] BOOK [BOOK...]
//
// --model with a slash (openai/gpt-6.1-terra) writes through OpenRouter (D4
// bake-off). Give each writer its own TN_MODERNIZE_DIR holding a copy of the
// book's candidates.jsonl and extract.json, so results never mix.
//
// --edits: lines of {"ID", "template_id", "note"} with the exact text a reviewer
// wants (a "ship, but tweak" verdict). Those rows replace any earlier result and
// skip the model, but still pass every gate and the claim check.
//
// Per book: reads output/modernize/<BOOK>/candidates.jsonl, appends one Result
// per row (shape in rows.js) to results.jsonl and one line per model call to
// calls.jsonl. Resumable: rows already in results.jsonl are skipped; a batch
// whose model reply cannot be used, and any row the reply leaves out, is not
// recorded, so a rerun retries it.
//
// Issue switch (Benjamin, 2026-12-01): a decline may name the issue that fits
// better ("issue"). That row is rewritten once more with that issue's
// templates; if it ships, SupportReference changes too and the row is tagged
// "issue changed" for an editor to confirm.
//
// A row is 'changed' only when the model rewrote it, every mechanical gate
// (gates.js) passed, and the primary claim judge found every claim of the old
// note in the new one. Everything else stays 'unchanged' with its reasons.

import { createRequire } from 'module';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);
const lib = require('./lib.js');
const { checkRewrite, AUTHORS } = require('./gates.js');
const { writer, parseJson, makeGuard, orKey, waitForFunds } = require('./models.js');
const { curlyQuotes } = require('../../src/workspace-tools/usfm-tools.js');

// The bot's own curly_quotes script, so a rewrite never ships straight quotes
// (Benjamin, JHN 3:16, 3:30). It works on files, so the note takes a round trip.
const curlTmp = path.join(os.tmpdir(), `tn-modernize-curl-${process.pid}.txt`);
function curl(note) {
  fs.writeFileSync(curlTmp, note);
  curlyQuotes({ input: curlTmp, inPlace: true });
  return fs.readFileSync(curlTmp, 'utf8');
}
const { extractClaims, judgeHaiku, judgeJev, claimVerdict, withoutAts } = require('./claims.js');

const argv = process.argv.slice(2);
const valueFlags = ['--edits', '--skill', '--limits', '--stop-pct', '--judge', '--primary', '--threshold', '--batch', '--limit', '--model', '--haiku'];
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const skipIdx = new Set(valueFlags.flatMap((f) => { const i = argv.indexOf(f); return i >= 0 ? [i, i + 1] : []; }));
const books = argv.filter((a, i) => !skipIdx.has(i) && /^[0-9A-Z]{3}$/.test(a));
const SKILL = flag('--skill');
const DRY = argv.includes('--dry');
const MODEL = flag('--model', 'claude-sonnet-5-5');
const HAIKU = flag('--haiku', 'claude-haiku-5-5');
const JUDGE = flag('--judge', 'both');
// D6 (2026-10-16 pilot, judge-eval.mjs): jev caught 79% of seeded losses at 0.8, Haiku 49%.
const PRIMARY = flag('--primary', JUDGE === 'haiku' ? 'haiku' : 'jev');
const REVERDICT = argv.includes('--reverdict');
const THRESHOLD = Number(flag('--threshold', '0.8'));
// The advisory judge, when both run: a claim is held back only when both doubt it.
const SECOND = JUDGE === 'both' ? (PRIMARY === 'jev' ? 'haiku' : 'jev') : null;
function splitFlag(r, split) {
  r.claim_split = split;
  r.warnings = r.warnings || []; r.tags_add = r.tags_add || [];
  if (!r.warnings.includes('judges_split')) r.warnings.push('judges_split');
  if (!r.tags_add.includes(lib.REVIEW_TAGS.human)) r.tags_add.push(lib.REVIEW_TAGS.human);
}
const BATCH = Number(flag('--batch', '20'));
const LIMIT = Number(flag('--limit', '0'));
const guard = makeGuard({ limitsFile: flag('--limits'), stopPct: Number(flag('--stop-pct', '60')) });
const judgeOk = ['haiku', 'jev', 'both'].includes(JUDGE) && ['haiku', 'jev'].includes(PRIMARY) && (JUDGE === 'both' || JUDGE === PRIMARY);
if (!SKILL || !books.length || !judgeOk) {
  console.error('usage: rewrite.mjs --skill <skill dir> [--limits file] [--judge haiku|jev|both] [--dry] BOOK [BOOK...]');
  process.exit(2);
}
if (!flag('--limits') && !DRY) console.warn('warning: no --limits file, so no weekly budget guard');

const prompt = (f) => fs.readFileSync(path.join(SKILL, f), 'utf8');
const PROMPTS = { rewrite: prompt('rewrite-prompt.md'), claims: prompt('claims-prompt.md'), judge: prompt('judge-prompt.md') };
const promptHash = crypto.createHash('sha256').update(Object.values(PROMPTS).join('\0')).digest('hex').slice(0, 12);
const ts = () => new Date().toISOString();
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const append = (f, recs) => recs.length && fs.appendFileSync(f, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
const EDITS = new Map(readJsonl(flag('--edits', '') || '/nonexistent').map((e) => [e.ID, { action: 'rewrite', ...e }]));

function result(c, fields) {
  return {
    ID: c.ID, Reference: c.Reference, slug: c.slug, ...(c.slug_from ? { slug_from: c.slug_from } : {}), old: c.Note, new: null, template_id: null,
    status: 'unchanged', reasons: [], warnings: [], dropped_links: [], claims: null, judges: {}, tags_add: [], review: null,
    model: MODEL, prompts: promptHash, templates_snapshot: lib.templatesSnapshotDate(), ...fields,
  };
}

/** True when a and b differ by one inserted, deleted or changed character. */
function oneEditApart(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  const tail = (x, y) => x.slice(i + 1) === y.slice(i + (x.length === y.length ? 1 : 0));
  return a.length >= b.length ? tail(a, b) || a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}

async function runBatch(book, batch, files) {
  // Each issue's template variants go once per batch, not once per row.
  const ask = batch.filter((c) => !EDITS.has(c.ID));
  const input = {
    templates: Object.fromEntries(ask.map((c) => [c.slug, c.templates])),
    // A first pass may name a better issue from this list; a switched row cannot switch again.
    ...(ask.some((c) => !c.slug_from) ? { other_issues: lib.issuesWithTemplates() } : {}),
    // The book's traditional author: naming him is not a guess (Benjamin, 2026-12-17).
    ...(AUTHORS[book] ? { author: AUTHORS[book][0] } : {}),
    rows: ask.map((c) => ({ ID: c.ID, Reference: c.Reference, issue: c.slug, old_note: c.prose, ult: c.ult })),
  };
  if (DRY) {
    console.log(`--- DRY ${book}: would send ${batch.length} rows to ${MODEL}; system ${PROMPTS.rewrite.length} chars, user ${JSON.stringify(input).length} chars`);
    console.log(JSON.stringify(input.rows.slice(0, 2), null, 1).slice(0, 1500));
    return false;
  }
  const byId = new Map(batch.filter((c) => EDITS.has(c.ID)).map((c) => [c.ID, EDITS.get(c.ID)]));
  if (ask.length) {
    // The budget guard watches the Claude subscription, so it is skipped for an OpenRouter writer.
    const res = await writer({ model: MODEL, system: PROMPTS.rewrite, prompt: JSON.stringify(input), effort: 'medium', guard: MODEL.includes('/') ? null : guard });
    append(files.calls, [{ at: ts(), step: 'rewrite', model: MODEL, provider: res.provider || null, id: res.id || null, rows: ask.length, ms: res.ms, usage: res.usage, costUsd: res.costUsd, subtype: res.subtype }]);
    try {
      for (const r of parseJson(res.text).results || []) if (!EDITS.has(r.ID)) byId.set(r.ID, r);
    } catch (e) {
      console.error(`[${ts()}] ${book}: unusable rewrite reply (${e.message}); batch not recorded`);
      fs.appendFileSync(files.raw, `=== ${ts()} unusable ===\n${res.text}\n`);
      return false;
    }
  }

  const out = [];
  const passed = [];
  const switches = [];
  for (const c of batch) {
    const p = byId.get(c.ID);
    const dropped = c.links.map((l) => ({ kind: l.kind, targets: l.targets, covered: l.covered }));
    if (!p) continue; // not recorded, so a rerun retries it
    // The model may ask for a person to look ("review"), with or without a rewrite.
    const review = p.review ? String(p.review).slice(0, 300) : null;
    if (p.action !== 'rewrite') {
      const to = String(p.issue || '').trim();
      const taken = (c.sibling_slugs || []).includes(to);
      if (!c.slug_from && to && to !== c.slug && !taken && lib.issuesWithTemplates().includes(to)) {
        switches.push({ ...c, slug: to, templates: lib.templatesFor(to), slug_from: c.slug, switch_reason: String(p.reason || '').slice(0, 200) });
        continue;
      }
      const orig = c.slug_from ? { ...c, slug: c.slug_from, slug_from: undefined } : c;
      const tried = c.slug_from ? `; also declined as ${c.slug}` : taken ? `; wanted ${to}, which another note on this quote already has` : '';
      out.push(result(orig, { reasons: [`model_declined: ${String(c.switch_reason || p.reason || '').slice(0, 200)}${tried}`], review, tags_add: review ? [lib.REVIEW_TAGS.human] : [] }));
      continue;
    }
    p.note = curl(String(p.note || ''));
    // O5: a template id one letter off a real variant ("figs-metonyy-01") is that variant.
    if (!c.templates.some((t) => t.id === p.template_id)) {
      // Same variant number only: a made-up "-05" is not snapped to a real "-04".
      const near = c.templates.filter((t) => t.id.slice(-3) === String(p.template_id || '').slice(-3) && oneEditApart(t.id, String(p.template_id || '')));
      if (near.length === 1) p.template_id = near[0].id;
    }
    const g = checkRewrite(c, p, { names: files.names });
    // Benjamin, 2026-10-19: no invented alternate translations; tag the row instead.
    // F1/D8 (Benjamin, 2026-12-01): a dropped or guessed speaker name ships for a person to check.
    const speakerCheck = ['speaker_name_dropped', 'speaker_inferred', 'proper_noun_dropped'].some((w) => g.warnings.includes(w));
    const tags = [...(review || speakerCheck ? [lib.REVIEW_TAGS.human] : []), ...(g.warnings.includes('template_at_omitted') ? [lib.REVIEW_TAGS.at] : []),
      ...(c.slug_from ? [lib.REVIEW_TAGS.issue] : [])];
    const r = result(c, { ...(EDITS.has(c.ID) ? { model: 'reviewer edit' } : {}), new: p.note, template_id: p.template_id, reasons: g.failures, warnings: g.warnings, gate_detail: g.detail, dropped_links: dropped, review, tags_add: tags });
    out.push(r);
    if (!g.failures.length) passed.push({ c, r });
  }

  // Gate 5: claim check on the rows every mechanical gate passed. If the check
  // itself fails (out of budget, a judge down), those rows are NOT recorded, so a
  // rerun writes and checks them again, and the run stops: carrying on would pay
  // for rewrites that cannot be checked. An advisory judge's failure only loses its scores.
  if (passed.length) {
    try { await claimCheck(passed, files); } catch (e) {
      const held = new Set(passed.map(({ r }) => r));
      append(files.results, finish(out.filter((r) => !held.has(r))));
      throw new Error(`claim check failed (${e.message}); ${passed.length} rows left for a rerun`);
    }
  }
  append(files.results, finish(out));
  // Rows whose decline named a better issue get one more try under it. If that
  // reply is unusable they are not recorded, so a rerun retries them.
  if (switches.length) {
    console.log(`[${ts()}] ${book}: ${switches.length} rows switch issue: ${switches.map((c) => `${c.ID} ${c.slug_from}->${c.slug}`).join(', ')}`);
    return runBatch(book, switches, files);
  }
  return true;
}

/** Results as recorded: a rewrite that did not ship keeps its text as new_rejected. */
function finish(out) {
  for (const r of out) {
    if (r.status === 'changed' || !r.new) continue;
    r.new_rejected = r.new; r.new = null;
    // The AT and issue tags belong to the rewrite that did not ship; a request for review still stands.
    r.tags_add = r.tags_add.filter((t) => t !== lib.REVIEW_TAGS.at && t !== lib.REVIEW_TAGS.issue);
    // A switched row that did not ship stays under its own issue.
    if (r.slug_from) { r.reasons.push(`issue_switch_to: ${r.slug}`); r.slug = r.slug_from; delete r.slug_from; }
  }
  return out;
}

async function claimCheck(passed, files) {
  const ex = await extractClaims(passed.map((x) => x.c), { model: HAIKU, system: PROMPTS.claims, guard });
  append(files.calls, [{ at: ts(), step: 'claims', ...ex.call, rows: passed.length }]);
  const items = passed.map(({ c, r }) => ({ ID: c.ID, old: withoutAts(c.prose), note: r.new, ult: c.ult, claims: ex.claims[c.ID] }));
  for (const { r } of passed) r.claims = ex.claims[r.ID];
  const advisory = (name, fn) => (PRIMARY === name ? fn() : fn().catch((e) => console.error(`[${ts()}] advisory ${name} judge failed: ${e.message}`)));
  if (JUDGE !== 'jev') {
    await advisory('haiku', async () => {
      const h = await judgeHaiku(items, { model: HAIKU, system: PROMPTS.judge, guard });
      append(files.calls, [{ at: ts(), step: 'judge-haiku', ...h.call, rows: items.length }]);
      for (const { r } of passed) r.judges.haiku = h.p[r.ID];
    });
  }
  if (JUDGE !== 'haiku') {
    await advisory('jev', async () => {
      for (const item of items) {
        const j = await judgeJev(item);
        if (j.call) append(files.calls, [{ at: ts(), step: 'judge-jev', ...j.call, rows: 1 }]);
        passed.find((x) => x.r.ID === item.ID).r.judges.jev = j.p;
      }
    });
  }
  for (const { r } of passed) {
    const v = claimVerdict(r.claims, r.judges[PRIMARY], THRESHOLD, r.judges[SECOND]);
    r.claim_missing = v.missing;
    if (v.pass) r.status = 'changed'; else r.reasons.push('claim_missing');
    if (v.pass && v.split.length) splitFlag(r, v.split);
    // No claims means nothing was checked: ship it, but at the top of the review.
    if (v.pass && !r.claims.length) r.warnings.push('no_claims_checked');
  }
}

// --reverdict: recompute claim verdicts in results.jsonl from the judge scores
// already stored (e.g. after switching --primary), without any model call.
// Only rows that passed every mechanical gate are touched.
if (REVERDICT) {
  for (const book of books) {
    const f = path.join(lib.WORK_DIR, 'output/modernize', book, 'results.jsonl');
    let moved = 0;
    const rows = readJsonl(f).map((r) => {
      if (!r.claims || !r.judges || !(PRIMARY in r.judges)) return r;
      const mech = r.reasons.filter((x) => x !== 'claim_missing');
      if (mech.length) return r;
      const v = claimVerdict(r.claims, r.judges[PRIMARY], THRESHOLD, r.judges[SECOND]);
      const note = r.new || r.new_rejected;
      const was = r.status;
      Object.assign(r, { status: v.pass ? 'changed' : 'unchanged', claim_missing: v.missing, reasons: v.pass ? [] : ['claim_missing'],
        new: v.pass ? note : null, new_rejected: v.pass ? undefined : note, primary_judge: PRIMARY, threshold: THRESHOLD });
      if (v.pass && v.split.length) splitFlag(r, v.split);
      if (was !== r.status) moved++;
      return r;
    });
    fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    console.log(`${book}: re-verdicted with ${PRIMARY} at ${THRESHOLD}; ${moved} rows changed status`);
  }
  process.exit(0);
}

// One process per book: workers running side by side meet on a book at most
// once, and the later one leaves it alone (exit 4) instead of writing the same rows.
function lockBook(dir) {
  const f = path.join(dir, '.lock');
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(f, String(process.pid), { flag: 'wx' }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(f, 'utf8'));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (k) { alive = k.code === 'EPERM'; }
      if (alive && pid !== process.pid) { console.error(`[${ts()}] ${path.basename(dir)}: another process (${pid}) is working on this book; leaving it`); process.exit(4); }
      fs.rmSync(f, { force: true });
    }
  }
  process.on('exit', () => { try { if (fs.readFileSync(f, 'utf8') === String(process.pid)) fs.rmSync(f); } catch {} });
}

for (const book of books) {
  const dir = path.join(lib.WORK_DIR, 'output/modernize', book);
  if (!DRY) lockBook(dir);
  const files = { results: path.join(dir, 'results.jsonl'), calls: path.join(dir, 'calls.jsonl'), raw: path.join(dir, 'unusable-replies.txt') };
  const candidates = readJsonl(path.join(dir, 'candidates.jsonl'));
  files.names = new Set(JSON.parse(fs.readFileSync(path.join(dir, 'extract.json'), 'utf8')).names || []);
  // Reviewer edits replace the rows' earlier results.
  if (EDITS.size && !DRY) {
    const kept = readJsonl(files.results).filter((r) => !EDITS.has(r.ID));
    fs.writeFileSync(files.results, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
  }
  const done = new Set(readJsonl(files.results).map((r) => r.ID));
  // Rows extract.mjs already skipped become unchanged results once.
  const skips = candidates.filter((c) => c.status === 'skip' && !done.has(c.ID));
  if (!DRY) append(files.results, skips.map((c) => result(c, { reasons: [c.reason], model: null, tags_add: c.tags_add || [] })));
  let todo = candidates.filter((c) => c.status === 'candidate' && !done.has(c.ID));
  const doneCandidates = candidates.filter((c) => c.status === 'candidate' && done.has(c.ID)).length;
  if (LIMIT) todo = todo.slice(0, Math.max(0, LIMIT - doneCandidates));
  console.log(`[${ts()}] ${book}: ${todo.length} rows to rewrite (${done.size} done, ${skips.length} skipped by extract); model ${MODEL}, judge ${JUDGE} (primary ${PRIMARY}) at ${THRESHOLD}`);
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    // An OpenRouter writer waits here, before spending anything, while the account tops up.
    if (MODEL.includes('/') && !DRY) await waitForFunds(orKey(), `before ${book} batch ${i / BATCH + 1}`);
    let ok;
    try { ok = await runBatch(book, batch, files); } catch (e) {
      console.error(`[${ts()}] ${book}: STOPPED at batch ${i / BATCH + 1}: ${e.message}`);
      console.error(`[${ts()}] Every recorded row is saved in ${files.results}. Run the same command again to continue from here.`);
      process.exit(3);
    }
    if (DRY) break;
    const g = await guard();
    console.log(`[${ts()}] ${book}: batch ${i / BATCH + 1}/${Math.ceil(todo.length / BATCH)} ${ok ? 'recorded' : 'NOT recorded'}; weekly ${g.used ?? '?'}%`);
  }
}
