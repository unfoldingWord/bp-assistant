// recurrence-index.js — book-scoped recurrence index for "see how you translated" notes.
//
// Pure helpers only: nothing here reads context.json or the pipeline directory.
// The notes pipeline supplies file contents and writes the result to
// recurrence_index.json; these functions are unit-testable in isolation.
//
// Key idea: a phrase is identified by its original-language Strong's sequence
// (falling back to its consonantal Hebrew text) so that the same phrase is
// recognised across chapters even when the English wording drifts.

const path = require('path');
const { BOOK_NAMES } = require('../api-runner/verse-data');

// Cantillation / word-joiner / maqaf class. Deliberately identical to the
// CANT_RE defined inside quality-tools.js — duplicated rather than shared so
// that module keeps its own copy.
const CANT_RE = /[֑-֯⁠־]/g;

// Single-word keys only earn a see-how pointer when the earlier note's tA
// article is a consistency-bearing type. Without this guard every repeat of a
// noted common word would collect a pointer.
const SEE_HOW_SINGLE_WORD_SREFS = new Set([
  'translate-names',
  'translate-unknown',
  'translate-transliterate',
  'translate-hebrewmonths',
  'figs-idiom',
  'figs-euphemism',
  'translate-symaction',
  'writing-symlanguage',
  'translate-kinship',
]);

// tA articles whose notes are wanted at EVERY occurrence, so they are never
// folded into a pointer, never rewritten as a pointer, never used
// as a pointer target, and never injected. issue-identification/SKILL.md:28
// requires hinneh foregrounding to be noted every time it appears.
//
// Pronoun and "you" notes name the referent at their own verse, which changes
// from one occurrence to the next. In JER 13-51 and EZK 1-41 editors deleted or
// rewrote 24 of 33 writing-pronouns pointers and 8 of 10 figs-you/yousingular
// pointers, replacing each with a note naming who the pronoun refers to there.
const SEE_HOW_NEVER_FOLD_SREFS = new Set([
  'writing-foreground',
  'writing-pronouns',
  'figs-you',
  'figs-yousingular',
]);

// tA articles whose note is about the CONSTRUCTION at that occurrence, not
// about the wording: the same lexemes recur as a plain statement or command
// and the note no longer applies. JER 8:4 asks "will they fall and not rise?"
// (figs-rquestion); JER 25:27 repeats "fall and do not rise" as a command, and
// used to collect a figs-rquestion pointer back to 8:4 anyway. A pointer or an
// later-occurrence pointer for these is only allowed where the issue pass
// independently flagged the same article -- recurrence of the words is not
// evidence that the construction recurred.
const SEE_HOW_CONTEXT_DEPENDENT_SREFS = new Set([
  'figs-rquestion',
  'figs-declarative',
  'figs-imperative',
  'figs-imperative3p',
  'figs-exclamations',
]);

// Articles that are context-dependent only when the note sits on ONE word. A
// one-word euphemism is an ordinary word used in a special sense, so its next
// appearance is usually literal: JER 10:20 "my sons ... are not" (= dead) is a
// euphemism on אַיִן, but JER 30:5 "there is no peace" is plain negation and
// used to collect a figs-euphemism pointer back to 10:20. Multi-word
// euphemisms ("slept with his fathers") are fixed phrases and keep injecting.
const SEE_HOW_SINGLE_WORD_CONTEXT_DEPENDENT_SREFS = new Set(['figs-euphemism']);

// Ultra-frequent lemmas that never earn a single-word pointer. Stored both as
// Strong's numbers and as consonant-only Hebrew so either key form matches.
// Strong's numbers are stored zero-padded to four digits, the form UHB and
// en_ult write in x-strong (H0430, not H430). Lookups canonicalise both sides
// through normalizeStrong so either spelling matches.
const SEE_HOW_STOPLIST = new Set([
  // Strong's
  'H3068', 'H0430', 'H0559', 'H1961', 'H3605', 'H0834', 'H0853', 'H0413', 'H5921',
  'H3808', 'H1121', 'H0776', 'H5971', 'H4428', 'H1697', 'H3027', 'H3117',
  'H3478', 'H6440', 'H3651', 'H1004', 'H3588',
  // consonant-only Hebrew
  'יהוה', 'אלהים', 'אמר', 'היה', 'כל', 'אשר', 'את', 'אל', 'על', 'לא',
  'בן', 'ארץ', 'עם', 'מלך', 'דבר', 'יד', 'יום', 'ישראל', 'פנים', 'כן',
  'בית', 'כי',
]);

// Articles keyed on a proper name. A name's Strong's number is as specific as
// its spelling, so a recurrence is a recurrence whatever prefix or ending the
// word carries. Every other single-word key is a common word, and a lemma
// number alone says nothing about which form of it a note was written for.
const SEE_HOW_NAME_SREFS = new Set([
  'translate-names',
  'translate-transliterate',
  'translate-hebrewmonths',
]);

// A phrase whose source text turns up in more than this many books of the
// corpus is a common formula, not a distinctive rendering worth a cross-book
// pointer. Without it every "the word of Yahweh" would earn one.
const CROSS_BOOK_MAX_BOOKS = 8;

// "See how you translated ..." pointers a phrase may get in one chapter (#494).
// The chapter's earliest pointer for a phrase ships; every later one is dropped,
// whether it was a flagged row turned into a pointer or a synthesized one.
const SEE_HOW_MAX_POINTERS_PER_CHAPTER = 1;

/** English book name for a USFM code, for prose cross-book pointers. */
function bookDisplayName(book) {
  const code = String(book || '').toUpperCase();
  return BOOK_NAMES[code] || code;
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/**
 * Canonical Strong's number: strip the `c:`/`b:` prefixes the aligner adds and
 * zero-pad the numeric part to four digits, which is how UHB and en_ult write
 * it. Without the padding "H559" and "H0559" are two different keys.
 */
function normalizeStrong(raw) {
  const s = String(raw || '').replace(/^(?:[a-z]:)+/, '');
  const m = s.match(/^([HG])(\d+)([a-z]?)$/);
  if (m) return `${m[1]}${m[2].padStart(4, '0')}${m[3]}`;
  return /^[HG]\d/.test(s) ? s : null;
}

/**
 * Resolve a workspace-relative path against the workspace root; an absolute
 * path is returned unchanged. Shared so notes-pipeline and quality-tools locate
 * DOOR43_REPOS_PATH identically (one used to join it raw, the other resolved).
 */
function resolveWorkspacePath(p, baseDir) {
  const raw = String(p || '');
  if (!raw) return '';
  return path.isAbsolute(raw) ? raw : path.resolve(baseDir || '.', raw);
}

/** The local Door43 clone root, resolved the same way everywhere. */
function resolveDoor43ReposPath(baseDir) {
  return resolveWorkspacePath(
    process.env.DOOR43_REPOS_PATH || '/srv/bot/workspace/door43-repos',
    baseDir
  );
}

/**
 * Consonant-only tokens for a Hebrew string. NFC first (this repo's recurring
 * bug class), word-joiner removed so prefixed forms stay one token, maqaf
 * treated as a word break, then every point/accent stripped.
 */
function hebTokens(text) {
  return String(text || '')
    .normalize('NFC')
    .replace(/⁠/g, '')
    .replace(/־/g, ' ')
    .replace(/[֑-ׇ]/g, '')
    .split(/[\s׀׃.,;:!?"'’“”()\[\]]+/)
    .filter(Boolean);
}

/** Cantillation-stripped NFC form, used for whole-string comparisons. */
function stripCant(text) {
  return String(text || '').normalize('NFC').replace(CANT_RE, '');
}

// ---------------------------------------------------------------------------
// Aligned USFM → ordered original-language words per verse
// ---------------------------------------------------------------------------

/**
 * Walk aligned ULT USFM and emit one record per `\zaln-s` milestone, in verse
 * order. Milestone open order is original-language word order, so the result is
 * the verse's Hebrew/Greek word sequence with its Strong's numbers.
 *
 * A milestone repeated for a discontiguous English rendering is collapsed, so
 * each source word appears once per verse.
 *
 * This is a copy of the milestone-stack walk in index-tools.js
 * (`parseAlignedUsfm`); that function is left alone because curate-data depends
 * on its exact output shape.
 *
 * @param {string} content aligned USFM
 * @returns {Array<{book:string,chapter:number,verse:string,ref:string,strong:string,heb:string,occurrence:(number|null)}>}
 */
function parseAlignedUsfmSpans(content) {
  const out = [];
  let book = '', chapter = 0, verse = '0';
  const idMatch = String(content || '').match(/\\id\s+(\S+)/);
  if (idMatch) book = idMatch[1].substring(0, 3).toUpperCase();

  const ZALN_S = /\\zaln-s\s+\|([^\\]*?)\\?\*/g;
  const ZALN_E = /\\zaln-e\\?\*/g;
  const VERSE_RE = /\\v\s+(\d+[-\d]*|front)/g;

  const seenPerVerse = new Map(); // ref -> Set of dedupe keys
  const stackDepthByRef = new Map();

  for (const rawLine of String(content || '').split('\n')) {
    let trimmed = rawLine.trim();
    const cm = trimmed.match(/^\\c\s+(\d+)/);
    if (cm) { chapter = parseInt(cm[1], 10); verse = '0'; trimmed = trimmed.slice(cm[0].length).trim(); }
    if (!trimmed || !chapter) continue;

    // A line can carry several verses (the AMO 8 shape). Verse markers are
    // tokenized positionally, so a verse marker changes the current verse only
    // for what follows it on that line rather than claiming the whole line.
    const tokens = [];
    let m;
    ZALN_S.lastIndex = 0;
    while ((m = ZALN_S.exec(trimmed)) !== null) tokens.push({ idx: m.index, attrs: m[1] });
    ZALN_E.lastIndex = 0;
    while ((m = ZALN_E.exec(trimmed)) !== null) tokens.push({ idx: m.index, close: true });
    VERSE_RE.lastIndex = 0;
    while ((m = VERSE_RE.exec(trimmed)) !== null) {
      tokens.push({ idx: m.index, verse: String(m[1]).split('-')[0] });
    }
    tokens.sort((a, b) => a.idx - b.idx);

    for (const tok of tokens) {
      if (tok.verse !== undefined) { verse = tok.verse; continue; }
      const ref = `${chapter}:${verse}`;
      if (!seenPerVerse.has(ref)) seenPerVerse.set(ref, new Set());
      const seen = seenPerVerse.get(ref);
      if (tok.close) {
        stackDepthByRef.set(ref, Math.max(0, (stackDepthByRef.get(ref) || 0) - 1));
        continue;
      }
      stackDepthByRef.set(ref, (stackDepthByRef.get(ref) || 0) + 1);
      const sM = tok.attrs.match(/x-strong="([^"]*)"/);
      const cM = tok.attrs.match(/x-content="([^"]*)"/);
      const oM = tok.attrs.match(/x-occurrence="(\d+)"/);
      const strong = sM ? sM[1] : '';
      const heb = cM ? cM[1] : '';
      const occurrence = oM ? parseInt(oM[1], 10) : null;
      const dedupe = `${strong}|${heb}|${occurrence == null ? '' : occurrence}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ book, chapter, verse, ref, strong, heb, occurrence });
    }
  }
  return out;
}

/**
 * Word list from unaligned UHB USFM (`\w form|...strong="c:H1961"...\w*`).
 *
 * Fills verses the aligned ULT does not cover, and — via `sepAfter`, the literal
 * separator that follows each word in the source (a maqaf `־` or a space) —
 * lets a multi-word span be sliced back out byte-for-byte. That exactness
 * matters: syncCanonicalHebrewQuotes compares a row's Quote against the source
 * literally, and a rebuilt-with-spaces quote is tagged ISSUE:MATCH_FAIL.
 */
function parseHebrewUsfmWords(content) {
  const out = [];
  let book = '', chapter = 0, verse = '0';
  const idMatch = String(content || '').match(/\\id\s+(\S+)/);
  if (idMatch) book = idMatch[1].substring(0, 3).toUpperCase();
  const WORD = /\\w\s+([^|\\]+)\|([^\\]*?)\\w\*/g;
  const HEB_VERSE_RE = /\\v\s+(\d+[-\d]*|front)/g;

  for (const rawLine of String(content || '').split('\n')) {
    let trimmed = rawLine.trim();
    const cm = trimmed.match(/^\\c\s+(\d+)/);
    if (cm) { chapter = parseInt(cm[1], 10); verse = '0'; trimmed = trimmed.slice(cm[0].length).trim(); }
    if (!trimmed || !chapter) continue;
    let m;
    // Verse markers are positional here too - see parseAlignedUsfmSpans.
    const verseMarks = [];
    HEB_VERSE_RE.lastIndex = 0;
    while ((m = HEB_VERSE_RE.exec(trimmed)) !== null) {
      verseMarks.push({ idx: m.index, verse: String(m[1]).split('-')[0] });
    }
    const verseAt = (idx) => {
      let v = verse;
      for (const mark of verseMarks) {
        if (mark.idx > idx) break;
        v = mark.verse;
      }
      return v;
    };
    WORD.lastIndex = 0;
    const lineWords = [];
    while ((m = WORD.exec(trimmed)) !== null) {
      const attrs = m[2] || '';
      const sM = attrs.match(/strong="([^"]*)"/);
      const wordVerse = verseAt(m.index);
      lineWords.push({
        book,
        chapter,
        verse: wordVerse,
        ref: `${chapter}:${wordVerse}`,
        strong: sM ? sM[1] : '',
        heb: m[1].trim(),
        occurrence: null,
        sepAfter: ' ',
        _start: m.index,
        _end: m.index + m[0].length,
      });
    }
    // The literal text between two words is the separator that must be
    // reproduced when a span is sliced back out — usually a maqaf or a space.
    for (let i = 0; i < lineWords.length; i++) {
      const next = lineWords[i + 1];
      const between = next ? trimmed.slice(lineWords[i]._end, next._start) : '';
      lineWords[i].sepAfter = between.includes('־') ? '־' : ' ';
      delete lineWords[i]._start;
      delete lineWords[i]._end;
      out.push(lineWords[i]);
    }
    if (verseMarks.length) verse = verseMarks[verseMarks.length - 1].verse;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

// יוֹם means "day", "days", "lifetime" or "time" depending on its form, so a
// phrase built from it and other stoplisted lemmas only is told apart by its
// wording: H3605+H3117 covers כָּל־הַיּוֹם "all day long" (JER 20:7),
// כָּל־הַיָּמִים "always" (JER 31:36) and כָּל יְמֵיכֶם "all your life"
// (JER 35:7). Editors rewrote all four pointers that joined them.
const FORM_SENSITIVE_STRONGS = new Set(['H3117']);

/**
 * The Strong's key for a lemma sequence, or '' when it is not a usable key.
 * A multi-word sequence of stoplisted lemmas that includes a form-sensitive one
 * (see FORM_SENSITIVE_STRONGS) gets no Strong's key, so it is keyed by its
 * consonantal text. Other stoplist-only formulas ("the word of Yahweh") keep
 * their Strong's key: editors kept those pointers across דבר / דברי / כדבר.
 */
function strongKeyFor(strongs) {
  if (!strongs.length || !strongs.every(Boolean)) return '';
  if (strongs.length > 1
    && strongs.some((s) => FORM_SENSITIVE_STRONGS.has(s))
    && strongs.every((s) => SEE_HOW_STOPLIST.has(s))) return '';
  return strongs.join('+');
}

function keysFromWordRun(run) {
  const strongs = run.map((w) => normalizeStrong(w.strong));
  const textTokens = run.flatMap((w) => hebTokens(w.heb));
  return {
    strongKey: strongKeyFor(strongs),
    textKey: textTokens.length ? textTokens.join('+') : '',
  };
}

/**
 * Derive both key forms for a prepared item's original-language quote.
 * `alignmentEntries` is the alignment_data.json array for the item's verse:
 * `[{ eng, heb, heb_pos, strong, occurrence }]`.
 */
function deriveRecurrenceKeys({ origQuote = '', alignmentEntries = [] } = {}) {
  const segments = String(origQuote || '').split('&');
  const allTokens = [];
  const strongs = [];
  let allResolved = true;

  const byToken = new Map();
  for (const entry of alignmentEntries || []) {
    for (const tok of hebTokens(entry && entry.heb)) {
      if (!byToken.has(tok)) byToken.set(tok, entry);
    }
  }

  for (const segment of segments) {
    for (const tok of hebTokens(segment)) {
      allTokens.push(tok);
      const entry = byToken.get(tok);
      const strong = entry ? normalizeStrong(entry.strong) : null;
      if (strong) strongs.push(strong); else allResolved = false;
    }
  }

  return {
    strongKey: allResolved ? strongKeyFor(strongs) : '',
    textKey: allTokens.length ? allTokens.join('+') : '',
  };
}

/**
 * The single key used to group occurrences: the Strong's sequence when every
 * quote word resolves through alignment data, otherwise the consonantal text.
 */
function deriveRecurrenceKey(args) {
  const { strongKey, textKey } = deriveRecurrenceKeys(args);
  return strongKey || textKey;
}

function keyWordCount(key) {
  return String(key || '').split('+').filter(Boolean).length;
}

/**
 * Eligibility guard: multi-word keys always qualify; single-word keys need a
 * consistency-bearing tA article and a lemma that is not ultra-frequent.
 */
/**
 * True for articles whose applicability depends on the construction present at
 * the occurrence rather than on the repeated wording. See
 * SEE_HOW_CONTEXT_DEPENDENT_SREFS and SEE_HOW_SINGLE_WORD_CONTEXT_DEPENDENT_SREFS.
 */
function isContextDependentSref(sref, key = '') {
  const s = String(sref || '');
  if (SEE_HOW_CONTEXT_DEPENDENT_SREFS.has(s)) return true;
  return SEE_HOW_SINGLE_WORD_CONTEXT_DEPENDENT_SREFS.has(s) && keyWordCount(key) === 1;
}

function isSeeHowEligible(key, sref) {
  if (!key) return false;
  if (SEE_HOW_NEVER_FOLD_SREFS.has(String(sref || ''))) return false;
  const parts = String(key).split('+').filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length > 1) return true;
  if (!SEE_HOW_SINGLE_WORD_SREFS.has(String(sref || ''))) return false;
  if (SEE_HOW_STOPLIST.has(normalizeStrong(parts[0]) || parts[0])) return false;
  return true;
}

// Inseparable prefixes (and, the, in, like, to, from, that). Ignored when
// comparing two forms of one word, so "the man" still matches "man".
const PREFIX_LETTERS = new Set(['ו', 'ה', 'ב', 'כ', 'ל', 'מ', 'ש']);

function stripPrefixLetters(token) {
  let t = token;
  for (let i = 0; i < 2 && t.length > 2 && PREFIX_LETTERS.has(t[0]); i++) t = t.slice(1);
  return t;
}

/**
 * True when two single-word quotes are the same form of the word, ignoring
 * attached prefix particles and vowel points. A Strong's number names the
 * lemma, so H0376 covers "a man" (אִישׁ, each man), "men of" (אַנְשֵׁי, men of
 * war) and "the men" (הָאֲנָשִׁים): three different expressions. JER 39:4 "men
 * of war" was pointed back to JER 23:27 "each man" and told it also occurred at
 * 39:17 "the men whom you fear" for exactly that reason.
 */
function sameSingleWordForm(a, b) {
  const ta = hebTokens(a);
  const tb = hebTokens(b);
  if (ta.length !== 1 || tb.length !== 1) return false;
  const [x, y] = [ta[0], tb[0]];
  if (x === y) return true;
  const [sx, sy] = [stripPrefixLetters(x), stripPrefixLetters(y)];
  return sx === sy || sx === y || x === sy;
}

/**
 * Whether two occurrences of `key` count as the same phrase. Multi-word keys
 * and name keys always do (their Strong's sequence is specific enough); a
 * single common word has to match in form as well. A quote that is missing or
 * is not exactly one word cannot be compared, so it is allowed through, as
 * before this check.
 */
function sameFormForKey(key, sref, quoteA, quoteB) {
  if (keyWordCount(key) !== 1) return true;
  if (SEE_HOW_NAME_SREFS.has(String(sref || ''))) return true;
  if (hebTokens(quoteA).length !== 1 || hebTokens(quoteB).length !== 1) return true;
  return sameSingleWordForm(quoteA, quoteB);
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * Canonical TN link: `[C:V](../CC/VV.md)`. Both chapter and verse pad to three
 * digits for PSA, two otherwise. Verse bridges link on their first verse.
 */
function formatTnLink(book, chapter, verse) {
  const pad = String(book || '').toUpperCase() === 'PSA' ? 3 : 2;
  const ch = String(chapter == null ? '' : chapter).trim();
  const vs = String(verse == null ? '' : verse).trim().split(/[-–]/)[0];
  if (!ch || !vs) return '';
  return `[${ch}:${vs}](../${ch.padStart(pad, '0')}/${vs.padStart(pad, '0')}.md)`;
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * What the pointer sentence calls the phrase. Wording follows the published
 * corpus:
 *   same tA article + identical GL wording → bolded quote
 *   same tA article, different wording     → this name / word / phrase / expression
 *   different tA article                   → the similar expression
 */
function seeHowSubject({ glQuote = '', sameSref = false, sameWording = false, sref = '' } = {}) {
  if (sameSref && sameWording && String(glQuote || '').trim()) {
    return `**${String(glQuote).trim()}**`;
  }
  if (!sameSref) return 'the similar expression';
  const words = countWords(glQuote);
  if (String(sref || '') === 'translate-names') return 'this name';
  // No GL wording to characterise (e.g. a deterministically injected pointer)
  // — fall back to the corpus's most common frame.
  if (words === 0) return 'the similar expression';
  if (words === 1) return 'this word';
  if (words >= 2 && words <= 5) return 'this phrase';
  return 'this expression';
}

/**
 * The pointer sentence.
 *
 * Same-book pointers use the canonical relative link `[C:V](../CC/VV.md)`.
 * Cross-book pointers (`targetBook` set and different from `book`) are written
 * as prose naming the book — `... in Isaiah 36:3.` — because that is what the
 * published corpus does: markdown cross-book links occur about ten times in
 * total, prose in the rest.
 */
function buildSeeHowSentence({
  book = '',
  targetRef = '',
  glQuote = '',
  sameSref = false,
  sameWording = false,
  sref = '',
  targetBook = '',
} = {}) {
  const [ch, vs] = String(targetRef || '').split(':');
  const subject = seeHowSubject({ glQuote, sameSref, sameWording, sref });

  const other = String(targetBook || '').toUpperCase();
  if (other && other !== String(book || '').toUpperCase()) {
    const c = String(ch == null ? '' : ch).trim();
    const v = String(vs == null ? '' : vs).trim().split(/[-–]/)[0];
    if (!c || !v) return '';
    return `See how you translated ${subject} in ${bookDisplayName(other)} ${c}:${v}.`;
  }

  const link = formatTnLink(book, ch, vs);
  if (!link) return '';
  return `See how you translated ${subject} in ${link}.`;
}

/** Token sequence of a recurrence key (Strong's numbers, or text tokens). */
function keyTokens(key) {
  return String(key || '').split('+').filter(Boolean);
}

/** True when `a`'s token sequence appears contiguously inside `b`'s. */
function isKeySubsequence(a, b) {
  const ta = keyTokens(a);
  const tb = keyTokens(b);
  if (!ta.length || ta.length > tb.length) return false;
  for (let i = 0; i + ta.length <= tb.length; i++) {
    let ok = true;
    for (let k = 0; k < ta.length; k++) {
      if (ta[k] !== tb[i + k]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Decide which later verses each of a set of overlapping keys may point at.
 *
 * A fixed formula and its sub-phrases match overlapping verse sets. On
 * published ZEC 8, "thus says Yahweh of hosts", its two three-word sub-phrases
 * and a five-word variant all belong to one cluster; each used to claim the
 * same later verses and write a near-identical pointer there. Picking the longest
 * key instead lost the list entirely, because the five-word variant occurs once.
 *
 * So the carrier is the key that COVERS the most verses. It takes all of them;
 * every other key in the cluster takes only the verses not already taken by a
 * key processed before it. Within a cluster no verse is claimed twice and none is
 * lost: the union of the returned lists equals the union of the inputs.
 *
 * Keys related by containment form one cluster, so a chain A subset B subset C
 * is resolved together. Ordering is coverage, then token count, then the earlier
 * anchor verse, then the key string, so the result is deterministic.
 *
 * @param {Array<{key: string, anchorVerse: (number|string), verses: Array<string>}>} groups
 *   One entry per key with an anchor in the current chapter. `verses` is that
 *   key's in-range occurrence verses; the anchor's own verse is dropped here.
 * @returns {Map<string, string[]>} key -> the verses that key may list
 */
function assignPointerVerses(groups) {
  const list = [];
  const seenKeys = new Set();
  for (const g of groups || []) {
    if (!g || !g.key || seenKeys.has(g.key)) continue;
    seenKeys.add(g.key);
    const n = parseInt(g.anchorVerse, 10);
    const anchorVerse = Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
    const verses = dedupeVerseList(g.verses)
      .filter((v) => verseNumber(v) !== anchorVerse);
    list.push({ key: String(g.key), tokens: keyTokens(g.key), anchorVerse, verses });
  }
  const out = new Map();
  if (!list.length) return out;

  // Union keys related by containment into clusters.
  const parent = list.map((_, i) => i);
  const find = (x) => { let r = x; while (parent[r] !== r) { parent[r] = parent[parent[r]]; r = parent[r]; } return r; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[rb] = ra; };
  for (let i = 0; i < list.length; i++) {
    for (let j = 0; j < list.length; j++) {
      if (i === j) continue;
      if (list[i].tokens.length >= list[j].tokens.length) continue;
      if (isKeySubsequence(list[i].key, list[j].key)) union(i, j);
    }
  }

  const clusters = new Map();
  for (let i = 0; i < list.length; i++) {
    const root = find(i);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(list[i]);
  }

  const rank = (a, b) =>
    (b.verses.length - a.verses.length) ||
    (b.tokens.length - a.tokens.length) ||
    (a.anchorVerse - b.anchorVerse) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  for (const members of clusters.values()) {
    members.sort(rank);
    const claimed = new Set();
    for (const member of members) {
      const allowed = member.verses.filter((v) => {
        const n = verseNumber(v);
        if (claimed.has(n)) return false;
        claimed.add(n);
        return true;
      });
      out.set(member.key, allowed);
    }
  }
  return out;
}

/**
 * Collapse a verse list on the NUMERIC first verse, not on the
 * string. A folded prepared item contributes "5" while a source span for the
 * same bridge contributes "5-6"; keyed by string those survive as two entries
 * and are two rows for one verse. The bridge form wins, because it says more.
 * Returns the surviving verse strings in ascending order.
 */
function dedupeVerseList(verses) {
  const isBridge = (s) => /[-–]/.test(s);
  const byNumber = new Map();
  for (const raw of verses || []) {
    const v = String(raw == null ? '' : raw).trim();
    if (!v) continue;
    const n = verseNumber(v);
    const existing = byNumber.get(n);
    if (existing === undefined) { byNumber.set(n, v); continue; }
    if (!isBridge(existing) && isBridge(v)) byNumber.set(n, v);
  }
  return [...byNumber.keys()].sort((a, b) => a - b).map((n) => byNumber.get(n));
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

function refParts(ref) {
  const [c, v] = String(ref || '').split(':');
  return { chapter: parseInt(c, 10) || 0, verse: String(v || '').trim() };
}

function verseNumber(verse) {
  return parseInt(String(verse || '').split(/[-–]/)[0], 10) || 0;
}

function parseTnTsv(tsv) {
  const rows = [];
  const lines = String(tsv || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cols = line.split('\t');
    if (i === 0 && /^reference$/i.test((cols[0] || '').trim())) continue;
    const ref = (cols[0] || '').trim();
    if (!/^\d+:\d/.test(ref)) continue;
    rows.push({
      ref,
      id: (cols[1] || '').trim(),
      sref: (cols[3] || '').trim().replace(/^rc:\/\/[^/]+\/ta\/man\/translate\//, ''),
      quote: (cols[4] || '').trim(),
      note: (cols[6] || '').trim(),
    });
  }
  return rows;
}

/** Index range of a consecutive run of source words matching `tokens`, or null. */
function findRunIndexByTokens(words, tokens) {
  if (!tokens.length) return null;
  const wordTokens = words.map((w) => hebTokens(w.heb));
  for (let i = 0; i < words.length; i++) {
    let ti = 0;
    let j = i;
    while (j < words.length && ti < tokens.length) {
      const wt = wordTokens[j];
      if (wt.length === 0) break;
      let k = 0;
      while (k < wt.length && ti < tokens.length && wt[k] === tokens[ti]) { k++; ti++; }
      if (k !== wt.length) break;
      j++;
    }
    if (ti === tokens.length) return { start: i, end: j - 1 };
  }
  return null;
}

/** Find a consecutive run of source words in `words` matching `tokens`. */
function findRunByTokens(words, tokens) {
  const range = findRunIndexByTokens(words, tokens);
  return range ? words.slice(range.start, range.end + 1) : null;
}

/**
 * Slice `words[start..end]` back out as the source wrote it, reproducing each
 * word's own separator so a maqaf-joined pair comes back as `דְּבַר־יְהוָ֖ה`
 * rather than a space-join.
 */
function joinSourceSpan(words, start, end) {
  let out = words[start].heb;
  for (let i = start; i < end; i++) {
    out += (words[i].sepAfter || ' ') + words[i + 1].heb;
  }
  return out;
}

/** Find a consecutive run of source words whose Strong's sequence equals `strongs`. */
function findRunByStrongs(words, strongs) {
  if (!strongs.length) return null;
  for (let i = 0; i + strongs.length <= words.length; i++) {
    let ok = true;
    for (let k = 0; k < strongs.length; k++) {
      if (normalizeStrong(words[i + k].strong) !== strongs[k]) { ok = false; break; }
    }
    if (ok) return words.slice(i, i + strongs.length);
  }
  return null;
}

/**
 * Build the book-scoped recurrence index.
 *
 * Occurrences are uncapped (unlike buildAlignmentIndex's 5-ref cap) and sorted
 * ascending by chapter then verse. Note rows are restricted to chapters before
 * the current one so a chapter's own stale notes can never become a pointer
 * target; source-text spans cover chapters up to and including the current one
 * so same-chapter repeats are visible.
 *
 * @returns {{book:string, chapter:number, byKey:Object, keyById:Object, counts:Object}}
 */
function buildBookRecurrenceIndex({
  book = '',
  chapter = 0,
  ultFullUsfm = '',
  hebrewUsfm = '',
  tnBookTsv = '',
  preparedItems = [],
  alignmentData = {},
  extraTextKeys = [],
} = {}) {
  const bookUpper = String(book || '').toUpperCase();
  const curChapter = parseInt(chapter, 10) || 0;

  // 1. Source-text words per verse (aligned ULT preferred, UHB fills gaps).
  const byVerse = new Map();
  const addWords = (records) => {
    for (const rec of records) {
      if (!rec.chapter) continue;
      if (curChapter && rec.chapter > curChapter) continue;
      if (!byVerse.has(rec.ref)) byVerse.set(rec.ref, []);
      byVerse.get(rec.ref).push(rec);
    }
  };
  let alignedRecords = [];
  try { alignedRecords = parseAlignedUsfmSpans(ultFullUsfm || ''); } catch { alignedRecords = []; }
  addWords(alignedRecords);
  // The UHB is kept separately as well as used to fill gaps: it is the only
  // source that carries the literal maqaf/space separators needed to slice a
  // span back out byte-for-byte (see joinSourceSpan).
  const uhbByVerse = new Map();
  if (hebrewUsfm) {
    const existing = new Set(byVerse.keys());
    let hebRecords = [];
    try { hebRecords = parseHebrewUsfmWords(hebrewUsfm); } catch { hebRecords = []; }
    for (const rec of hebRecords) {
      if (!rec.chapter || (curChapter && rec.chapter > curChapter)) continue;
      if (!uhbByVerse.has(rec.ref)) uhbByVerse.set(rec.ref, []);
      uhbByVerse.get(rec.ref).push(rec);
      if (existing.has(rec.ref)) continue;
      if (!byVerse.has(rec.ref)) byVerse.set(rec.ref, []);
      byVerse.get(rec.ref).push(rec);
    }
  }
  let inexactSpans = 0;
  const exactSourceSpan = (ref, tokens) => {
    const words = uhbByVerse.get(ref);
    if (!words || !words.length) return '';
    const range = findRunIndexByTokens(words, tokens);
    if (!range) return '';
    return joinSourceSpan(words, range.start, range.end);
  };

  // 2. Query keys: every note row from an earlier chapter, plus this run's items.
  const byKey = {};
  const pushOcc = (keys, occ) => {
    for (const key of keys) {
      if (!key) continue;
      if (!byKey[key]) byKey[key] = [];
      byKey[key].push({ ...occ });
    }
  };

  const queryKeys = new Map(); // key -> { strongs: string[]|null, tokens: string[] }

  // A phrase is registered under both key forms. `canonical` maps either form
  // to the Strong's form when it is known, so an item that could only resolve
  // its text key still lands in the same group as one that resolved both.
  //
  // A spelling shared by two lemmas is a homograph, not an alias: קֹרֵא
  // "partridge" (H7124, JER 17:11) and קָרָא "call" (H7121) are both קרא. Such
  // a text key maps to itself, so it never pulls one lemma's note into the
  // other's group.
  const canonical = {};
  const strongsByText = new Map();
  const registerAlias = (strongKey, textKey) => {
    if (strongKey) canonical[strongKey] = strongKey;
    if (!textKey) return;
    if (!strongsByText.has(textKey)) strongsByText.set(textKey, new Set());
    const seen = strongsByText.get(textKey);
    if (strongKey) seen.add(strongKey);
    canonical[textKey] = seen.size === 1 ? [...seen][0] : textKey;
  };

  const registerQuery = (strongKey, textKey) => {
    registerAlias(strongKey, textKey);
    if (strongKey && !queryKeys.has(strongKey)) {
      queryKeys.set(strongKey, { strongs: strongKey.split('+'), tokens: null });
    }
    if (textKey && !queryKeys.has(textKey)) {
      queryKeys.set(textKey, { strongs: null, tokens: textKey.split('+') });
    }
  };

  let noteRowCount = 0;
  for (const row of parseTnTsv(tnBookTsv)) {
    const { chapter: rowCh, verse: rowVs } = refParts(row.ref);
    if (!rowCh || (curChapter && rowCh >= curChapter)) continue;
    const words = byVerse.get(`${rowCh}:${verseNumber(rowVs)}`) || [];
    const tokens = String(row.quote || '').split('&').flatMap((seg) => hebTokens(seg));
    if (!tokens.length) continue;
    const run = findRunByTokens(words, tokens);
    const strongKey = run ? keysFromWordRun(run).strongKey : '';
    const textKey = tokens.join('+');
    registerQuery(strongKey, textKey);
    noteRowCount++;
    pushOcc([strongKey, textKey].filter(Boolean), {
      ref: row.ref,
      chapter: rowCh,
      verse: rowVs,
      sref: row.sref,
      quote: row.quote,
      note: row.note,
      isPointer: /^\s*See how you translated/i.test(row.note),
      source: 'tn',
      id: row.id,
      strongKey,
    });
  }

  let preparedCount = 0;
  const keyById = {};
  for (const item of preparedItems || []) {
    const { chapter: itemCh, verse: itemVs } = refParts(item.reference);
    const alignmentEntries = (alignmentData && alignmentData[`${itemCh}:${verseNumber(itemVs)}`]) || [];
    const { strongKey, textKey } = deriveRecurrenceKeys({
      origQuote: item.orig_quote || '',
      alignmentEntries,
    });
    const key = strongKey || textKey;
    if (item.id) keyById[item.id] = strongKey || canonical[textKey] || key;
    if (!key) continue;
    registerQuery(strongKey, textKey);
    preparedCount++;
    pushOcc([strongKey, textKey].filter(Boolean), {
      ref: item.reference,
      chapter: itemCh,
      verse: itemVs,
      sref: item.sref || '',
      quote: item.orig_quote || '',
      note: '',
      isPointer: false,
      source: 'prepared',
      id: item.id || '',
      strongKey,
    });
  }

  // Phrases to locate even when no note row or item quotes them yet: the
  // per-book common-phrase list (common-phrases.js) needs the chapter's first
  // occurrence of each listed phrase.
  for (const textKey of extraTextKeys || []) {
    if (textKey) registerQuery('', String(textKey));
  }

  // 3. Corpus occurrences: scan every verse for each query key.
  let corpusCount = 0;
  // Candidate verses by first element, so a book-wide scan stays linear-ish.
  const byFirstStrong = new Map();
  const byFirstToken = new Map();
  for (const [ref, words] of byVerse.entries()) {
    for (const w of words) {
      const st = normalizeStrong(w.strong);
      if (st) {
        if (!byFirstStrong.has(st)) byFirstStrong.set(st, new Set());
        byFirstStrong.get(st).add(ref);
      }
      const toks = hebTokens(w.heb);
      if (toks.length) {
        if (!byFirstToken.has(toks[0])) byFirstToken.set(toks[0], new Set());
        byFirstToken.get(toks[0]).add(ref);
      }
    }
  }
  for (const [key, spec] of queryKeys.entries()) {
    const candidates = spec.strongs
      ? (byFirstStrong.get(spec.strongs[0]) || new Set())
      : (byFirstToken.get(spec.tokens[0]) || new Set());
    for (const ref of candidates) {
      const words = byVerse.get(ref) || [];
      const run = spec.strongs
        ? findRunByStrongs(words, spec.strongs)
        : findRunByTokens(words, spec.tokens);
      if (!run || !run.length) continue;
      const { chapter: ch, verse: vs } = refParts(ref);
      corpusCount++;
      // Prefer the literal UHB slice; a space-join is only a fallback, because
      // an injected row's Quote is later matched against the source verbatim.
      const runTokens = run.flatMap((w) => hebTokens(w.heb));
      // The matched run knows both forms, so a text-only key learns its alias.
      const runStrongKey = keysFromWordRun(run).strongKey;
      registerAlias(runStrongKey, runTokens.join('+'));
      const exact = exactSourceSpan(ref, runTokens);
      if (!exact) inexactSpans++;
      if (!byKey[key]) byKey[key] = [];
      byKey[key].push({
        ref,
        chapter: ch,
        verse: vs,
        sref: '',
        quote: exact || run.map((w) => w.heb).join(' '),
        quote_exact: !!exact,
        note: '',
        isPointer: false,
        source: 'corpus',
        id: '',
        strongKey: runStrongKey,
      });
    }
  }

  // 4. Sort ascending and drop duplicate (ref, source) pairs.
  for (const key of Object.keys(byKey)) {
    const seen = new Set();
    const list = [];
    for (const occ of byKey[key]) {
      const dedupe = `${occ.ref}|${occ.source}|${occ.id || ''}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      list.push(occ);
    }
    list.sort((a, b) => (a.chapter - b.chapter) || (verseNumber(a.verse) - verseNumber(b.verse)));
    byKey[key] = list;
  }

  if (inexactSpans > 0) {
    console.warn(
      `[recurrence-index] ${inexactSpans} source span(s) could not be located in the UHB; ` +
      'their quotes fall back to a space-join and may not match the source byte-for-byte'
    );
  }

  return {
    book: bookUpper,
    chapter: curChapter,
    byKey,
    keyById,
    canonical,
    counts: {
      keys: Object.keys(byKey).length,
      noteRows: noteRowCount,
      preparedItems: preparedCount,
      corpusSpans: corpusCount,
      inexactSpans,
      verses: byVerse.size,
    },
  };
}

// ---------------------------------------------------------------------------
// Cross-book index
// ---------------------------------------------------------------------------

/** Verse ref -> ordered source words, from one book's aligned ULT. */
function versesFromAlignedUsfm(ultUsfm) {
  const byVerse = new Map();
  let records = [];
  try { records = parseAlignedUsfmSpans(ultUsfm || ''); } catch { records = []; }
  for (const rec of records) {
    if (!rec.chapter) continue;
    if (!byVerse.has(rec.ref)) byVerse.set(rec.ref, []);
    byVerse.get(rec.ref).push(rec);
  }
  return byVerse;
}

/** First-token candidate maps for one book, so key lookup stays linear-ish. */
function candidateMapsFor(byVerse) {
  const byFirstStrong = new Map();
  const byFirstToken = new Map();
  for (const [ref, words] of byVerse.entries()) {
    for (const w of words) {
      const st = normalizeStrong(w.strong);
      if (st) {
        if (!byFirstStrong.has(st)) byFirstStrong.set(st, new Set());
        byFirstStrong.get(st).add(ref);
      }
      const toks = hebTokens(w.heb);
      if (toks.length) {
        if (!byFirstToken.has(toks[0])) byFirstToken.set(toks[0], new Set());
        byFirstToken.get(toks[0]).add(ref);
      }
    }
  }
  return { byFirstStrong, byFirstToken };
}

/**
 * Build the corpus-wide "which phrase is already explained where" index that
 * backs cross-book see-how pointers.
 *
 * Two passes, one book in memory at a time (the whole aligned OT does not fit
 * comfortably at once):
 *
 *   A. Join each book's published TN rows to its aligned ULT to learn every
 *      phrase that already carries an explanatory note, and where the FIRST
 *      such note in canonical order sits.
 *   B. Count how many books each candidate phrase's source text occurs in, so
 *      the frequency filter can drop common formulas. Short-circuits at
 *      `maxBooks + 1`, and is skipped entirely when no aligned ULT is readable.
 *
 * Entries are filed under BOTH key forms (Strong's sequence and consonantal
 * text) so a caller that could only resolve one form still finds them.
 *
 * @param {object} args
 * @param {string[]} args.bookCodes Books to scan, in canonical order.
 * @param {(book:string)=>({ultUsfm?:string,tnTsv?:string})} args.readBook Loader.
 * @param {number} [args.maxBooks] Frequency-filter threshold.
 * @returns {{byKey:Object, counts:Object}}
 */
function buildCrossBookIndex({ bookCodes = [], readBook = null, maxBooks = CROSS_BOOK_MAX_BOOKS } = {}) {
  const load = typeof readBook === 'function' ? readBook : () => ({});
  const codes = (bookCodes || []).map((b) => String(b || '').toUpperCase()).filter(Boolean);

  // --- Pass A: noted phrases and their first explanatory note ---------------
  const entries = new Map(); // key -> { first, notedBooks:Set, specStrongs, specTokens }
  let noteRows = 0;
  let anyUlt = false;

  for (const code of codes) {
    const { ultUsfm = '', tnTsv = '' } = load(code) || {};
    if (!tnTsv) continue;
    if (ultUsfm) anyUlt = true;
    const byVerse = versesFromAlignedUsfm(ultUsfm);

    for (const row of parseTnTsv(tnTsv)) {
      const { chapter, verse } = refParts(row.ref);
      if (!chapter) continue;
      const tokens = String(row.quote || '').split('&').flatMap((seg) => hebTokens(seg));
      if (!tokens.length) continue;

      const words = byVerse.get(`${chapter}:${verseNumber(verse)}`) || [];
      const run = findRunByTokens(words, tokens);
      const strongKey = run ? keysFromWordRun(run).strongKey : '';
      const textKey = tokens.join('+');
      noteRows++;

      // A row that is itself a pointer, or one whose article wants a note at
      // every occurrence, is never a pointer target — the same rule the
      // same-book detector applies in earlierNotedTarget.
      const isPointer = /^\s*See how you translated/i.test(row.note);
      const usable = !!row.note && !isPointer
        && !SEE_HOW_NEVER_FOLD_SREFS.has(String(row.sref || ''));

      for (const key of [strongKey, textKey]) {
        if (!key) continue;
        if (!entries.has(key)) {
          entries.set(key, {
            first: null,
            notedBooks: new Set(),
            specStrongs: key === strongKey ? strongKey.split('+') : null,
            specTokens: key === textKey ? textKey.split('+') : null,
          });
        }
        const entry = entries.get(key);
        entry.notedBooks.add(code);
        // Canonical order is the scan order, so the first usable row wins.
        if (usable && !entry.first) {
          entry.first = {
            book: code,
            ref: row.ref,
            chapter,
            verse,
            sref: row.sref || '',
            quote: row.quote || '',
            id: row.id || '',
            strongKey,
          };
        }
      }
    }
  }

  // Drop keys that never found an explanatory note — they can never be a target.
  for (const [key, entry] of entries) if (!entry.first) entries.delete(key);

  // --- Pass B: source-text book counts for pointer-eligible keys ------------
  const wanted = new Map();
  for (const [key, entry] of entries) {
    if (isSeeHowEligible(key, entry.first.sref)) wanted.set(key, entry);
  }
  const sourceBooks = new Map();
  for (const key of wanted.keys()) sourceBooks.set(key, new Set());

  if (anyUlt && wanted.size) {
    for (const code of codes) {
      const { ultUsfm = '' } = load(code) || {};
      if (!ultUsfm) continue;
      const byVerse = versesFromAlignedUsfm(ultUsfm);
      if (!byVerse.size) continue;
      const { byFirstStrong, byFirstToken } = candidateMapsFor(byVerse);

      for (const [key, entry] of wanted) {
        const seen = sourceBooks.get(key);
        // Already over the threshold: the exact count no longer matters.
        if (seen.size > maxBooks || seen.has(code)) continue;
        const strongs = entry.specStrongs;
        const tokens = entry.specTokens;
        const candidates = strongs
          ? (byFirstStrong.get(strongs[0]) || null)
          : (byFirstToken.get(tokens[0]) || null);
        if (!candidates) continue;
        for (const ref of candidates) {
          const words = byVerse.get(ref) || [];
          const run = strongs ? findRunByStrongs(words, strongs) : findRunByTokens(words, tokens);
          if (run && run.length) { seen.add(code); break; }
        }
      }
    }
  }

  // --- Emit ----------------------------------------------------------------
  const byKey = {};
  let eligible = 0;
  for (const [key, entry] of entries) {
    // Fall back to the noted-book count when there was no aligned ULT to scan;
    // an unfiltered index would hand out pointers on common formulas.
    const counted = sourceBooks.get(key);
    const bookCount = (counted && counted.size) ? counted.size : entry.notedBooks.size;
    if (wanted.has(key) && bookCount <= maxBooks) eligible++;
    byKey[key] = { first: entry.first, bookCount, notedBookCount: entry.notedBooks.size };
  }

  return {
    byKey,
    counts: {
      books: codes.length,
      keys: Object.keys(byKey).length,
      noteRows,
      eligibleKeys: eligible,
      maxBooks,
    },
  };
}

module.exports = {
  buildBookRecurrenceIndex,
  buildCrossBookIndex,
  parseAlignedUsfmSpans,
  parseHebrewUsfmWords,
  joinSourceSpan,
  findRunIndexByTokens,
  deriveRecurrenceKey,
  deriveRecurrenceKeys,
  formatTnLink,
  buildSeeHowSentence,
  seeHowSubject,
  bookDisplayName,
  dedupeVerseList,
  assignPointerVerses,
  isKeySubsequence,
  keyTokens,
  isSeeHowEligible,
  isContextDependentSref,
  sameSingleWordForm,
  sameFormForKey,
  keyWordCount,
  hebTokens,
  stripCant,
  normalizeStrong,
  resolveWorkspacePath,
  resolveDoor43ReposPath,
  parseTnTsv,
  verseNumber,
  CANT_RE,
  SEE_HOW_SINGLE_WORD_SREFS,
  SEE_HOW_STOPLIST,
  SEE_HOW_NEVER_FOLD_SREFS,
  SEE_HOW_NAME_SREFS,
  CROSS_BOOK_MAX_BOOKS,
  SEE_HOW_MAX_POINTERS_PER_CHAPTER,
  SEE_HOW_CONTEXT_DEPENDENT_SREFS,
  SEE_HOW_SINGLE_WORD_CONTEXT_DEPENDENT_SREFS,
};
