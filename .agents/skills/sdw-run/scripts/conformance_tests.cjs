'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CONFORMANCE_ROOT = 'tests/conformance';
const DEFAULT_CONFORMANCE_TEST_COMMAND = 'node --test {files}';
const DEFAULT_TEST_PATTERNS = ['tests/**', '**/*.test.*', '**/*.spec.*'];
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Spec 00434: deterministic test-corpus classification audit. Baseline and
// ceilings are the spec 00434 AC3 targets measured against the pre-00407
// corpus (206 top-level files, ~3,876 test() calls, 234212 ms ship gate).
const CLASSIFICATION_DECISIONS = ['keep', 'consolidate', 'replace-with-durable-contract-test', 'retire'];
const CORPUS_BASELINE = { files: 206, testCalls: 3876, wallMs: 234212 };
const CORPUS_CEILINGS = { files: 100, testCalls: 1938 };
const CLASSIFICATION_MANIFEST_REL = 'tests/test-corpus-classification.json';

// Pre-00407 spec-numbered fragments: disposition retire, with the durable
// area suite(s) that must hold any unique assertion before removal (AC4).
const RETIRE_GROUPS = [
  { prefix: 'sdw_00152_', equivalent: 'tests/sdw_run.test.cjs and tests/sdw_ship_pr.test.cjs' },
  { prefix: 'sdw_00153_', equivalent: 'tests/sdw_run.test.cjs and tests/sdw_ship_pr.test.cjs' },
  { prefix: 'sdw_00161_', equivalent: 'tests/sdw_dag_workflows.test.cjs, tests/sdw_run_dispatch.test.cjs, and tests/sdw_worktrees_all_modes.test.cjs' },
  { prefix: 'sdw_00162_', equivalent: 'tests/sdw_dag_workflows.test.cjs and tests/sdw_run.test.cjs' },
  { prefix: 'sdw_00166_', equivalent: 'tests/sdw_project_constitution_core.test.cjs and tests/sdw_project_constitution_workflows.test.cjs' },
  { prefix: 'sdw_00168_', equivalent: 'tests/sdw_batch.test.cjs (batch resume sections consolidated under spec 00448)' },
  { prefix: 'sdw_00169_', equivalent: 'tests/sdw_dag_workflows.test.cjs (dag target-file sections consolidated under spec 00448)' },
  { prefix: 'sdw_00177_', equivalent: 'tests/sdw_fresh_context_judge.test.cjs and tests/sdw_run_scoring.test.cjs' },
  { prefix: 'sdw_00195_', equivalent: 'tests/sdw_spec.test.cjs' },
  { prefix: 'sdw_00197_', equivalent: 'tests/sdw_ship_pr.test.cjs' },
  { prefix: 'sdw_00203_', equivalent: 'the durable area suites retained under keep decisions in this classification' },
  { prefix: 'sdw_00216_', equivalent: 'tests/sdw_run.test.cjs' },
  { prefix: 'sdw_00224_', equivalent: 'tests/sdw_packaging.test.cjs and tests/sdw_ship_pr.test.cjs' },
  { prefix: 'sdw_00377_', equivalent: 'tests/sdw_fault_injection.test.cjs (Step 4 fault-injection section consolidated under spec 00448)' },
  { prefix: 'sdw_00420_', equivalent: 'tests/sdw_run_evidence_schema.test.cjs' },
  { prefix: 'sdw_315_', equivalent: 'tests/sdw_dag_workflows.test.cjs (dag target-file sections consolidated under spec 00448)' },
];

// Explicit-spec-reference files that are per-spec fix rounds, not durable
// area suites: disposition retire (see RETIRE_GROUPS rationale shape).
const RETIRE_EXPLICIT = {
  'tests/sdw_dag_review_fix_round1.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round2.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round3.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round4.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round5.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round6.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round7.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round8.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_dag_review_fix_round9.test.cjs': 'tests/sdw_run.test.cjs',
  'tests/sdw_fix_round1_cli_wiring.test.cjs': 'tests/sdw_run_dispatch.test.cjs',
  'tests/sdw_turbo_reentry_217.test.cjs': 'tests/sdw_run_turbo.test.cjs',
};

function normalizeRel(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isValidSpecSlug(specSlug) {
  return typeof specSlug === 'string'
    && SLUG_RE.test(specSlug)
    && !specSlug.includes('..')
    && specSlug !== '.'
    && specSlug !== '..';
}

function assertValidSpecSlug(specSlug) {
  if (!isValidSpecSlug(specSlug)) {
    throw new Error(`invalid spec slug "${String(specSlug || '')}": expected a single path segment under ${CONFORMANCE_ROOT}/`);
  }
  return specSlug;
}

function conformanceDir(specSlug) {
  assertValidSpecSlug(specSlug);
  return `${CONFORMANCE_ROOT}/${specSlug}`;
}

function normalizedConformancePath(value) {
  const raw = normalizeRel(value);
  if (!raw || path.posix.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)) return null;
  const normalized = path.posix.normalize(raw);
  if (normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

function isConformancePath(rel) {
  const normalized = normalizedConformancePath(rel);
  if (!normalized) return false;
  return normalized === CONFORMANCE_ROOT || normalized.startsWith(`${CONFORMANCE_ROOT}/`);
}

function globToRegExp(glob) {
  const pattern = normalizeRel(glob);
  let source = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else if (ch === '?') {
      source += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  return new RegExp(`${source}$`);
}

function matchesTestPatterns(rel, patterns) {
  const active = Array.isArray(patterns) && patterns.length > 0 ? patterns : DEFAULT_TEST_PATTERNS;
  return active.some((pattern) => globToRegExp(pattern).test(rel));
}

function isPathInsideDir(childAbs, dirAbs) {
  const rel = path.relative(dirAbs, childAbs);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function discoverConformanceTests(root, specSlug, testPatterns) {
  assertValidSpecSlug(specSlug);
  const absRoot = path.resolve(String(root || process.cwd()));
  let rootStat;
  try {
    rootStat = fs.statSync(absRoot);
  } catch (e) {
    throw new Error(`conformance root is unreadable: ${absRoot}`);
  }
  if (!rootStat.isDirectory()) throw new Error(`conformance root is not a directory: ${absRoot}`);

  let realRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch (e) {
    throw new Error(`conformance root is unreadable: ${absRoot}`);
  }

  const absConformanceRoot = path.join(absRoot, 'tests', 'conformance');
  let conformanceStat;
  try {
    conformanceStat = fs.lstatSync(absConformanceRoot);
  } catch (e) {
    return [];
  }
  let realConformanceRoot;
  try {
    realConformanceRoot = fs.realpathSync(absConformanceRoot);
  } catch (e) {
    if (conformanceStat.isSymbolicLink()) {
      throw new Error(`broken conformance symlink: ${CONFORMANCE_ROOT}: ${e.message}`);
    }
    return [];
  }
  if (!isPathInsideDir(realConformanceRoot, realRoot)) {
    throw new Error(`conformance symlink escapes ${CONFORMANCE_ROOT}/: ${CONFORMANCE_ROOT} -> ${realConformanceRoot}`);
  }

  const relDir = conformanceDir(specSlug);
  const absDir = path.join(absRoot, 'tests', 'conformance', specSlug);
  let dirStat;
  try {
    dirStat = fs.lstatSync(absDir);
  } catch (e) {
    return [];
  }
  let realDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch (e) {
    if (dirStat.isSymbolicLink()) {
      throw new Error(`broken conformance symlink: ${relDir}: ${e.message}`);
    }
    return [];
  }
  if (!isPathInsideDir(realDir, realRoot) || !isPathInsideDir(realDir, realConformanceRoot)) {
    throw new Error(`conformance symlink escapes ${CONFORMANCE_ROOT}/: ${relDir} -> ${realDir}`);
  }
  let followedDirStat;
  try {
    followedDirStat = fs.statSync(absDir);
  } catch (e) {
    if (dirStat.isSymbolicLink()) {
      throw new Error(`broken conformance symlink: ${relDir}: ${e.message}`);
    }
    return [];
  }
  if (!followedDirStat.isDirectory()) return [];

  const out = [];
  const stack = [''];
  while (stack.length > 0) {
    const relSub = stack.pop();
    const absSub = relSub ? path.join(absDir, relSub) : absDir;
    let entries;
    try {
      entries = fs.readdirSync(absSub, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      const childRelSub = relSub ? `${relSub}/${entry.name}` : entry.name;
      const childAbs = path.join(absDir, childRelSub);
      if (entry.isDirectory()) {
        stack.push(childRelSub);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        let realChild;
        try {
          realChild = fs.realpathSync(childAbs);
        } catch (e) {
          if (entry.isSymbolicLink()) {
            throw new Error(`broken conformance symlink: ${relDir}/${childRelSub}: ${e.message}`);
          }
          continue;
        }
        if (!isPathInsideDir(realChild, realDir)) {
          if (entry.isSymbolicLink()) {
            throw new Error(`conformance symlink escapes ${relDir}/: ${relDir}/${childRelSub} -> ${realChild}`);
          }
          continue;
        }
        const rel = `${relDir}/${childRelSub}`.split(path.sep).join('/');
        if (matchesTestPatterns(rel, testPatterns)) out.push(rel);
      }
    }
  }
  return out.sort();
}

function quotePath(value) {
  const str = String(value);
  if (process.platform === 'win32') {
    if (/["\r\n]/.test(str)) throw new Error(`Unsafe path for command substitution: ${str}`);
    return `"${str}"`;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function resolveConformanceCommand(verification, files) {
  const list = Array.isArray(files) ? files : [];
  let template = null;
  if (typeof verification === 'string') {
    template = verification;
  } else if (verification && typeof verification === 'object' && 'conformanceTestCommand' in verification) {
    template = verification.conformanceTestCommand;
  }
  if (template === null || template === undefined) template = DEFAULT_CONFORMANCE_TEST_COMMAND;
  if (typeof template !== 'string') {
    throw new Error('verification.conformanceTestCommand must be a string or null.');
  }
  if (!template.trim()) template = DEFAULT_CONFORMANCE_TEST_COMMAND;
  if (!template.includes('{files}')) return template;
  const substituted = list.map((file) => quotePath(file)).join(' ');
  return template.replace(/\{files\}/g, substituted);
}

function loadConfiguredTemplate(root) {
  const configPath = path.join(root, '.sdw', 'config.json');
  if (!fs.existsSync(configPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`unreadable config: ${configPath}`);
  }
  const verification = parsed && typeof parsed === 'object' ? parsed.verification : null;
  if (!verification || typeof verification !== 'object') return {};
  if ('conformanceTestCommand' in verification
    && verification.conformanceTestCommand !== null
    && verification.conformanceTestCommand !== undefined
    && typeof verification.conformanceTestCommand !== 'string') {
    throw new Error('verification.conformanceTestCommand must be a string or null.');
  }
  return verification;
}

function inventoryConformanceCandidates(root) {
  const absRoot = path.resolve(String(root || process.cwd()));
  const testsDir = path.join(absRoot, 'tests');
  const candidates = [];
  let entries;
  try {
    entries = fs.readdirSync(testsDir, { withFileTypes: true });
  } catch (e) {
    return candidates;
  }
  entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const rel = `tests/${entry.name}`;
    if (!matchesTestPatterns(rel, DEFAULT_TEST_PATTERNS)) continue;
    let reason = null;
    if (/(^|_)(\d{3,5})(_|-|$)/.test(entry.name) || /^\d/.test(entry.name)) {
      reason = 'spec-numbered-name';
    } else {
      let content = '';
      try {
        content = fs.readFileSync(path.join(testsDir, entry.name), 'utf8').slice(0, 8192);
      } catch (e) {}
      if (/\b(?:spec|Spec|SPEC)[-_ ]?\d{3,5}\b/.test(content) || /\bsdw[-_]\d{3,5}\b/.test(content)) {
        reason = 'explicit-spec-reference';
      }
    }
    if (reason) candidates.push({ file: rel, reason });
  }
  return candidates.sort((a, b) => a.file.localeCompare(b.file));
}

function corpusArea(rel) {
  const base = String(rel || '').split('/').pop().replace(/^sdw_/, '').replace(/\.test\.cjs$/, '');
  return base.replace(/_/g, ' ').trim() || base;
}

const REGEX_AFTER_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'delete', 'void', 'in', 'instanceof',
  'new', 'throw', 'yield', 'await', 'else', 'do', 'of'
]);

// Spec 00466: a `)` closing one of these headers is followed by a statement,
// so a `/` there opens a regex literal instead of continuing as division.
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'with', 'catch']);

// Spec 00449: scan code only. String literals, template literals, and
// comments are skipped, regex literals are skipped when the previous token
// allows one, and a `test` identifier directly after `.` (a property call
// such as `/re/.test(value)`) is not a test declaration. Genuine dynamic
// names keep the `test#<index>` fallback.
function extractTestCases(content) {
  const text = String(content || '');
  const cases = [];
  let index = 0;
  let i = 0;
  const n = text.length;
  let prevChar = '';
  let prevWord = '';
  let prevValue = false;
  // Spec 00466: stack kinds let a statement-position closer (`)` of a control
  // header, `}` of a block) mark prevValue false so a following `/` opens a
  // regex literal, while a call/grouping `)` or object `}` keeps prevValue
  // true so the slash stays division. Flags survive trivia (whitespace and
  // comments) but are cleared by the next real token.
  const parenKinds = [];
  const braceKinds = [];
  let pendingControlParen = false;
  let pendingClass = false;
  let afterArrow = false;

  const isIdentStart = (ch) => ch !== undefined && /[A-Za-z_$]/.test(ch);
  const isIdentChar = (ch) => ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

  function skipQuoted(quote) {
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) { i += 1; break; }
      if (ch === '\n' && quote !== '`') break;
      i += 1;
    }
    prevChar = quote;
    prevValue = true;
    prevWord = '';
    pendingControlParen = false;
    afterArrow = false;
  }

  function skipTemplate() {
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '`') { i += 1; break; }
      if (ch === '$' && text[i + 1] === '{') {
        i += 2;
        scanCode(true);
        if (text[i] === '}') i += 1;
        continue;
      }
      i += 1;
    }
    prevChar = '`';
    prevValue = true;
    prevWord = '';
    pendingControlParen = false;
    afterArrow = false;
  }

  function trySkipRegexLiteral() {
    // prevValue encodes the closer role (spec 00466): statement-position
    // closers set it false, value closers (`]`, call/grouping `)`, object
    // `}`) keep it true, so a slash after a value stays division.
    const allowed = (REGEX_AFTER_KEYWORDS.has(prevWord)) || !prevValue;
    if (!allowed) return false;
    let j = i + 1;
    let inClass = false;
    let closed = false;
    while (j < n) {
      const ch = text[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '\n') break;
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) { closed = true; break; }
      j += 1;
    }
    if (!closed) return false;
    j += 1;
    while (j < n && isIdentChar(text[j])) j += 1;
    i = j;
    prevChar = '/';
    prevValue = true;
    prevWord = '';
    pendingControlParen = false;
    afterArrow = false;
    return true;
  }

  // Spec 00466: whitespace and comments are both trivia in JS.
  function skipTrivia(from) {
    let k = from;
    while (k < n) {
      if (/\s/.test(text[k])) { k += 1; continue; }
      if (text[k] === '/' && text[k + 1] === '/') {
        k += 2;
        while (k < n && text[k] !== '\n') k += 1;
        continue;
      }
      if (text[k] === '/' && text[k + 1] === '*') {
        const end = text.indexOf('*/', k + 2);
        if (end === -1) return n;
        k = end + 2;
        continue;
      }
      break;
    }
    return k;
  }

  function parseTestName() {
    let j = skipTrivia(i);
    const quote = text[j];
    if (quote !== "'" && quote !== '"' && quote !== '`') return null;
    let k = j + 1;
    let raw = '';
    while (k < n) {
      const ch = text[k];
      if (ch === '\\') { raw += text.slice(k, k + 2); k += 2; continue; }
      // Spec 00467: unescaped `${` in a template literal is runtime
      // interpolation, so the name is dynamic and falls back to test#<index>.
      if (quote === '`' && ch === '$' && text[k + 1] === '{') return null;
      if (ch === quote) break;
      if (ch === '\n' && quote !== '`') return null;
      raw += ch;
      k += 1;
    }
    if (k >= n || text[k] !== quote) return null;
    return raw.replace(/\\(.)/g, '$1');
  }

  function scanCode(inExpression) {
    let depth = 0;
    while (i < n) {
      const ch = text[i];
      if (inExpression && ch === '{') {
        depth += 1;
        i += 1;
        prevChar = '{';
        prevValue = false;
        prevWord = '';
        continue;
      }
      if (inExpression && ch === '}') {
        if (depth === 0) return;
        depth -= 1;
        i += 1;
        prevChar = '}';
        prevValue = true;
        prevWord = '';
        continue;
      }
      if (ch === '/' && text[i + 1] === '/') {
        while (i < n && text[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && text[i + 1] === '*') {
        i += 2;
        while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') { skipQuoted(ch); continue; }
      if (ch === '`') { skipTemplate(); continue; }
      if (ch === '/' && trySkipRegexLiteral()) continue;
      if (isIdentStart(ch)) {
        const beforeWordChar = prevChar;
        let j = i + 1;
        while (j < n && isIdentChar(text[j])) j += 1;
        const word = text.slice(i, j);
        // Compound headers: `for await (...)` keeps the control-paren flag
        // across `await` (including whitespace/comment trivia after `for`).
        if (!(word === 'await' && prevWord === 'for' && pendingControlParen && beforeWordChar !== '.')) {
          pendingControlParen = CONTROL_PAREN_KEYWORDS.has(word) && beforeWordChar !== '.';
        }
        if (word === 'class' && beforeWordChar !== '.'
          && (beforeWordChar === '' || beforeWordChar === ';' || beforeWordChar === '{' || beforeWordChar === '}'
            || prevWord === 'export' || prevWord === 'default')) {
          pendingClass = true;
        }
        afterArrow = false;
        if (word === 'test' && prevChar !== '.') {
          const k = skipTrivia(j);
          if (text[k] === '(') {
            if (!inExpression) parenKinds.push('other');
            pendingControlParen = false;
            afterArrow = false;
            index += 1;
            i = k + 1;
            const name = parseTestName();
            cases.push({ name: name === null ? `test#${index}` : name, index });
            prevChar = '(';
            prevValue = false;
            prevWord = '';
            continue;
          }
        }
        i = j;
        prevChar = word[word.length - 1];
        prevValue = true;
        prevWord = word;
        continue;
      }
      if (!/\s/.test(ch)) {
        if (!inExpression && ch === '(') {
          parenKinds.push(pendingControlParen ? 'control' : 'other');
          pendingControlParen = false;
          afterArrow = false;
          prevChar = '(';
          prevWord = '';
          prevValue = false;
          i += 1;
          continue;
        }
        if (!inExpression && ch === ')') {
          const kind = parenKinds.pop();
          pendingControlParen = false;
          afterArrow = false;
          prevChar = ')';
          prevWord = '';
          prevValue = kind !== 'control';
          i += 1;
          continue;
        }
        if (!inExpression && ch === '{') {
          const inObject = braceKinds.length > 0 && braceKinds[braceKinds.length - 1] === 'object';
          const kind = (afterArrow
            || pendingClass
            || prevWord === 'static'
            || prevWord === 'else' || prevWord === 'do' || prevWord === 'try' || prevWord === 'finally' || prevWord === 'catch'
            || (prevChar === ':' && parenKinds.length === 0 && !inObject)
            || prevChar === '' || prevChar === ';' || prevChar === '{' || prevChar === '}' || prevChar === ')')
            ? 'block' : 'object';
          braceKinds.push(kind);
          pendingControlParen = false;
          pendingClass = false;
          afterArrow = false;
          prevChar = '{';
          prevWord = '';
          prevValue = false;
          i += 1;
          continue;
        }
        if (!inExpression && ch === '}') {
          const kind = braceKinds.pop();
          pendingControlParen = false;
          pendingClass = false;
          afterArrow = false;
          prevChar = '}';
          prevWord = '';
          prevValue = kind !== 'block';
          i += 1;
          continue;
        }
        afterArrow = ch === '>' && i > 0 && text[i - 1] === '=';
        pendingControlParen = false;
        if (ch === ';' || ch === '(' || ch === ')' || ch === '=') pendingClass = false;
        prevChar = ch;
        prevWord = '';
        prevValue = /[0-9)\]}'"`]/.test(ch);
      }
      i += 1;
    }
  }

  scanCode(false);
  return cases;
}

function loadClassificationManifest(root) {
  const absRoot = path.resolve(String(root || process.cwd()));
  const manifestPath = path.join(absRoot, ...CLASSIFICATION_MANIFEST_REL.split('/'));
  if (!fs.existsSync(manifestPath)) return { files: {}, ceilings: null };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    throw new Error(`unreadable classification manifest: ${CLASSIFICATION_MANIFEST_REL}: ${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid classification manifest: ${CLASSIFICATION_MANIFEST_REL}: expected a JSON object`);
  }
  const { files, ceilings } = parsed;
  if (files !== undefined && (files === null || typeof files !== 'object' || Array.isArray(files))) {
    throw new Error(`invalid classification manifest: ${CLASSIFICATION_MANIFEST_REL}: "files" must be an object`);
  }
  if (ceilings !== undefined && ceilings !== null) {
    if (typeof ceilings !== 'object' || Array.isArray(ceilings)
      || !Number.isFinite(ceilings.files) || !Number.isFinite(ceilings.testCalls)) {
      throw new Error(`invalid classification manifest: ${CLASSIFICATION_MANIFEST_REL}: "ceilings" must carry numeric files and testCalls`);
    }
  }
  return { files: files || {}, ceilings: ceilings || null };
}

function classificationUnexplained(entry) {
  return !(entry
    && CLASSIFICATION_DECISIONS.includes(entry.decision)
    && typeof entry.rationale === 'string' && entry.rationale.trim()
    && typeof entry.owner === 'string' && entry.owner.trim());
}

function defaultFileClassification(rel, candidateReason) {
  const area = corpusArea(rel);
  if (candidateReason === 'spec-numbered-name') {
    const base = rel.split('/').pop();
    const group = RETIRE_GROUPS.find((g) => base.startsWith(g.prefix));
    const specNumber = group ? group.prefix.replace(/^sdw_/, '').replace(/_$/, '') : 'unknown';
    const equivalent = group ? group.equivalent : 'the durable area suites retained under keep decisions in this classification';
    return {
      decision: 'retire',
      owner: `spec ${specNumber} (pre-00407 legacy)`,
      rationale: `Pre-00407 spec-scoped fragment; disposition retire: re-home any unique assertion into ${equivalent} before removal and never delete blindly (spec 00434 AC2/AC4).`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(RETIRE_EXPLICIT, rel)) {
    return {
      decision: 'retire',
      owner: `${area} fix round (pre-00407 legacy)`,
      rationale: `Pre-00407 per-spec fix-round fragment; disposition retire: re-home any unique assertion into ${RETIRE_EXPLICIT[rel]} before removal and never delete blindly (spec 00434 AC2/AC4).`,
    };
  }
  if (candidateReason === 'explicit-spec-reference') {
    return {
      decision: 'keep',
      owner: `${area} product contract`,
      rationale: `Durable product contract for ${area}; the explicit spec reference is provenance only and this suite would still be valid after rewriting the implementation without changing the external contract, so it stays in top-level tests/ with this explicit keep rationale (spec 00434 AC2).`,
    };
  }
  return {
    decision: 'keep',
    owner: `${area} product contract`,
    rationale: `Durable product contract for ${area}; no legacy candidate marker (spec 00434 AC1).`,
  };
}

function buildTestCorpusAudit(root, manifest) {
  const absRoot = path.resolve(String(root || process.cwd()));
  const resolvedManifest = manifest === undefined ? loadClassificationManifest(absRoot) : manifest;
  const manifestFiles = (resolvedManifest && resolvedManifest.files) || {};
  const ceilings = (resolvedManifest && resolvedManifest.ceilings) || CORPUS_CEILINGS;
  const testsDir = path.join(absRoot, 'tests');
  let entries;
  try {
    entries = fs.readdirSync(testsDir, { withFileTypes: true });
  } catch (e) {
    throw new Error(`test corpus directory is unreadable: tests`);
  }
  const candidateReasons = new Map(
    inventoryConformanceCandidates(absRoot).map((c) => [c.file, c.reason])
  );
  const fileNames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.cjs'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const files = fileNames.map((name) => {
    const rel = `tests/${name}`;
    const candidateReason = candidateReasons.get(rel) || null;
    const override = manifestFiles[rel] && typeof manifestFiles[rel] === 'object' ? manifestFiles[rel] : null;
    const fileClass = override
      ? {
          decision: CLASSIFICATION_DECISIONS.includes(override.decision) ? override.decision : null,
          rationale: typeof override.rationale === 'string' ? override.rationale : '',
          owner: typeof override.owner === 'string' ? override.owner : '',
        }
      : defaultFileClassification(rel, candidateReason);
    let content;
    try {
      content = fs.readFileSync(path.join(testsDir, name), 'utf8');
    } catch (e) {
      throw new Error(`test corpus file is unreadable: ${rel}: ${e.message}`);
    }
    const testOverrides = (override && override.testOverrides && typeof override.testOverrides === 'object')
      ? override.testOverrides
      : {};
    const tests = extractTestCases(content).map((testCase) => {
      const testOverride = testOverrides[testCase.name] && typeof testOverrides[testCase.name] === 'object'
        ? testOverrides[testCase.name]
        : null;
      const entry = testOverride
        ? {
            decision: CLASSIFICATION_DECISIONS.includes(testOverride.decision) ? testOverride.decision : null,
            rationale: typeof testOverride.rationale === 'string' ? testOverride.rationale : '',
            owner: typeof testOverride.owner === 'string' ? testOverride.owner : '',
          }
        : fileClass;
      return {
        name: testCase.name,
        index: testCase.index,
        decision: entry.decision,
        rationale: entry.rationale,
        owner: entry.owner,
        unexplained: classificationUnexplained(entry),
      };
    });
    tests.sort((a, b) => a.name.localeCompare(b.name) || a.index - b.index);
    return {
      file: rel,
      candidateReason,
      decision: fileClass.decision,
      rationale: fileClass.rationale,
      owner: fileClass.owner,
      unexplained: classificationUnexplained(fileClass) || tests.some((t) => t.unexplained),
      testCount: tests.length,
      tests,
    };
  });

  const decisionCounts = Object.fromEntries(CLASSIFICATION_DECISIONS.map((d) => [d, 0]));
  const testDecisionCounts = Object.fromEntries(CLASSIFICATION_DECISIONS.map((d) => [d, 0]));
  let testCallCount = 0;
  for (const file of files) {
    if (Object.prototype.hasOwnProperty.call(decisionCounts, file.decision)) decisionCounts[file.decision] += 1;
    for (const t of file.tests) {
      if (Object.prototype.hasOwnProperty.call(testDecisionCounts, t.decision)) testDecisionCounts[t.decision] += 1;
    }
    testCallCount += file.testCount;
  }
  return {
    baseline: { ...CORPUS_BASELINE },
    ceilings: { files: ceilings.files, testCalls: ceilings.testCalls },
    files,
    summary: {
      fileCount: files.length,
      testCallCount,
      candidateCount: files.filter((f) => f.candidateReason).length,
      unexplainedCandidates: files.filter((f) => f.unexplained).map((f) => f.file),
      decisionCounts,
      testDecisionCounts,
      exceedsCeiling: {
        files: files.length > ceilings.files,
        testCalls: testCallCount > ceilings.testCalls,
      },
    },
  };
}

function cleanEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function parseArgs(argv) {
  const parsed = { command: argv[0] || null, spec: null, root: null, check: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      parsed.check = true;
    } else if (arg === '--spec') {
      parsed.spec = argv[i + 1] || null;
      i += 1;
    } else if (arg.startsWith('--spec=')) {
      parsed.spec = arg.slice('--spec='.length) || null;
    } else if (arg === '--root') {
      parsed.root = argv[i + 1] || null;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      parsed.root = arg.slice('--root='.length) || null;
    } else if (arg === '--cwd') {
      parsed.root = argv[i + 1] || null;
      i += 1;
    }
  }
  return parsed;
}

function runCli(argv) {
  const { command, spec, root: rootArg, check } = parseArgs(Array.isArray(argv) ? argv : []);
  const root = path.resolve(String(rootArg || process.cwd()));

  if (command === 'audit') {
    try {
      const report = buildTestCorpusAudit(root);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (check && (report.summary.unexplainedCandidates.length > 0
        || report.summary.exceedsCeiling.files
        || report.summary.exceedsCeiling.testCalls)) {
        return 1;
      }
      return 0;
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
  }

  if (command === 'inventory') {
    try {
      const candidates = inventoryConformanceCandidates(root);
      process.stdout.write(`${JSON.stringify({ candidates }, null, 2)}\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
  }

  if (command !== 'run' && command !== 'check') {
    process.stderr.write('usage: conformance_tests.cjs <run|check|inventory|audit> [--spec <slug>] [--root <dir>] [--check]\n');
    return 2;
  }

  if (!isValidSpecSlug(spec)) {
    process.stderr.write(`invalid or missing --spec slug: ${String(spec || '')}\n`);
    return 2;
  }

  let files;
  try {
    files = discoverConformanceTests(root, spec);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }

  if (command === 'check') {
    process.stdout.write(`${JSON.stringify({ spec, files, undisposed: files.length }, null, 2)}\n`);
    return files.length > 0 ? 1 : 0;
  }

  if (files.length === 0) {
    process.stdout.write(`${JSON.stringify({ spec, files, status: 'skipped', reason: 'no-conformance-tests' }, null, 2)}\n`);
    return 0;
  }

  let resolvedCommand;
  try {
    const verification = loadConfiguredTemplate(root);
    resolvedCommand = resolveConformanceCommand(verification, files);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }

  const proc = spawnSync(resolvedCommand, {
    cwd: root,
    env: cleanEnv(),
    shell: true,
    stdio: 'inherit'
  });
  if (proc.error) {
    process.stderr.write(`${proc.error.message}\n`);
    return 2;
  }
  if (typeof proc.status !== 'number') return 2;
  return proc.status === 0 ? 0 : 1;
}

if (require.main === module) {
  // exitCode (not process.exit) so large audit reports flush fully to pipes;
  // process.exit truncates async pipe writes.
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
  CONFORMANCE_ROOT,
  DEFAULT_CONFORMANCE_TEST_COMMAND,
  DEFAULT_TEST_PATTERNS,
  CLASSIFICATION_DECISIONS,
  CORPUS_BASELINE,
  CORPUS_CEILINGS,
  CLASSIFICATION_MANIFEST_REL,
  conformanceDir,
  isConformancePath,
  isValidSpecSlug,
  discoverConformanceTests,
  resolveConformanceCommand,
  inventoryConformanceCandidates,
  extractTestCases,
  loadClassificationManifest,
  buildTestCorpusAudit,
  runCli
};
