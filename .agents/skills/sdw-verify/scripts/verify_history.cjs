#!/usr/bin/env node
'use strict';

// Deterministic sdw-verify history persistence (spec 00471).
// One append-only .ndjson file per specification slug under verifyDir:
// each completed run appends exactly one JSON line and prior lines are
// never rewritten. Writing history is the only write sdw-verify performs;
// the inspected specification, registry, branch code, and git state are
// never touched here.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_VERIFY_DIR = '.sdw/verify';

const FINDING_DISPOSITIONS = ['still-open', 'resolved-in-pr', 'intentional-decision', 'duplicate', 'inconclusive'];
const SUPPRESSING_DISPOSITIONS = new Set(['resolved-in-pr', 'intentional-decision', 'duplicate']);

function normalizePath(p) {
  return String(p).replace(/\\/g, '/');
}

// Resolves verifyDir from a config object (or a raw string). Absent config
// resolves to the default `.sdw/verify` under the project root; a relative
// value resolves against the project root; `{projectRoot}` and
// `{skillsRoot}` tokens are substituted. Non-string or empty configured
// values throw, mirroring `sdw_config check` validation.
function resolveVerifyDir(config, projectRoot, skillsRoot) {
  const root = path.resolve(projectRoot || process.cwd());
  const raw = typeof config === 'string'
    ? config
    : (config && typeof config === 'object' ? config.verifyDir : undefined);
  if (raw === undefined || raw === null) {
    return path.join(root, DEFAULT_VERIFY_DIR);
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Property "verifyDir" must be a non-empty string.');
  }
  const skills = skillsRoot ? normalizePath(path.resolve(skillsRoot)) : path.join(normalizePath(root), 'skills');
  const expanded = raw.trim()
    .replace(/\{projectRoot\}/g, normalizePath(root))
    .replace(/\{skillsRoot\}/g, skills);
  return path.resolve(root, expanded);
}

function hashSpecContent(content) {
  return crypto.createHash('sha256').update(content == null ? '' : String(content), 'utf8').digest('hex');
}

function slugFileName(specSlug) {
  const safe = String(specSlug || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '');
  if (!safe) throw new Error('specSlug must be a non-empty string.');
  return `${safe}.ndjson`;
}

function historyFilePath(verifyDir, specSlug) {
  return path.join(verifyDir, slugFileName(specSlug));
}

function hasValue(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== undefined && value !== null && value !== false;
}

// Normalizes aliases and the explicit-none follow-up form into the stored
// entry shape. An empty followUpReferences array is the recorded explicit
// "none": no follow-up was authorized for this run.
function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const copy = { ...entry };
  if (!copy.specSlug && copy.slug) copy.specSlug = copy.slug;
  if (!copy.specContentHash && copy.specHash) copy.specContentHash = copy.specHash;
  if (copy.durationMs === undefined && copy.runDurationMs !== undefined) copy.durationMs = copy.runDurationMs;
  if (typeof copy.followUpReferences === 'string') {
    const text = copy.followUpReferences.trim();
    copy.followUpReferences = text === '' || text === 'none' ? [] : [text];
  }
  return copy;
}

function validateEntry(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return ['history entry must be an object.'];
  }
  for (const key of ['specPath', 'specSlug', 'specContentHash', 'branch', 'headSha', 'timestamp', 'harness', 'model', 'verdict', 'status', 'report']) {
    if (typeof entry[key] !== 'string' || entry[key].trim().length === 0) {
      errors.push(`history entry field "${key}" must be a non-empty string.`);
    }
  }
  if (typeof entry.durationMs !== 'number' || !Number.isFinite(entry.durationMs) || entry.durationMs < 0) {
    errors.push('history entry field "durationMs" must be a finite number >= 0.');
  }
  if (!hasValue(entry.plan)) errors.push('history entry field "plan" is required.');
  if (!hasValue(entry.probeResults)) errors.push('history entry field "probeResults" is required.');
  if (!('findings' in entry) || entry.findings === undefined || entry.findings === null) {
    errors.push('history entry field "findings" is required.');
  }
  if (!('followUpReferences' in entry) || entry.followUpReferences === undefined || entry.followUpReferences === null) {
    errors.push('history entry field "followUpReferences" is required (use [] for explicit none).');
  } else if (!Array.isArray(entry.followUpReferences)) {
    errors.push('history entry field "followUpReferences" must be an array (use [] for explicit none).');
  }
  // Optional merged-PR context (spec 00518): absent keeps legacy entries
  // valid; when present it must be a plain object.
  if (entry.prContext !== undefined
    && (!entry.prContext || typeof entry.prContext !== 'object' || Array.isArray(entry.prContext))) {
    errors.push('history entry field "prContext" must be an object when present.');
  }
  // Optional per-finding dispositions (spec 00518): absent keeps legacy
  // entries valid; suppressing dispositions must cite an evidence reference.
  if (entry.findingDispositions !== undefined) {
    if (!Array.isArray(entry.findingDispositions)) {
      errors.push('history entry field "findingDispositions" must be an array when present.');
    } else {
      entry.findingDispositions.forEach((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          errors.push(`history entry field "findingDispositions[${index}]" must be an object with a disposition.`);
          return;
        }
        if (!FINDING_DISPOSITIONS.includes(item.disposition)) {
          errors.push(`history entry field "findingDispositions[${index}].disposition" must be one of ${FINDING_DISPOSITIONS.join(', ')}.`);
          return;
        }
        if (SUPPRESSING_DISPOSITIONS.has(item.disposition)) {
          const evidence = [item.evidence, item.reference, item.evidenceReference, item.evidenceRef]
            .find((value) => typeof value === 'string' && value.trim().length > 0);
          if (!evidence) {
            errors.push(`history entry field "findingDispositions[${index}].evidence" must cite an evidence reference (thread, comment, commit, or issue URL) for disposition "${item.disposition}".`);
          }
        }
      });
    }
  }
  return errors;
}

function loadHistory(verifyDir, specSlug) {
  const filePath = historyFilePath(verifyDir, specSlug);
  if (!fs.existsSync(filePath)) return { entries: [], errors: [], filePath };
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    return { entries: [], errors: [{ filePath, message: e.message }], filePath };
  }
  const entries = [];
  const errors = [];
  raw.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    try {
      entries.push(JSON.parse(line));
    } catch (e) {
      // Malformed lines are reported and ignored as non-matching; they
      // never mark a specification verified.
      errors.push({ filePath, line: index + 1, message: e.message });
    }
  });
  return { entries, errors, filePath };
}

function isCompletedEntry(entry) {
  return Boolean(entry && typeof entry === 'object' && entry.status === 'completed');
}

// Latest completed entry matching both the specification content hash and
// the branch HEAD SHA. Any mismatch (changed spec content or HEAD) is not
// a match; `fresh: true` (explicit fresh-verification request) never matches.
function findMatchingEntry(entries, match) {
  const { specContentHash, headSha, fresh } = match || {};
  if (fresh || !specContentHash || !headSha) return null;
  let found = null;
  for (const entry of entries || []) {
    if (isCompletedEntry(entry) && entry.specContentHash === specContentHash && entry.headSha === headSha) {
      found = entry;
    }
  }
  return found;
}

function findCompleted(verifyDir, specSlug, match) {
  const { entries, errors, filePath } = loadHistory(verifyDir, specSlug);
  const entry = findMatchingEntry(entries, match);
  if (!entry) return { found: false, entry: null, reportPath: null, timestamp: null, verdict: null, errors, filePath };
  return { found: true, entry, reportPath: filePath, timestamp: entry.timestamp, verdict: entry.verdict, errors, filePath };
}

function appendEntry(verifyDir, entry) {
  const normalized = normalizeEntry(entry);
  const errors = validateEntry(normalized);
  if (errors.length > 0) {
    throw new Error(`Invalid verify history entry: ${errors.join(' ')}`);
  }
  fs.mkdirSync(verifyDir, { recursive: true });
  const filePath = historyFilePath(verifyDir, normalized.specSlug);
  fs.appendFileSync(filePath, `${JSON.stringify(normalized)}\n`, 'utf8');
  return { recorded: true, filePath, entry: normalized };
}

// Records a completed run only. A declined/unapproved plan or a run with no
// executed probes writes nothing, so it can never block a future run.
function appendCompletedEntry(verifyDir, entry, options) {
  const opts = options || {};
  const planApproved = opts.planApproved !== undefined
    ? opts.planApproved
    : (entry && typeof entry === 'object' ? entry.planApproved : undefined);
  let probesExecuted = opts.probesExecuted !== undefined
    ? opts.probesExecuted
    : (entry && typeof entry === 'object' ? entry.probesExecuted : undefined);
  if (probesExecuted === undefined && entry && typeof entry === 'object') {
    probesExecuted = entry.probeResults;
  }
  if (planApproved !== true) return { recorded: false, reason: 'plan-not-approved' };
  if (!hasValue(probesExecuted)) return { recorded: false, reason: 'no-probes-executed' };
  return appendEntry(verifyDir, entry);
}

function parseArgs(args) {
  const result = { subcommand: null, root: null, verifyDir: null, slug: null, specHash: null, headSha: null, entryFile: null, fresh: false };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root') result.root = args[++i];
    else if (arg === '--verify-dir') result.verifyDir = args[++i];
    else if (arg === '--slug') result.slug = args[++i];
    else if (arg === '--spec-hash') result.specHash = args[++i];
    else if (arg === '--head-sha') result.headSha = args[++i];
    else if (arg === '--entry-file') result.entryFile = args[++i];
    else if (arg === '--fresh') result.fresh = true;
    else if (arg.startsWith('--root=')) result.root = arg.slice(7);
    else if (arg.startsWith('--verify-dir=')) result.verifyDir = arg.slice(13);
    else if (arg.startsWith('--slug=')) result.slug = arg.slice(7);
    else if (arg.startsWith('--spec-hash=')) result.specHash = arg.slice(12);
    else if (arg.startsWith('--head-sha=')) result.headSha = arg.slice(11);
    else if (arg.startsWith('--entry-file=')) result.entryFile = arg.slice(13);
    else if (!arg.startsWith('-')) positional.push(arg);
  }
  result.subcommand = positional[0] || null;
  return result;
}

function readConfig(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, '.sdw', 'config.json'), 'utf8'));
  } catch (_) {
    return {};
  }
}

function main(argv) {
  const args = parseArgs(argv);
  const root = path.resolve(args.root || process.cwd());
  const verifyDir = args.verifyDir
    ? resolveVerifyDir(args.verifyDir, root)
    : resolveVerifyDir(readConfig(root), root);

  if (args.subcommand === 'lookup') {
    if (!args.slug) throw new Error('lookup requires --slug.');
    const result = findCompleted(verifyDir, args.slug, {
      specContentHash: args.specHash,
      headSha: args.headSha,
      fresh: args.fresh
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (args.subcommand === 'append') {
    if (!args.entryFile) throw new Error('append requires --entry-file.');
    const entry = JSON.parse(fs.readFileSync(path.resolve(root, args.entryFile), 'utf8'));
    if (!entry.timestamp) entry.timestamp = new Date().toISOString();
    const result = appendCompletedEntry(verifyDir, entry);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.recorded ? 0 : 1;
  }

  throw new Error('Usage: verify_history.cjs <lookup|append> --root <path> [--verify-dir <path>] --slug <slug> [--spec-hash <hash> --head-sha <sha>] [--fresh] [--entry-file <path>]');
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`Failed to save verification history: ${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_VERIFY_DIR,
  FINDING_DISPOSITIONS,
  resolveVerifyDir,
  hashSpecContent,
  specContentHash: hashSpecContent,
  slugFileName,
  historyFilePath,
  normalizeEntry,
  validateEntry,
  loadHistory,
  readHistory: loadHistory,
  findMatchingEntry,
  findCompleted,
  appendEntry,
  appendCompletedEntry,
  isCompletedEntry
};
