// gates.js — the mechanical "no information lost" gates for one rewritten note.
//
// checkRewrite(candidate, proposal) -> { failures: [code...], warnings: [code...], detail: {} }
//   candidate: a rows.js Candidate (prose, ult, templates, links)
//   proposal:  { template_id, note } from the model
// Any failure means the row ships unchanged. Warnings ship the row but put it
// at the top of the review report. The claim check (claims.js) is the one gate
// that needs a model; it is applied separately and only to rows that pass here.

'use strict';

const path = require('path');
const { followsTemplate, templateExamples, foldQuotes } = require('./lib.js');
const { detectSelfTalk } = require(path.join(__dirname, '../../src/workspace-tools/quality-tools'));

const ws = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// One "Alternate translation:" with its [bracket] options, each optionally
// labelled ("(1) [...]"), joined by "or". Only this span is AT text: prose after
// it on the same line stays visible to the bold, name and reference checks.
// A label may sit inside the marker: "Alternate translation, as in the UST:" (JHN-lfg1).
const AT_MARK = 'Alternate translation(?:,[^:\\[\\]]{1,40})?:';
const AT_SPAN_RE = new RegExp(`${AT_MARK}\\s*(?:\\([^)]*\\)\\s*)?\\[[^\\]]*\\](?:\\s*,?\\s*or\\s+(?:\\([^)]*\\)\\s*)?\\[[^\\]]*\\])*`, 'g');

/** [text] contents of every alternate translation, in order. */
function ats(note) {
  const out = [];
  for (const m of String(note).matchAll(AT_SPAN_RE)) {
    for (const b of m[0].matchAll(/\[([^\]]*)\]/g)) out.push(b[1]);
  }
  return out;
}

/** "Alternate translation:" markers not followed by a [bracket] option. */
function unbracketedAts(note) {
  const markers = (String(note).match(new RegExp(AT_MARK, 'g')) || []).length;
  return markers - (String(note).match(AT_SPAN_RE) || []).length;
}

/** The note with every AT span removed, so prose checks never see AT text. */
function proseOnly(note) {
  return String(note).replace(AT_SPAN_RE, ' ');
}

const bolds = (note) => [...proseOnly(note).matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]);
const curlyQuoted = (note) => [...proseOnly(note).matchAll(/“([^“”]+)”/g)].map((m) => m[1]);

// Words a rewrite may legitimately drop or swap: the style guide replaces
// "Hebrew"/"Greek"/"Aramaic" with "the original language", and these open or
// structure template sentences rather than carry content.
// The book's traditional author, as conservative Christians accept it. Naming
// him ("Paul means") is not a guess to check (Benjamin, 2026-12-17). Books whose
// author tradition is split or silent (Judges, Ruth, Samuel, Kings, Chronicles,
// Esther, Job, Psalms, Hebrews) are left out, so a name there still flags.
const AUTHORS = {
  GEN: ['Moses'], EXO: ['Moses'], LEV: ['Moses'], NUM: ['Moses'], DEU: ['Moses'], JOS: ['Joshua'],
  EZR: ['Ezra'], NEH: ['Nehemiah'], PRO: ['Solomon'], ECC: ['Solomon'], SNG: ['Solomon'],
  ISA: ['Isaiah'], JER: ['Jeremiah'], LAM: ['Jeremiah'], EZK: ['Ezekiel'], DAN: ['Daniel'],
  HOS: ['Hosea'], JOL: ['Joel'], AMO: ['Amos'], OBA: ['Obadiah'], JON: ['Jonah'], MIC: ['Micah'],
  NAM: ['Nahum'], HAB: ['Habakkuk'], ZEP: ['Zephaniah'], HAG: ['Haggai'], ZEC: ['Zechariah'], MAL: ['Malachi'],
  MAT: ['Matthew'], MRK: ['Mark'], LUK: ['Luke'], JHN: ['John'], ACT: ['Luke'],
  ROM: ['Paul'], '1CO': ['Paul'], '2CO': ['Paul'], GAL: ['Paul'], EPH: ['Paul'], PHP: ['Paul'], COL: ['Paul'],
  '1TH': ['Paul'], '2TH': ['Paul'], '1TI': ['Paul'], '2TI': ['Paul'], TIT: ['Paul'], PHM: ['Paul'],
  JAS: ['James'], '1PE': ['Peter'], '2PE': ['Peter'], '1JN': ['John'], '2JN': ['John'], '3JN': ['John'],
  JUD: ['Jude'], REV: ['John'],
};

// The people a letter is written to (Benjamin, 2026-12-17, O2): like the author,
// naming or dropping them needs no check.
const RECIPIENTS = {
  LUK: ['Theophilus'], ACT: ['Theophilus'],
  ROM: ['Romans', 'Roman'], '1CO': ['Corinthians', 'Corinthian'], '2CO': ['Corinthians', 'Corinthian'],
  GAL: ['Galatians', 'Galatian', 'Galatia'], EPH: ['Ephesians', 'Ephesian', 'Ephesus'], PHP: ['Philippians', 'Philippian', 'Philippi'],
  COL: ['Colossians', 'Colossian', 'Colossae'], '1TH': ['Thessalonians', 'Thessalonian', 'Thessalonica'], '2TH': ['Thessalonians', 'Thessalonian', 'Thessalonica'],
  '1TI': ['Timothy'], '2TI': ['Timothy'], TIT: ['Titus'], PHM: ['Philemon'], '3JN': ['Gaius'],
};
const known = (book) => [...(AUTHORS[book] || []), ...(RECIPIENTS[book] || [])];

const CAP_EXEMPT = new Set(['I', 'Hebrew', 'Greek', 'Aramaic', 'ULT', 'UST', 'Alternate', 'If', 'Here', 'This', 'The', 'These',
  'It', 'In', 'You', 'Your', 'See', 'Use', 'A', 'An', 'So', 'Or', 'And', 'But', 'For', 'When', 'As', 'There', 'That', 'They',
  'He', 'She', 'We', 'His', 'Her', 'Their', 'Some', 'Many', 'Other', 'Translate', 'Consider',
  'Therefore', 'Now', 'Then', 'Will', 'On', 'Having', 'Behold', 'Look', 'Let', 'May', 'Do', 'Who', 'What', 'Why', 'How']);

const midSentenceCaps = (text) => [...text.matchAll(/(?<=[^.!?:\s]\s+|[,;(]\s*)([A-Z][a-z]+)\b/g)].map((m) => m[1]);

/**
 * Names and titles in the old prose (bold, AT and quoted text masked): words
 * capitalized mid-sentence, plus sentence-initial capitalized words the ULT
 * itself capitalizes mid-sentence (so "Obadiah is speaking..." counts).
 */
function properNouns(prose, ult = '') {
  const text = proseOnly(prose).replace(/\*\*[^*]+\*\*/g, ' . ').replace(/“[^“”]*”/g, ' . ').replace(/\\n/g, ' . ');
  const ultNames = new Set(midSentenceCaps(String(ult)));
  const out = new Set(midSentenceCaps(text));
  for (const w of text.match(/\b[A-Z][a-z]+\b/g) || []) if (ultNames.has(w)) out.add(w);
  return [...out].filter((w) => !CAP_EXEMPT.has(w));
}

// A name in the speaker's or author's place: "Paul is using", "Boaz is referring
// to", "Moses, quoting God, is leaving out". Benjamin, 2026-12-01: such a name is
// carried over when it can be, but losing it (F1) or guessing it (D8) ships the
// row tagged for human review instead of holding it back.
const ROLE_RE = '(?:(?:is|was|are|were)\\s+(?:not\\s+)?(?:using|speaking|saying|assuming|referring|addressing|quoting|writing|describing|telling|asking|talking|emphasizing|implying|leaving|reminding|warning|comparing|contrasting|exaggerating|expressing)|uses|assumes|speaks|says|said|refers|addresses|quotes|describes|asks|tells|implies|means)';
function inSpeakerRole(text, w) {
  // "John the Baptist is using", "John is not referring", "Moses, quoting God, is leaving out".
  // ...and "Luke probably means" (ACT-k88n).
  return new RegExp(`\\b${w}(?:\\s+the\\s+[A-Z]\\w*)?(?:,\\s*quoting\\s+[A-Z]\\w*,)?(?:\\s+(?:probably|likely|possibly|perhaps))?\\s+${ROLE_RE}\\b`).test(proseOnly(text));
}

/** Scripture links ([3:3](../03/03.md)), bare chapter:verse refs, and URLs. */
function references(note) {
  const s = String(note);
  const links = s.match(/\[[^\]]*\d+:\d+[^\]]*\]\([^)]*\)/g) || [];
  const bare = s.replace(/\[[^\]]*\]\([^)]*\)/g, ' ').match(/\b\d+:\d+(?:[-–]\d+)?\b/g) || [];
  const urls = (s.match(/https?:\/\/[^\s)\]]+/g) || []).map((u) => u.replace(/[.,;:]+$/, ''));
  return [...links, ...bare, ...urls];
}

/** ALL-CAPS template placeholders (SPEAKER, THING, POINT OF COMPARISON) and bracket stubs left unfilled. */
function leftoverPlaceholders(note, template, candidate) {
  const known = new Set((template.match(/\b[A-Z][A-Z0-9]+\b/g) || []));
  const context = `${candidate.prose} ${candidate.ult}`;
  const left = (proseOnly(note).match(/\b[A-Z][A-Z0-9]+\b/g) || []).filter((w) => known.has(w) && !context.includes(w));
  if (/\[(text|other_metaphor|non-metaphor|ALT|AT)\]/i.test(note)) left.push('[stub]');
  return left;
}

function quotePairProblem(atText, boldText) {
  // The AT carries only the part of the quote it replaces, so one mark alone is
  // normal. Flag only when the quoted ULT words hold both marks of a pair and
  // the AT holds exactly one of them.
  const both = (s, o, c) => s.includes(o) && s.includes(c);
  const one = (s, o, c) => s.includes(o) !== s.includes(c);
  return both(boldText, '“', '”') && one(atText, '“', '”');
}

/**
 * checkRewrite(candidate, proposal, { names }) — names: the book's proper nouns
 * (bookNames over the whole-book ULT), so a name opening a sentence is caught.
 */
function checkRewrite(candidate, proposal, { names = new Set() } = {}) {
  const failures = [];
  const warnings = [];
  const detail = {};
  const note = String(proposal && proposal.note || '');
  const tpl = candidate.templates.find((t) => t.id === (proposal && proposal.template_id));

  if (!note.trim()) return { failures: ['empty_note'], warnings, detail };
  if (note === candidate.Note) return { failures: ['no_change'], warnings, detail };
  if (/[\t\r\n]/.test(note)) failures.push('raw_newline_or_tab');
  if (!tpl) failures.push('unknown_template');

  // G1 bold spans are ULT text for this verse.
  const ult = ws(candidate.ult);
  // ULT supplied words carry braces ("{be} the glory"); bold may leave them out (O1).
  const ultBare = ws(String(candidate.ult).replace(/[{}]/g, ''));
  // Capital letters are ignored: a sentence-opening **Grace** may be bolded as **grace** (O6, Benjamin 2026-12-18).
  const ultLow = ult.toLowerCase(), ultBareLow = ultBare.toLowerCase();
  const badBold = bolds(note).filter((b) => !ultLow.includes(ws(b).toLowerCase()) && !ultBareLow.includes(ws(b.replace(/[{}]/g, '')).toLowerCase()));
  if (badBold.length) { failures.push('bold_not_in_ult'); detail.bold_not_in_ult = badBold; }
  // ...and ULT words the old note pointed at are still mentioned.
  const oldSpans = [...bolds(candidate.prose), ...curlyQuoted(candidate.prose)].filter((s) => ult.includes(ws(s)));
  const lc = proseOnly(note).toLowerCase();
  const droppedSpans = oldSpans.filter((s) => !lc.includes(ws(s).toLowerCase()));
  if (droppedSpans.length) { warnings.push('old_span_dropped'); detail.old_span_dropped = droppedSpans; }

  // G2 alternate translations keep their wording; none are invented.
  const oldAts = ats(candidate.prose);
  const newAts = ats(note);
  // Quotes compare folded: the rewrite's quotes are curled by the bot's own script.
  const fold = (xs) => xs.map(foldQuotes);
  const lostAts = oldAts.filter((a) => !fold(newAts).includes(foldQuotes(a)));
  const inventedAts = newAts.filter((a) => !fold(oldAts).includes(foldQuotes(a)));
  if (lostAts.length) { failures.push('at_lost_or_changed'); detail.at_lost_or_changed = lostAts; }
  if (inventedAts.length) { failures.push('at_invented'); detail.at_invented = inventedAts; }
  // Each AT opens with "[", optionally after a label such as "(1)" or "(adding a period after “spirit”)".
  if (unbracketedAts(note)) failures.push('at_not_bracketed');
  // An old AT the bracket parser cannot see could be dropped unnoticed.
  if (unbracketedAts(candidate.prose)) failures.push('old_at_unbracketed');
  if (tpl && /Alternate translation:/.test(tpl.template) && !oldAts.length) warnings.push('template_at_omitted');
  const boldText = bolds(note).join(' ');
  if (newAts.some((a) => quotePairProblem(a, boldText))) warnings.push('at_quote_pair');

  // G3 links: none in the new note. Current notes drop See links as policy, so a
  // dropped link never holds a row (Benjamin, JHN-fz6f, 2026-12-01); the report
  // still lists one whose information lives nowhere else.
  if (/rc:\/\/|\[\[/.test(note)) failures.push('link_in_note');
  const uncovered = (candidate.links || []).filter((l) => l.covered !== true);
  if (uncovered.length) { warnings.push('link_not_covered'); detail.link_not_covered = uncovered.flatMap((l) => l.targets); }

  // G4 names and references survive.
  const lostNames = properNouns(candidate.prose, candidate.ult).filter((w) => !new RegExp(`\\b${w}\\b`).test(note));
  const authorsHere = known(candidate.book);
  // Dropping the book's author ("Paul is using" -> "The expression") needs no check either.
  const authorDropped = lostNames.filter((w) => authorsHere.includes(w));
  if (authorDropped.length) { warnings.push('author_dropped'); detail.author_dropped = authorDropped; }
  const lostSpeakers = lostNames.filter((w) => inSpeakerRole(candidate.prose, w) && !authorDropped.includes(w));
  const lostOther = lostNames.filter((w) => !lostSpeakers.includes(w) && !authorDropped.includes(w));
  if (lostSpeakers.length) { warnings.push('speaker_name_dropped'); detail.speaker_name_dropped = lostSpeakers; }
  // O4 (Benjamin, 2026-12-17): a dropped side name ships tagged for review; the claim check catches a lost point.
  if (lostOther.length) { warnings.push('proper_noun_dropped'); detail.proper_noun_dropped = lostOther; }
  // ...and none is added. A name in neither the old note nor the verse was
  // worked out by the model (a speaker it inferred), so the row keeps its text;
  // one taken from the verse ships flagged for a human look.
  const has = (text, w) => new RegExp(`\\b${w}\\b`).test(text);
  const atAnyPosition = (proseOnly(note).match(/\b[A-Z][a-z]+\b/g) || []).filter((w) => names.has(w) && !CAP_EXEMPT.has(w));
  const authors = known(candidate.book);
  const newNames = [...new Set([...properNouns(note, candidate.ult), ...atAnyPosition])].filter((w) => !has(candidate.prose, w));
  // The book's author needs no check, wherever he is named.
  const authorNamed = newNames.filter((w) => authors.includes(w));
  if (authorNamed.length) { warnings.push('author_named'); detail.author_named = authorNamed; }
  const added = newNames.filter((w) => !authors.includes(w));
  // A name in the template's own wording ("asking God to bless") is not the
  // model's inference, but it may be example text left unreplaced: flag it.
  const fromTemplate = added.filter((w) => !has(candidate.ult, w) && tpl && has(tpl.template, w));
  if (fromTemplate.length) { warnings.push('name_from_template'); detail.name_from_template = fromTemplate; }
  const inferred = added.filter((w) => !has(candidate.ult, w) && !fromTemplate.includes(w));
  // The model's best guess at the speaker (D8) ships for a person to check; any
  // other name it brought in is invention, and the row keeps its text.
  const guessedSpeakers = inferred.filter((w) => inSpeakerRole(note, w));
  const invented = inferred.filter((w) => !guessedSpeakers.includes(w));
  if (guessedSpeakers.length) { warnings.push('speaker_inferred'); detail.speaker_inferred = guessedSpeakers; }
  if (invented.length) { failures.push('name_added'); detail.name_added = invented; }
  const fromVerse = added.filter((w) => !inferred.includes(w) && !fromTemplate.includes(w));
  if (fromVerse.length) { warnings.push('name_from_verse'); detail.name_from_verse = fromVerse; }
  const lostRefs = references(candidate.prose).filter((r) => !note.includes(r));
  if (lostRefs.length) { failures.push('reference_dropped'); detail.reference_dropped = lostRefs; }

  // G6 the note now follows the template it names.
  if (tpl) {
    let f = followsTemplate(note, tpl.template, tpl.id);
    // O3: "those to whom he is speaking" may name the audience ("the Galatians").
    const aud = RECIPIENTS[candidate.book] || [];
    if (!f.ok && aud.length && /those to whom he is speaking/.test(tpl.template)) {
      const named = note.replace(new RegExp(`\\bthe (?:${aud.join('|')})(?: believers)?\\b`, 'g'), 'those to whom he is speaking');
      if (named !== note) f = followsTemplate(named, tpl.template, tpl.id);
    }
    if (!f.phrase) failures.push('template_untestable'); // no fixed phrase to prove the note follows it
    else if (!f.ok) { failures.push('template_phrase_missing'); detail.template_phrase = f.phrase; }
    const left = leftoverPlaceholders(note, tpl.template, candidate);
    // The matcher lets example words ("bless Person") stand for anything, so
    // one copied into the note unreplaced must be caught here.
    const context = `${candidate.prose} ${candidate.ult}`;
    if (f.phrase) for (const e of templateExamples(f.phrase, tpl.id)) if (note.includes(e) && !context.includes(e)) left.push(e);
    if (left.length) { failures.push('placeholder_left'); detail.placeholder_left = left; }
  }
  const selfTalk = detectSelfTalk(note);
  if (selfTalk) { failures.push('self_talk'); detail.self_talk = selfTalk; }

  return { failures, warnings, detail };
}

/** Words the ULT capitalizes mid-sentence anywhere in the book: its names. */
function bookNames(ultText) {
  const text = String(ultText);
  const lower = new Set(text.match(/\b[a-z]+\b/g) || []);
  return [...new Set(midSentenceCaps(text))].filter((w) => !CAP_EXEMPT.has(w) && !lower.has(w.toLowerCase())).sort();
}

module.exports = { AUTHORS, RECIPIENTS, checkRewrite, ats, bolds, properNouns, references, bookNames };
