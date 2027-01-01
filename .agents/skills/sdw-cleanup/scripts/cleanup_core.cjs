'use strict';

// Shared cleanup core (00531: AC1-AC8).
// Classification evidence producers are only: git status porcelain,
// git worktree list porcelain, the specification registry
// (index.specs.md), run state files (*.state.json) and batch manifests
// under the resolved stateDir, and sandbox subtree inventory.
// Filesystem timestamps are never consulted. Scan and bare clean write
// nothing; the only scan-adjacent write is the plan artifact written by
// writePlan under stateDir/cleanup-plans/, and the only removal site is
// applyPlan below.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CATEGORIES = new Set(['needs-commit', 'disposable', 'keep', 'warn']);
const CLEAR_RUN_STATUSES = new Set([
  'completed', 'completed_with_errors', 'failed', 'succeeded', 'success', 'done', 'skipped'
]);
// Top-level state artifact suffixes (after "<slug>.") that match a known
// disposable pattern. Anything else falls back to keep/warn.
const KNOWN_STATE_SUFFIX = /^(?:(?:gate-record|evidence|state|summary)(?:-[A-Za-z0-9_-]+)?\.json|prompt(?:-[A-Za-z0-9_-]+)?\.md)$/;

function toPosix(value) {
  return String(value || '').replace(/\\/g, '/');
}

function normalizeRel(value) {
  return toPosix(value || '').replace(/^\.\//, '');
}

function gitEnv() {
  const env = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
    delete env[key];
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function runGit(root, args) {
  const res = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: gitEnv(),
    maxBuffer: 10 * 1024 * 1024
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || ''
  };
}

function isInside(parentAbs, candidateAbs) {
  const rel = path.relative(parentAbs, candidateAbs);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function relPosix(rootAbs, absPath) {
  return normalizeRel(path.relative(rootAbs, absPath));
}

// Resolve {projectRoot}/{specsDir}/{stateDir}/{sandboxDir} tokens through
// the existing config rules, defaulting to the .sdw template layout.
function resolveProjectDirs(rootAbs) {
  const configFile = path.join(rootAbs, '.sdw', 'config.json');
  let raw = {};
  if (fs.existsSync(configFile)) {
    try {
      raw = JSON.parse(fs.readFileSync(configFile, 'utf8')) || {};
    } catch (err) {
      throw new Error(`invalid .sdw/config.json: ${err.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('invalid .sdw/config.json: expected a JSON object');
    }
  }
  const known = { projectRoot: toPosix(rootAbs) };
  const resolveOne = (key, fallback) => {
    let expanded = typeof raw[key] === 'string' && raw[key].trim() ? raw[key].trim() : fallback;
    for (let i = 0; i < 5; i += 1) {
      const next = expanded.replace(/\{(projectRoot|specsDir|stateDir|sandboxDir)\}/g,
        (match, token) => (known[token] ? known[token] : match));
      if (next === expanded) break;
      expanded = next;
    }
    const abs = path.resolve(expanded);
    known[key] = toPosix(abs);
    return abs;
  };
  const specsDir = resolveOne('specsDir', '{projectRoot}/.sdw/specs');
  const stateDir = resolveOne('stateDir', '{projectRoot}/.sdw/state');
  const sandboxDir = resolveOne('sandboxDir', '{projectRoot}/.sdw/sandbox');
  for (const [key, abs] of [['specsDir', specsDir], ['stateDir', stateDir]]) {
    if (!isInside(rootAbs, abs)) {
      throw new Error(`${key} resolves outside the project root (confinement): ${toPosix(abs)} is outside ${toPosix(rootAbs)}`);
    }
  }
  const worktreesRoot = path.join(path.dirname(stateDir), 'worktrees');
  // Branch lanes resolve through the existing branching config: the nested
  // `branching` object is canonical, flat top-level keys are accepted too.
  const branching = raw.branching && typeof raw.branching === 'object' && !Array.isArray(raw.branching)
    ? raw.branching : {};
  const lane = (key) => {
    const value = typeof branching[key] === 'string' && branching[key].trim()
      ? branching[key].trim()
      : (typeof raw[key] === 'string' && raw[key].trim() ? raw[key].trim() : null);
    return value;
  };
  return {
    root: rootAbs,
    specsDir,
    stateDir,
    sandboxDir,
    worktreesRoot,
    workBranch: lane('workBranch'),
    integrationBranch: lane('integrationBranch')
  };
}

// Parse the specification registry by header name, mirroring
// spec_index.readIndex (escaped pipes inside cells are honored).
function parseRegistryMeta(specsDir) {
  const statuses = new Map();
  const rows = [];
  const indexFile = path.join(specsDir, 'index.specs.md');
  if (!fs.existsSync(indexFile)) return { statuses, rows };
  const lines = fs.readFileSync(indexFile, 'utf8').split(/\r?\n/);
  let columns = null;
  let inTable = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inTable) {
      if (trimmed.startsWith('|') && /prefix/i.test(trimmed) && /slug/i.test(trimmed)) {
        columns = trimmed.split('|').slice(1, -1).map((c) => c.trim().toLowerCase());
        inTable = true;
      }
      continue;
    }
    if (!trimmed.startsWith('|')) {
      if (trimmed) inTable = false;
      continue;
    }
    if (/^\|[\s:-]+\|$/.test(trimmed) || trimmed.includes('---')) continue;
    const cells = [];
    let current = '';
    for (let i = 1; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '\\' && line[i + 1] === '|') { current += '|'; i += 1; continue; }
      if (ch === '|') { cells.push(current.trim()); current = ''; continue; }
      current += ch;
    }
    const pick = (name) => {
      const at = columns ? columns.indexOf(name) : -1;
      return at >= 0 ? (cells[at] || '') : '';
    };
    const slug = pick('slug');
    if (slug) {
      const status = (pick('status') || 'pending').toLowerCase();
      statuses.set(slug, status);
      rows.push({
        slug,
        prefix: pick('prefix'),
        source: pick('source').toLowerCase(),
        title: pick('title'),
        status
      });
    }
  }
  return { statuses, rows };
}

function parseRegistry(specsDir) {
  return parseRegistryMeta(specsDir).statuses;
}

function walkJsonFiles(dirAbs, skipDirNames) {
  const out = [];
  if (!dirAbs || !fs.existsSync(dirAbs)) return out;
  const stack = [dirAbs];
  while (stack.length > 0) {
    const dir = stack.pop();
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      const abs = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(abs); } catch (_) { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!skipDirNames.has(name)) stack.push(abs);
      } else if (st.isFile()) {
        out.push(abs);
      }
    }
  }
  return out;
}

// Collect non-terminal run references from *.state.json run files and
// top-level batch-*.json manifests under stateDir. Only canonical run
// state files block; gate records and evidence JSON never do.
const TERMINAL_LEASE_STATUSES = new Set([
  'integrated', 'cleaned', 'removed', 'completed', 'closed', 'done', 'skipped'
]);
const TERMINAL_BATCH_ITEM_STATUSES = new Set([
  ...CLEAR_RUN_STATUSES, 'already_implemented'
]);
const TERMINAL_RUNNER_STATUSES = new Set([
  ...CLEAR_RUN_STATUSES, 'completed_recovered', 'reconciled_orphan', 'timed_out', 'abandoned'
]);

function collectRunEvidence(dirs) {
  const blockingSlugs = new Set();
  const blockingRunIds = new Set();
  const leasedWorktrees = new Set();
  const runStateByRel = new Map();
  const runStateById = new Map();
  const runStateByDir = new Map();
  const batchByRel = new Map();
  const files = walkJsonFiles(dirs.stateDir, new Set(['cleanup-plans']));
  for (const abs of files) {
    const relState = relPosix(dirs.stateDir, abs);
    const base = path.basename(abs);
    const isRunState = base.endsWith('.state.json');
    const isBatchManifest = !relState.includes('/') && /^batch-.*\.json$/i.test(base);
    if (!isRunState && !isBatchManifest) continue;
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (_) { parsed = null; }
    if (isRunState) {
      runStateByRel.set(relState, parsed);
      const status = parsed && typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
      const runId = parsed && parsed.runId ? String(parsed.runId) : base.slice(0, -'.state.json'.length);
      const slug = parsed && (parsed.specSlug || parsed.slug)
        ? String(parsed.specSlug || parsed.slug)
        : (relState.includes('/') ? relState.split('/')[0] : null);
      const info = { relState, runId, slug, status, parsed };
      const existing = runStateById.get(runId);
      if (!existing || (!existing.relState.includes('/') && relState.includes('/'))) {
        runStateById.set(runId, info);
      }
      if (relState.includes('/')) {
        runStateByDir.set(path.posix.dirname(relState), info);
      }
      if (slug && runId) {
        const derivedDir = `${slug}/${runId}`;
        if (!runStateByDir.has(derivedDir)) runStateByDir.set(derivedDir, info);
      }
      if (parsed && typeof parsed.artifactsDir === 'string' && parsed.artifactsDir.trim()) {
        const artAbs = path.resolve(dirs.root, parsed.artifactsDir);
        if (isInside(dirs.stateDir, artAbs)) {
          const artRel = relPosix(dirs.stateDir, artAbs).replace(/\/+$/, '');
          if (artRel && !runStateByDir.has(artRel)) runStateByDir.set(artRel, info);
        }
      }
    }
    if (isBatchManifest) {
      batchByRel.set(relState, parsed);
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const status = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
    if (!status || CLEAR_RUN_STATUSES.has(status)) continue;
    if (isRunState) {
      if (parsed.specSlug) blockingSlugs.add(String(parsed.specSlug));
      if (parsed.slug) blockingSlugs.add(String(parsed.slug));
      if (!parsed.specSlug && !parsed.slug && relState.includes('/')) {
        blockingSlugs.add(relState.split('/')[0]);
      }
      const blockingRunId = parsed.runId || base.slice(0, -'.state.json'.length);
      if (blockingRunId) blockingRunIds.add(String(blockingRunId));
      // Active worktree leases (recordWorktreeLease shape in sdw-run):
      // entries under `worktrees` with path/worktreeRel still leased while
      // this run state is non-terminal.
      if (Array.isArray(parsed.worktrees)) {
        for (const lease of parsed.worktrees) {
          if (!lease || typeof lease !== 'object') continue;
          const leaseStatus = typeof lease.status === 'string' ? lease.status.toLowerCase() : '';
          if (TERMINAL_LEASE_STATUSES.has(leaseStatus)) continue;
          const leasePath = lease.worktreeRel || lease.path || null;
          if (leasePath) leasedWorktrees.add(normalizeRel(String(leasePath).replace(/\/$/, '')));
        }
      }
    } else {
      const batchItems = Array.isArray(parsed.queue) ? parsed.queue : (Array.isArray(parsed.items) ? parsed.items : []);
      for (const item of batchItems) {
        if (!item || typeof item !== 'object') continue;
        const slug = item.slug || item.specSlug || null;
        if (slug) blockingSlugs.add(String(slug));
        if (item.runId) blockingRunIds.add(String(item.runId));
      }
      if (parsed.batchId) blockingRunIds.add(String(parsed.batchId));
    }
  }
  return { blockingSlugs, blockingRunIds, leasedWorktrees, runStateByRel, runStateById, runStateByDir, batchByRel };
}

function parseGitStatus(rootAbs) {
  const res = runGit(rootAbs, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!res.ok) throw new Error(`git status failed for ${rootAbs}: ${res.stderr.trim()}`);
  const tokens = res.stdout.split('\0').filter((t) => t.length > 0);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length < 3) continue;
    const code = token.slice(0, 2);
    let origPath = null;
    if (code[0] === 'R' || code[0] === 'C') {
      origPath = tokens[i + 1] ? normalizeRel(tokens[i + 1]) : null;
      i += 1;
    }
    entries.push({ code, path: normalizeRel(token.slice(3)), origPath });
  }
  return entries;
}

function parseWorktreeList(rootAbs) {
  const res = runGit(rootAbs, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return [];
  const worktrees = [];
  let current = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), prunable: false, bare: false, locked: false, branch: null, head: null };
      worktrees.push(current);
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (current && line.startsWith('prunable ')) {
      current.prunable = true;
    } else if (current && line === 'bare') {
      current.bare = true;
    } else if (current && line.startsWith('locked')) {
      current.locked = true;
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
    }
  }
  return worktrees;
}

function currentBranch(rootAbs) {
  const res = runGit(rootAbs, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const name = res.stdout.trim();
  return res.ok && name ? name : null;
}

function localBranchExists(rootAbs, name) {
  if (!name) return false;
  const res = runGit(rootAbs, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
  return res.ok;
}

// Resolve the branch local cleanup compares against: the configured work
// branch when it exists locally, else the configured integration branch,
// else the checked-out branch.
function resolveBranchTarget(rootAbs, dirs) {
  const resolved = dirs || resolveProjectDirs(rootAbs);
  const candidates = [resolved.workBranch, resolved.integrationBranch];
  for (const name of candidates) {
    if (name && localBranchExists(rootAbs, name)) return name;
  }
  return currentBranch(rootAbs);
}

// Protected branches are never deletion candidates: the current branch,
// the resolved work and integration lanes, the conventional lane names,
// and release/* or hotfix/* prefixed branches.
function isProtectedBranch(name, refs) {
  if (!name || typeof name !== 'string') return true;
  const protectedNames = new Set(['develop', 'main', 'master']);
  const given = refs || {};
  for (const key of ['currentBranch', 'current', 'workBranch', 'integrationBranch', 'targetBranch', 'target']) {
    if (given[key]) protectedNames.add(String(given[key]));
  }
  if (protectedNames.has(name)) return true;
  return name.startsWith('release/') || name.startsWith('hotfix/');
}

function listMergedBranches(rootAbs, dirs) {
  const resolved = dirs || resolveProjectDirs(rootAbs);
  const current = currentBranch(rootAbs);
  const target = resolveBranchTarget(rootAbs, resolved);
  const refs = {
    currentBranch: current,
    workBranch: resolved.workBranch,
    integrationBranch: resolved.integrationBranch,
    targetBranch: target
  };
  if (!target) {
    return { targetBranch: null, currentBranch: current, branches: [], mergedNames: [] };
  }
  const res = runGit(rootAbs, ['branch', '--format=%(refname:short)', '--merged', target]);
  const mergedNames = res.ok
    ? res.stdout.split(/\r?\n/).map((line) => line.trim().replace(/^[*+]\s*/, '')).filter(Boolean)
    : [];
  const rows = mergedNames
    .filter((name) => !isProtectedBranch(name, refs))
    .map((name) => makeEntry(name, 'disposable',
      `local branch is fully merged into ${target}`,
      `git branch --merged ${target} lists ${name}; local branch merge state`,
      'delete after confirmed branches --apply'));
  // makeEntry shapes path-first rows; branch consumers key on name/branch.
  for (const row of rows) { row.name = row.path; row.branch = row.path; }
  return { targetBranch: target, currentBranch: current, branches: rows, mergedNames };
}

function resolvePathThroughSymlinks(absPath) {
  try {
    return fs.realpathSync(absPath);
  } catch (_) {}
  let current = path.resolve(absPath);
  for (let hop = 0; hop < 16; hop += 1) {
    try {
      return fs.realpathSync(current);
    } catch (_) {}
    const suffix = [];
    let probe = current;
    let followed = false;
    while (true) {
      let st = null;
      try { st = fs.lstatSync(probe); } catch (_) { st = null; }
      if (st) {
        if (st.isSymbolicLink()) {
          let target;
          try { target = fs.readlinkSync(probe); } catch (_) { return current; }
          const nextBase = path.resolve(path.dirname(probe), target);
          current = suffix.length > 0 ? path.join(nextBase, ...suffix.reverse()) : nextBase;
          followed = true;
          break;
        }
        try {
          const realBase = fs.realpathSync(probe);
          return suffix.length > 0 ? path.join(realBase, ...suffix.reverse()) : realBase;
        } catch (_) {
          return current;
        }
      }
      const parent = path.dirname(probe);
      if (parent === probe) return current;
      suffix.push(path.basename(probe));
      probe = parent;
    }
    if (!followed) break;
  }
  return current;
}

function escapesRoot(rootAbs, rootReal, absPath) {
  try {
    fs.lstatSync(absPath);
  } catch (_) {
    return false;
  }
  const rp = resolvePathThroughSymlinks(absPath);
  return !isInside(rootReal, rp);
}

// Stable per-category risk (AC9): deterministic across runs and distinct
// between disposable evidence and uncommitted tracked work.
const RISK_BY_CATEGORY = {
  'needs-commit': 'high: uncommitted tracked work',
  disposable: 'low: disposable with positive evidence',
  keep: 'none: protected by active or pending evidence',
  warn: 'medium: unknown shape, manual review required'
};

function riskForCategory(category) {
  return RISK_BY_CATEGORY[category] || RISK_BY_CATEGORY.warn;
}

function makeEntry(p, category, reason, evidence, action) {
  return { path: p, category, reason, evidence, action, proposedAction: action, risk: riskForCategory(category) };
}

function slugFromSandboxSegment(segment, registry) {
  const slugs = [...registry.keys()].sort((a, b) => b.length - a.length);
  for (const slug of slugs) {
    if (segment === slug || segment.endsWith(`-${slug}`)) return slug;
  }
  return null;
}

function classifyBatchManifest(relState, relPath, ctx) {
  const parsed = ctx.batchByRel && ctx.batchByRel.get(relState);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return makeEntry(relPath, 'keep',
      'batch manifest is unreadable or invalid JSON',
      `git status porcelain untracked entry; batch manifest ${relPath} could not be parsed`,
      'keep in place; no action proposed');
  }
  const batchStatus = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
  const listKey = Array.isArray(parsed.queue) ? 'queue' : (Array.isArray(parsed.items) ? 'items' : null);
  if (!listKey) {
    return makeEntry(relPath, 'keep',
      'batch manifest has no queue or items array',
      `git status porcelain untracked entry; batch manifest ${relPath} status=${batchStatus || 'missing'} lacks queue/items`,
      'keep in place; no action proposed');
  }
  const items = parsed[listKey];
  if (!batchStatus || !CLEAR_RUN_STATUSES.has(batchStatus)) {
    return makeEntry(relPath, 'keep',
      `batch manifest status ${batchStatus || 'missing'} is non-terminal`,
      `git status porcelain untracked entry; batch manifest ${relPath} status=${batchStatus || 'missing'}`,
      'keep in place; no action proposed');
  }
  const nonTerminal = items.find((item) => {
    if (!item || typeof item !== 'object') return true;
    const itemStatus = typeof item.status === 'string' ? item.status.toLowerCase() : '';
    return !itemStatus || !TERMINAL_BATCH_ITEM_STATUSES.has(itemStatus);
  });
  if (nonTerminal) {
    const itemSlug = nonTerminal && typeof nonTerminal === 'object' ? (nonTerminal.slug || nonTerminal.specSlug || 'unknown') : 'unknown';
    const itemStatus = nonTerminal && typeof nonTerminal === 'object' && nonTerminal.status ? nonTerminal.status : 'missing';
    return makeEntry(relPath, 'keep',
      `batch manifest contains non-terminal item ${itemSlug} (status=${itemStatus})`,
      `git status porcelain untracked entry; batch manifest ${relPath} status=${batchStatus} has non-terminal ${listKey} item ${itemSlug} (status=${itemStatus})`,
      'keep in place; no action proposed');
  }
  return makeEntry(relPath, 'disposable',
    `batch manifest has terminal status=${batchStatus} and all ${items.length} ${listKey} item(s) are terminal`,
    `git status porcelain untracked entry; batch manifest ${relPath} status=${batchStatus} with ${items.length} terminal ${listKey} item(s)`,
    'delete after confirmed cleanup plan');
}

function sanitizeSlugForRunId(slug) {
  return String(slug || '').replace(/[^a-zA-Z0-9_-]/g, '-');
}

function resolveSpecSlugFromRunId(runId, registry) {
  if (!runId || !registry) return null;
  const slugs = registry instanceof Map
    ? [...registry.keys()]
    : (Array.isArray(registry)
      ? registry.map((row) => (row && (row.slug || row.specSlug)) || null).filter(Boolean)
      : Object.keys(registry));
  const runIdStr = String(runId);
  if (slugs.includes(runIdStr)) return runIdStr;
  let specPrefix = null;
  const runMatch = runIdStr.match(/^run-\d+-(.+)$/);
  if (runMatch) {
    specPrefix = runMatch[1];
  } else if (/^\d{5,}-/.test(runIdStr)) {
    specPrefix = runIdStr;
  } else {
    return null;
  }
  if (!/^\d{5,}-/.test(specPrefix)) return null;
  const matches = slugs.filter((slug) => sanitizeSlugForRunId(slug).startsWith(specPrefix));
  return matches.length === 1 ? matches[0] : null;
}

function hasSymlinkSegment(baseAbs, targetAbs) {
  const rel = path.relative(baseAbs, targetAbs);
  if (!rel || rel === '' || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = baseAbs;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      return true;
    }
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function isDirAbsentOrEmpty(dirAbs, stateDir, rootReal) {
  try {
    if (!stateDir) return false;
    const baseAbs = path.resolve(stateDir);
    const targetAbs = path.resolve(dirAbs);
    if (!isInside(baseAbs, targetAbs)) return false;
    const stateReal = resolvePathThroughSymlinks(baseAbs);
    if (rootReal && !isInside(rootReal, stateReal)) return false;
    if (hasSymlinkSegment(baseAbs, targetAbs)) return false;
    let st;
    try {
      st = fs.lstatSync(targetAbs);
    } catch (err) {
      return Boolean(err && err.code === 'ENOENT');
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const targetReal = fs.realpathSync(targetAbs);
    if (!isInside(stateReal, targetReal)) return false;
    if (rootReal && !isInside(rootReal, targetReal)) return false;
    return fs.readdirSync(targetAbs).length === 0;
  } catch (_) {
    return false;
  }
}

function classifyShipPrLog(runId, relPath, ctx) {
  const runInfo = ctx.runStateById && ctx.runStateById.get(runId);
  if (!runInfo) {
    const slug = resolveSpecSlugFromRunId(runId, ctx.registry);
    if (slug && ctx.registry && typeof ctx.registry.get === 'function') {
      const status = ctx.registry.get(slug) || '';
      const blocked = (ctx.blockingRunIds && ctx.blockingRunIds.has(runId))
        || (ctx.blockingSlugs && ctx.blockingSlugs.has(slug));
      if ((status === 'completed' || status === 'archived') && !blocked) {
        return makeEntry(relPath, 'disposable',
          `ship-pr log names run ${runId} for ${status} specification ${slug} via registry-completed fallback; no canonical run state found`,
          `git status porcelain untracked entry; ship-pr log ${relPath} run ${runId} resolves via registry-completed fallback to specification registry index.specs.md status=${status} for ${slug}; no canonical run state file found for run ${runId} under stateDir`,
          'delete after confirmed cleanup plan');
      }
    }
    return makeEntry(relPath, 'warn',
      `ship-pr log names run ${runId} whose canonical run state is missing`,
      `git status porcelain untracked entry; no run state file found for run ${runId} under stateDir`,
      'review manually; no deletion proposed');
  }
  const blocked = ctx.blockingRunIds && ctx.blockingRunIds.has(runId);
  if (runInfo.status && CLEAR_RUN_STATUSES.has(runInfo.status) && !blocked) {
    return makeEntry(relPath, 'disposable',
      `ship-pr log names terminal run ${runId} (status=${runInfo.status})`,
      `git status porcelain untracked entry; run state ${runInfo.relState} for run ${runId} has terminal status=${runInfo.status}`,
      'delete after confirmed cleanup plan');
  }
  return makeEntry(relPath, 'keep',
    `ship-pr log names non-terminal run ${runId} (status=${runInfo.status || 'missing'})`,
    `git status porcelain untracked entry; run state ${runInfo.relState} for run ${runId} has non-terminal status=${runInfo.status || 'missing'}`,
    'keep in place; no action proposed');
}

function classifyRunnerRecord(relState, relPath, ctx) {
  let rec = null;
  try {
    rec = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, relState), 'utf8'));
  } catch (_) {
    rec = null;
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return makeEntry(relPath, 'keep',
      'runner dispatch record is unreadable or invalid JSON',
      `git status porcelain untracked entry; runner dispatch record ${relPath} could not be parsed`,
      'keep in place; no action proposed');
  }
  const recStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
  if (!recStatus || !TERMINAL_RUNNER_STATUSES.has(recStatus)) {
    return makeEntry(relPath, 'keep',
      `runner dispatch record has non-terminal status=${recStatus || 'missing'}`,
      `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus || 'missing'}`,
      'keep in place; no action proposed');
  }
  const hasEndedAt = typeof rec.endedAt === 'string' ? rec.endedAt.trim().length > 0 : Boolean(rec.endedAt);
  if (!hasEndedAt) {
    return makeEntry(relPath, 'keep',
      'runner dispatch record is missing endedAt',
      `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} has no endedAt value`,
      'keep in place; no action proposed');
  }
  if (typeof rec.evidenceFile !== 'string' || !rec.evidenceFile.trim()) {
    return makeEntry(relPath, 'keep',
      'runner dispatch record has no evidenceFile path',
      `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} endedAt=${rec.endedAt} lacks evidenceFile`,
      'keep in place; no action proposed');
  }
  const evidenceAbs = path.resolve(ctx.root, rec.evidenceFile);
  if (!isInside(ctx.stateDir, evidenceAbs)) {
    return makeEntry(relPath, 'keep',
      'runner dispatch record evidenceFile resolves outside stateDir',
      `git status porcelain untracked entry; runner dispatch record ${relPath} evidenceFile=${rec.evidenceFile} resolves outside stateDir`,
      'keep in place; no action proposed');
  }
  // Symlink confinement (00548): resolve evidenceFile segments before the
  // inside-stateDir classification; dangling/unreadable segments fail closed.
  let rootReal = ctx.rootReal ? path.resolve(ctx.rootReal) : null;
  if (!rootReal) {
    try { rootReal = fs.realpathSync(ctx.root); } catch (_) { rootReal = path.resolve(ctx.root); }
  }
  let stateReal;
  try { stateReal = fs.realpathSync(ctx.stateDir); } catch (_) { stateReal = resolvePathThroughSymlinks(ctx.stateDir); }
  let symlinkResolutionFailed = false;
  const walkBase = isInside(path.resolve(ctx.root), evidenceAbs)
    ? path.resolve(ctx.root) : path.resolve(ctx.stateDir);
  const walkRel = path.relative(walkBase, evidenceAbs);
  if (walkRel && !walkRel.startsWith(`..${path.sep}`) && walkRel !== '..' && !path.isAbsolute(walkRel)) {
    let cur = walkBase;
    for (const part of walkRel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') symlinkResolutionFailed = true;
        break;
      }
      if (st.isSymbolicLink()) {
        try { fs.realpathSync(cur); } catch (_) { symlinkResolutionFailed = true; break; }
      }
    }
  }
  if (symlinkResolutionFailed) {
    return makeEntry(relPath, 'keep',
      'runner dispatch record evidenceFile symlink resolution failed; dangling or unreadable symlink segment fails safe to keep',
      `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} endedAt=${rec.endedAt} evidenceFile=${rec.evidenceFile} symlink resolution failed (dangling or unreadable segment)`,
      'keep in place; no action proposed');
  }
  const resolvedEvidenceAbs = resolvePathThroughSymlinks(evidenceAbs);
  if (!isInside(stateReal, resolvedEvidenceAbs) || !isInside(rootReal, resolvedEvidenceAbs)) {
    return makeEntry(relPath, 'keep',
      'runner dispatch record evidenceFile symlink resolves outside stateDir',
      `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} endedAt=${rec.endedAt} evidenceFile=${rec.evidenceFile} symlink-resolved evidenceFile resolves outside stateDir and project root`,
      'keep in place; no action proposed');
  }
  const recSpecSlug = typeof rec.specSlug === 'string' && rec.specSlug.trim() ? rec.specSlug.trim() : null;
  const recShortSlug = typeof rec.slug === 'string' && rec.slug.trim() ? rec.slug.trim() : null;
  const recRunId = rec.runId !== undefined && rec.runId !== null && String(rec.runId).trim()
    ? String(rec.runId).trim()
    : null;
  const resolvedRelState = relPosix(stateReal, resolvedEvidenceAbs);
  const resolvedParts = (resolvedRelState && !resolvedRelState.startsWith('..'))
    ? resolvedRelState.split('/') : [];
  const resolvedRunDirKey = resolvedParts.length >= 3 ? `${resolvedParts[0]}/${resolvedParts[1]}` : null;
  const resolvedRunInfo = resolvedRunDirKey && ctx.runStateByDir ? ctx.runStateByDir.get(resolvedRunDirKey) : null;
  const evParts = relPosix(ctx.stateDir, evidenceAbs).split('/');
  const runDirKey = evParts.length >= 3 ? `${evParts[0]}/${evParts[1]}` : null;
  const runInfo = runDirKey && ctx.runStateByDir ? ctx.runStateByDir.get(runDirKey) : null;
  if (!runInfo && resolvedRunInfo && resolvedRunDirKey !== runDirKey) {
    const resolvedBlocked = Boolean(ctx.blockingRunIds)
      && Boolean(ctx.blockingRunIds.has(resolvedRunInfo.runId) || (recRunId && ctx.blockingRunIds.has(recRunId)));
    if (resolvedRunInfo.status && CLEAR_RUN_STATUSES.has(resolvedRunInfo.status) && !resolvedBlocked) {
      return makeEntry(relPath, 'disposable',
        `runner dispatch record has terminal status=${recStatus} with endedAt and evidenceFile under terminal run ${resolvedRunInfo.runId}`,
        `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} endedAt=${rec.endedAt}; evidenceFile resolves under run state ${resolvedRunInfo.relState} (status=${resolvedRunInfo.status})`,
        'delete after confirmed cleanup plan');
    }
    return makeEntry(relPath, 'keep',
      `runner dispatch record evidenceFile references non-terminal run ${resolvedRunInfo.runId} (status=${resolvedRunInfo.status || 'missing'})`,
      `git status porcelain untracked entry; runner dispatch record ${relPath} evidenceFile resolves under run state ${resolvedRunInfo.relState} (status=${resolvedRunInfo.status || 'missing'})`,
      'keep in place; no action proposed');
  }
  if (!runInfo) {
    const fallbackSlug = evParts.length >= 3
      ? evParts[0]
      : (recSpecSlug || recShortSlug || evParts[0]);
    const fallbackRunId = evParts.length >= 3
      ? evParts[1]
      : recRunId;
    const registryStatus = fallbackSlug && ctx.registry && typeof ctx.registry.get === 'function'
      ? (ctx.registry.get(fallbackSlug) || '')
      : '';
    const isTerminalSlug = (slug) => {
      if (!slug || !ctx.registry || typeof ctx.registry.get !== 'function') return false;
      const st = ctx.registry.get(slug) || '';
      return st === 'completed' || st === 'archived';
    };
    const recSlugsTerminal = (!recSpecSlug || isTerminalSlug(recSpecSlug))
      && (!recShortSlug || isTerminalSlug(recShortSlug));
    const runIdSlug = resolveSpecSlugFromRunId(recRunId, ctx.registry);
    const fallbackRunIdSlug = resolveSpecSlugFromRunId(fallbackRunId, ctx.registry);
    const candidateSlugs = [fallbackSlug, recSpecSlug, recShortSlug, runIdSlug, fallbackRunIdSlug].filter(Boolean);
    const blockedBySlug = Boolean(ctx.blockingSlugs) && candidateSlugs.some((slug) => ctx.blockingSlugs.has(slug));
    const blockedByRunId = Boolean(ctx.blockingRunIds)
      && Boolean((fallbackRunId && ctx.blockingRunIds.has(fallbackRunId))
        || (recRunId && ctx.blockingRunIds.has(recRunId)));
    const recRunInfo = recRunId && ctx.runStateById ? ctx.runStateById.get(recRunId) : null;
    const blockedByRecRunState = Boolean(recRunInfo && (!recRunInfo.status || !CLEAR_RUN_STATUSES.has(recRunInfo.status)));
    let evidenceAbsent = false;
    try {
      fs.lstatSync(evidenceAbs);
      evidenceAbsent = false;
    } catch (err) {
      evidenceAbsent = Boolean(err && err.code === 'ENOENT');
    }
    const runDirAbs = evParts.length >= 3
      ? path.join(ctx.stateDir, evParts[0], evParts[1])
      : path.dirname(evidenceAbs);
    if (fallbackSlug
      && (registryStatus === 'completed' || registryStatus === 'archived')
      && recSlugsTerminal
      && !blockedBySlug
      && !blockedByRunId
      && !blockedByRecRunState
      && evidenceAbsent
      && isDirAbsentOrEmpty(runDirAbs, ctx.stateDir, ctx.rootReal)) {
      return makeEntry(relPath, 'disposable',
        `runner dispatch record has terminal status=${recStatus} with endedAt and absent evidenceFile under ${registryStatus} specification ${fallbackSlug} via registry-completed fallback; no canonical run state found`,
        `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} endedAt=${rec.endedAt} evidenceFile=${rec.evidenceFile} resolves via registry-completed fallback to specification registry index.specs.md status=${registryStatus} for ${fallbackSlug}; no canonical run state file found under stateDir`,
        'delete after confirmed cleanup plan');
    }
    return makeEntry(relPath, 'keep',
      'runner dispatch record evidenceFile does not resolve under a known run directory',
      `git status porcelain untracked entry; runner dispatch record ${relPath} evidenceFile=${rec.evidenceFile} matches no canonical run directory under stateDir`,
      'keep in place; no action proposed');
  }
  const blocked = Boolean(ctx.blockingRunIds)
    && Boolean(ctx.blockingRunIds.has(runInfo.runId) || (recRunId && ctx.blockingRunIds.has(recRunId)));
  if (resolvedRunDirKey !== runDirKey) {
    const resolvedBlocked = Boolean(ctx.blockingRunIds)
      && Boolean((resolvedRunInfo && ctx.blockingRunIds.has(resolvedRunInfo.runId)) || (recRunId && ctx.blockingRunIds.has(recRunId)));
    if (!resolvedRunInfo || !resolvedRunInfo.status || !CLEAR_RUN_STATUSES.has(resolvedRunInfo.status) || resolvedBlocked) {
      return makeEntry(relPath, 'keep',
        `runner dispatch record evidenceFile symlink-resolved path references non-terminal run ${resolvedRunInfo ? resolvedRunInfo.runId : 'unknown'} (status=${resolvedRunInfo && resolvedRunInfo.status ? resolvedRunInfo.status : 'missing'})`,
        `git status porcelain untracked entry; runner dispatch record ${relPath} evidenceFile=${rec.evidenceFile} symlink-resolved evidenceFile does not resolve under a terminal unblocked run directory`,
        'keep in place; no action proposed');
    }
  }
  if (runInfo.status && CLEAR_RUN_STATUSES.has(runInfo.status) && !blocked) {
    return makeEntry(relPath, 'disposable',
      `runner dispatch record has terminal status=${recStatus} with endedAt and evidenceFile under terminal run ${runInfo.runId}`,
      `git status porcelain untracked entry; runner dispatch record ${relPath} status=${recStatus} endedAt=${rec.endedAt}; evidenceFile resolves under run state ${runInfo.relState} (status=${runInfo.status})`,
      'delete after confirmed cleanup plan');
  }
  return makeEntry(relPath, 'keep',
    `runner dispatch record evidenceFile references non-terminal run ${runInfo.runId} (status=${runInfo.status || 'missing'})`,
    `git status porcelain untracked entry; runner dispatch record ${relPath} evidenceFile resolves under run state ${runInfo.relState} (status=${runInfo.status || 'missing'})`,
    'keep in place; no action proposed');
}

function classifyScmCreatedReceipt(relState, relPath, ctx) {
  let rec = null;
  try {
    rec = JSON.parse(fs.readFileSync(path.join(ctx.stateDir, relState), 'utf8'));
  } catch (_) {
    rec = null;
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return makeEntry(relPath, 'keep',
      'scm-created receipt is unreadable or invalid JSON',
      `git status porcelain untracked entry; scm-created receipt ${relPath} could not be parsed`,
      'keep in place; no action proposed');
  }
  const rows = Array.isArray(ctx.registryRows) ? ctx.registryRows : [];
  let resolvedSlug = null;
  let resolvedVia = null;

  const directSlug = typeof rec.specSlug === 'string' && rec.specSlug.trim()
    ? rec.specSlug.trim()
    : (typeof rec.slug === 'string' && rec.slug.trim() ? rec.slug.trim() : null);
  if (directSlug && ctx.registry.has(directSlug)) {
    resolvedSlug = directSlug;
    resolvedVia = `receipt slug ${directSlug}`;
  }

  if (!resolvedSlug) {
    const provider = typeof rec.provider === 'string' ? rec.provider.trim().toLowerCase() : '';
    const idStr = rec.id !== undefined && rec.id !== null ? String(rec.id).trim() : '';
    if (provider && idStr && /^\d+$/.test(idStr)) {
      const normalizedId = String(Number(idStr));
      const matches = rows.filter((r) => r.source === provider
        && /^\d+$/.test(String(r.prefix || '').trim())
        && String(Number(String(r.prefix).trim())) === normalizedId);
      if (matches.length === 1) {
        resolvedSlug = matches[0].slug;
        resolvedVia = `receipt (${provider}, ${idStr})`;
      } else if (matches.length > 1) {
        if (directSlug) {
          return makeEntry(relPath, 'keep',
            `scm-created receipt (${provider}, ${idStr}) matches multiple specifications in the registry`,
            `git status porcelain untracked entry; scm-created receipt ${relPath} references ${directSlug}, absent from specification registry index.specs.md; (${provider}, ${idStr}) is ambiguous across ${matches.length} registry rows`,
            'keep in place; no action proposed');
        }
        return makeEntry(relPath, 'warn',
          `scm-created receipt (${provider}, ${idStr}) matches multiple specifications in the registry`,
          `git status porcelain untracked entry; scm-created receipt ${relPath} (${provider}, ${idStr}) is ambiguous across ${matches.length} registry rows`,
          'review manually; no deletion proposed');
      }
    }
  }

  if (!resolvedSlug) {
    const titleCandidate = typeof rec.title === 'string' && rec.title.trim()
      ? rec.title.trim()
      : (typeof rec.itemTitle === 'string' && rec.itemTitle.trim() ? rec.itemTitle.trim() : '');
    if (titleCandidate) {
      const needle = titleCandidate.toLowerCase();
      const matches = rows.filter((r) => typeof r.title === 'string' && r.title.trim().toLowerCase() === needle);
      if (matches.length === 1) {
        resolvedSlug = matches[0].slug;
        resolvedVia = 'receipt title';
      } else if (matches.length > 1) {
        if (directSlug) {
          return makeEntry(relPath, 'keep',
            'scm-created receipt title matches multiple specifications in the registry',
            `git status porcelain untracked entry; scm-created receipt ${relPath} references ${directSlug}, absent from specification registry index.specs.md; title is ambiguous across ${matches.length} registry rows`,
            'keep in place; no action proposed');
        }
        return makeEntry(relPath, 'warn',
          'scm-created receipt title matches multiple specifications in the registry',
          `git status porcelain untracked entry; scm-created receipt ${relPath} title is ambiguous across ${matches.length} registry rows`,
          'review manually; no deletion proposed');
      }
    }
  }

  if (!resolvedSlug) {
    if (directSlug) {
      return makeEntry(relPath, 'keep',
        `scm-created receipt references missing specification ${directSlug}`,
        `git status porcelain untracked entry; scm-created receipt ${relPath} references ${directSlug}, absent from specification registry index.specs.md, and no unique (provider, id) or title fallback resolves it`,
        'keep in place; no action proposed');
    }
    return makeEntry(relPath, 'warn',
      'scm-created receipt has no resolvable specification reference',
      `git status porcelain untracked entry; scm-created receipt ${relPath} matches no unique row in specification registry index.specs.md`,
      'review manually; no deletion proposed');
  }

  const status = ctx.registry.get(resolvedSlug) || '';
  if (status === 'completed' || status === 'archived') {
    if (ctx.blockingSlugs && ctx.blockingSlugs.has(resolvedSlug)) {
      return makeEntry(relPath, 'keep',
        `scm-created receipt names ${resolvedSlug} which still has a non-terminal run state`,
        `git status porcelain untracked entry; scm-created receipt ${relPath} (${resolvedVia}) resolves to ${resolvedSlug} with registry status=${status}, blocked by non-terminal run state`,
        'keep in place; no action proposed');
    }
    return makeEntry(relPath, 'disposable',
      `scm-created receipt names ${status} specification ${resolvedSlug} in the registry`,
      `git status porcelain untracked entry; scm-created receipt ${relPath} (${resolvedVia}) matches specification registry index.specs.md status=${status} for ${resolvedSlug}`,
      'delete after confirmed cleanup plan');
  }
  return makeEntry(relPath, 'keep',
    `scm-created receipt names non-terminal specification ${resolvedSlug} (registry status=${status || 'missing'})`,
    `git status porcelain untracked entry; scm-created receipt ${relPath} (${resolvedVia}) matches specification registry index.specs.md status=${status || 'missing'} for ${resolvedSlug}`,
    'keep in place; no action proposed');
}

function classifyStatePath(relState, relPath, ctx) {
  const segments = relState.split('/');
  let slug = null;
  const parsedRun = ctx.runStateByRel.get(relState) || null;
  if (segments.length === 1 && /^batch-.*\.json$/i.test(segments[0])) {
    return classifyBatchManifest(relState, relPath, ctx);
  }
  if (segments.length === 1) {
    const shipMatch = segments[0].match(/^ship-pr-(.+)\.log$/);
    if (shipMatch) return classifyShipPrLog(shipMatch[1], relPath, ctx);
  }
  if (segments.length === 2 && segments[0] === 'runner' && segments[1].endsWith('.json')) {
    return classifyRunnerRecord(relState, relPath, ctx);
  }
  if (segments.length === 2 && segments[0] === 'scm-created' && segments[1].endsWith('.json')) {
    return classifyScmCreatedReceipt(relState, relPath, ctx);
  }
  if (ctx.registry.has(segments[0])) {
    slug = segments[0];
  } else if (segments.length === 1) {
    const file = segments[0];
    if (parsedRun && typeof parsedRun.specSlug === 'string' && ctx.registry.has(parsedRun.specSlug)) {
      slug = parsedRun.specSlug;
    } else {
      const slugs = [...ctx.registry.keys()].sort((a, b) => b.length - a.length);
      for (const cand of slugs) {
        if (file.startsWith(`${cand}.`) && KNOWN_STATE_SUFFIX.test(file.slice(cand.length + 1))) {
          slug = cand;
          break;
        }
      }
    }
    if (!slug) {
      if ((parsedRun && parsedRun.specSlug)
        || /^.+\.(gate-record\.json|evidence\.json|state\.json|prompt\.md)$/.test(file)) {
        return makeEntry(relPath, 'keep',
          'specification is not present in the registry; unknown legacy shapes fall back to keep',
          'git status porcelain untracked entry; specification registry index.specs.md has no row for this artifact',
          'keep in place; no action proposed');
      }
      return makeEntry(relPath, 'warn',
        'unknown state artifact shape matches no known disposable pattern',
        'git status porcelain untracked entry under stateDir; no registry or run state evidence names a disposable pattern',
        'review manually; no deletion proposed');
    }
  } else {
    return makeEntry(relPath, 'keep',
      `specification "${segments[0]}" is not present in the registry; multi-segment state subtree falls back to keep`,
      'git status porcelain untracked entry under stateDir; specification registry index.specs.md has no row for this subtree',
      'keep in place; no action proposed');
  }
  const status = ctx.registry.get(slug) || '';
  const blocked = ctx.blockingSlugs.has(slug)
    || (segments.length > 1 && ctx.blockingRunIds.has(segments[1]))
    || (parsedRun && parsedRun.runId && ctx.blockingRunIds.has(String(parsedRun.runId)));
  if ((status === 'completed' || status === 'archived') && !blocked) {
    return makeEntry(relPath, 'disposable',
      `state artifact belongs to ${status} specification ${slug} with no non-terminal run state reference`,
      `git status porcelain untracked entry; specification registry index.specs.md status=${status} for ${slug}; run state files show no non-terminal run state referencing ${slug}`,
      'delete after confirmed cleanup plan');
  }
  if (blocked) {
    return makeEntry(relPath, 'keep',
      `non-terminal run state still references ${slug}`,
      `git status porcelain untracked entry; run state file under stateDir references ${slug} with a non-terminal status; specification registry index.specs.md status=${status}`,
      'keep in place; no action proposed');
  }
  return makeEntry(relPath, 'keep',
    `registry status ${status || 'missing'} is not completed or archived`,
    `git status porcelain untracked entry; specification registry index.specs.md status=${status || 'missing'} for ${slug}`,
    'keep in place; no action proposed');
}

function classifySandboxPath(firstSegment, relPath, ctx) {
  const slug = slugFromSandboxSegment(firstSegment, ctx.registry);
  const blocked = (slug && ctx.blockingSlugs.has(slug)) || ctx.blockingRunIds.has(firstSegment);
  if (slug && !blocked && (ctx.registry.get(slug) === 'completed' || ctx.registry.get(slug) === 'archived')) {
    return makeEntry(relPath, 'disposable',
      `sandbox subtree belongs to ${ctx.registry.get(slug)} specification ${slug} with no non-terminal run state reference`,
      `git status porcelain sandbox subtree inventory; specification registry index.specs.md status=${ctx.registry.get(slug)} for ${slug}; run state files show no non-terminal run state referencing ${slug}`,
      'delete after confirmed cleanup plan');
  }
  return makeEntry(relPath, 'keep',
    slug ? `sandbox subtree is not disposable (registry status ${ctx.registry.get(slug)})` : 'sandbox subtree matches no completed specification in the registry',
    'git status porcelain sandbox subtree inventory; specification registry index.specs.md and run state files give no disposable evidence',
    'keep in place; no action proposed');
}

function classifyEntry(entry, ctx) {
  const relPath = normalizeRel(entry.path);
  const code = entry.code || '??';
  const absPath = path.join(ctx.root, relPath);
  if (code === '??' && escapesRoot(ctx.root, ctx.rootReal, absPath)) {
    return makeEntry(relPath, 'warn',
      'path resolves outside the project root through a symlink',
      'git status porcelain untracked entry; symlink realpath resolves outside the project root (confinement)',
      'review manually; no deletion proposed');
  }
  if (code !== '??') {
    return makeEntry(relPath, 'needs-commit',
      `tracked file has staged or unstaged modifications (git status XY=${code})`,
      `git status porcelain tracked entry XY=${code}`,
      'commit or stash the tracked changes before cleanup');
  }
  const relState = relPosix(ctx.stateDir, absPath);
  if (relState && !relState.startsWith('..')) {
    if (relState === 'cleanup-plans' || relState.startsWith('cleanup-plans/')) {
      return makeEntry(relPath, 'keep',
        'cleanup plan artifact under stateDir/cleanup-plans/',
        'git status porcelain untracked entry; cleanup plan artifacts are evidence records, never disposable in the same apply',
        'keep in place; no action proposed');
    }
    return classifyStatePath(relState, relPath, ctx);
  }
  const relSandbox = relPosix(ctx.sandboxDir, absPath);
  if (relSandbox && !relSandbox.startsWith('..')) {
    return classifySandboxPath(relSandbox.split('/')[0], relPath, ctx);
  }
  const relWt = relPosix(ctx.worktreesRoot, absPath);
  if (relWt && !relWt.startsWith('..')) {
    return makeEntry(relPath, 'keep',
      'path lies inside a worktree subtree inventory',
      'git status porcelain untracked entry; git worktree list porcelain inventories this worktree subtree',
      'keep in place; no action proposed');
  }
  return makeEntry(relPath, 'warn',
    'untracked path matches no known disposable pattern',
    'git status porcelain untracked entry; no specification registry or run state evidence names a disposable pattern',
    'review manually; no deletion proposed');
}

function classifyWorktree(worktree, ctx) {
  const wtAbs = path.resolve(worktree.path);
  const inside = isInside(ctx.root, wtAbs);
  const displayPath = inside ? relPosix(ctx.root, wtAbs) : toPosix(wtAbs);
  const exists = fs.existsSync(wtAbs);
  if (worktree.bare) {
    return makeEntry(displayPath, 'keep',
      'bare worktree repository',
      'git worktree list --porcelain lists a bare worktree',
      'keep in place; no action proposed');
  }
  // An actively leased worktree stays keep even when its directory is
  // prunable: the non-terminal run state lease wins over the stale entry.
  const leased = ctx.leasedWorktrees
    && (ctx.leasedWorktrees.has(displayPath) || ctx.leasedWorktrees.has(normalizeRel(displayPath)));
  if (leased) {
    return makeEntry(displayPath, 'keep',
      'worktree is actively leased by a non-terminal run state',
      'git worktree list --porcelain lists this worktree; run state file under stateDir records an active worktree lease for this path',
      'keep in place; no action proposed');
  }
  if (worktree.prunable || !exists) {
    return makeEntry(displayPath, 'disposable',
      'git worktree entry is prunable or its path is missing',
      'git worktree list --porcelain reports this worktree prunable or missing',
      'delete after confirmed cleanup plan');
  }
  const res = runGit(wtAbs, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!res.ok) {
    return makeEntry(displayPath, 'keep',
      'worktree status could not be read',
      'git worktree list --porcelain lists this worktree; git status porcelain inside it failed',
      'keep in place; no action proposed');
  }
  const tokens = res.stdout.split('\0').filter((t) => t.length > 0);
  const hasTracked = tokens.some((t) => t.length >= 2 && t.slice(0, 2) !== '??');
  if (hasTracked) {
    return makeEntry(displayPath, 'needs-commit',
      'worktree has tracked modifications',
      'git worktree list --porcelain lists this worktree; git status porcelain inside it reports tracked modifications',
      'commit or stash the tracked changes before cleanup');
  }
  if (tokens.length === 0 && worktree.head && ctx.targetBranch) {
    const merged = runGit(ctx.root, ['merge-base', '--is-ancestor', worktree.head, ctx.targetBranch]);
    if (merged.ok) {
      return makeEntry(displayPath, 'disposable',
        `clean worktree HEAD is fully merged into ${ctx.targetBranch} and no active lease references it`,
        `git worktree list --porcelain lists this worktree; git status porcelain inside it is clean; branch merge state shows HEAD merged into ${ctx.targetBranch}; run state files record no active lease`,
        'delete after confirmed cleanup plan');
    }
  }
  return makeEntry(displayPath, 'keep',
    tokens.length > 0 ? 'worktree has only untracked entries and stays active' : 'active worktree',
    'git worktree list --porcelain lists this worktree; git status porcelain inside it reports no tracked modifications',
    'keep in place; no action proposed');
}

function scanProject(rootArg) {
  const rootAbs = path.resolve(rootArg || process.cwd());
  const probe = runGit(rootAbs, ['rev-parse', '--show-toplevel']);
  if (!probe.ok) {
    throw new Error(`${rootAbs} (${path.basename(rootAbs)}) is not a git repository: git rev-parse --show-toplevel failed`);
  }
  const dirs = resolveProjectDirs(rootAbs);
  const { statuses: registry, rows: registryRows } = parseRegistryMeta(dirs.specsDir);
  const {
    blockingSlugs, blockingRunIds, leasedWorktrees, runStateByRel, runStateById, runStateByDir, batchByRel
  } = collectRunEvidence(dirs);
  let rootReal = rootAbs;
  try { rootReal = fs.realpathSync(rootAbs); } catch (_) {}
  const ctx = {
    root: rootAbs,
    rootReal,
    stateDir: dirs.stateDir,
    sandboxDir: dirs.sandboxDir,
    worktreesRoot: dirs.worktreesRoot,
    registry,
    registryRows,
    blockingSlugs,
    blockingRunIds,
    leasedWorktrees,
    workBranch: dirs.workBranch,
    integrationBranch: dirs.integrationBranch,
    targetBranch: resolveBranchTarget(rootAbs, dirs),
    runStateByRel,
    runStateById,
    runStateByDir,
    batchByRel
  };
  const entries = parseGitStatus(rootAbs).map((raw) => classifyEntry(raw, ctx));

  const worktrees = [];
  for (const wt of parseWorktreeList(rootAbs)) {
    const wtAbs = path.resolve(wt.path);
    if (wtAbs === rootAbs) continue;
    let wtReal = wtAbs;
    try { wtReal = fs.realpathSync(wtAbs); } catch (_) {}
    if (wtReal === rootReal) continue;
    const row = classifyWorktree(wt, ctx);
    worktrees.push(row);
    if (!entries.some((e) => e.path === row.path)) entries.push(row);
  }

  const sandbox = [];
  if (fs.existsSync(dirs.sandboxDir) && isInside(rootAbs, dirs.sandboxDir)) {
    let names = [];
    try { names = fs.readdirSync(dirs.sandboxDir).sort(); } catch (_) { names = []; }
    for (const name of names) {
      const childAbs = path.join(dirs.sandboxDir, name);
      let st;
      try { st = fs.lstatSync(childAbs); } catch (_) { continue; }
      if (st.isSymbolicLink()) continue;
      const rowPath = relPosix(rootAbs, childAbs);
      const row = classifySandboxPath(name, rowPath, ctx);
      sandbox.push(row);
      const covered = entries.some((e) => e.path === rowPath || e.path.startsWith(`${rowPath}/`));
      if (!covered) entries.push(row);
    }
  }

  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  entries.sort(byPath);
  worktrees.sort(byPath);
  sandbox.sort(byPath);
  const counts = {};
  for (const e of entries) counts[e.category] = (counts[e.category] || 0) + 1;
  return {
    root: toPosix(rootAbs),
    stateDirRel: relPosix(rootAbs, dirs.stateDir),
    entries,
    sandbox,
    worktrees,
    disposablePaths: entries.filter((e) => e.category === 'disposable').map((e) => e.path),
    counts
  };
}

function sha256Text(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function computePlanHash(entries) {
  const stable = (entries || [])
    .filter((e) => e && e.category === 'disposable' && typeof e.path === 'string')
    .map((e) => ({ path: normalizeRel(e.path), category: 'disposable' }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256Text(JSON.stringify(stable));
}

function buildPlan(data, planId, scope) {
  // A scoped plan (for example the sdw-batch finish hook) carries only the
  // in-scope disposable paths as deletable entries; every other classified
  // path stays in reportEntries as report-only evidence.
  const scopePaths = scope && Array.isArray(scope.paths)
    ? new Set(scope.paths.map((p) => normalizeRel(String(p))))
    : null;
  const entries = (data.entries || [])
    .filter((e) => e.category === 'disposable')
    .filter((e) => !scopePaths || scopePaths.has(normalizeRel(e.path)))
    .map((e) => ({
      path: normalizeRel(e.path),
      category: e.category,
      reason: e.reason,
      evidence: e.evidence,
      action: e.action || e.proposedAction,
      proposedAction: e.action || e.proposedAction,
      risk: e.risk || riskForCategory(e.category)
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const reportEntries = (data.entries || [])
    .map((e) => ({
      path: normalizeRel(e.path),
      category: e.category,
      reason: e.reason,
      evidence: e.evidence,
      action: e.action || e.proposedAction,
      proposedAction: e.action || e.proposedAction,
      risk: e.risk || riskForCategory(e.category)
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const entryPaths = new Set(entries.map((e) => e.path));
  const hash = computePlanHash(entries);
  const id = String(planId || `plan-${hash.slice(0, 12)}`);
  return {
    planId: id,
    id,
    hash,
    entryHash: hash,
    planHash: hash,
    scope: scope || { root: '.', paths: entries.map((e) => e.path) },
    confirmation: { required: '--plan <id> --yes', confirmed: false },
    confirmed: false,
    entries,
    reportEntries,
    reportOnlyPaths: reportEntries.filter((e) => !entryPaths.has(e.path)).map((e) => e.path),
    disposablePaths: entries.map((e) => e.path),
    // Full scan snapshot paths at plan time: a fresh re-scan entry absent
    // from this set (and not a cleanup-plans artifact) makes the plan stale.
    snapshotPaths: [...new Set((data.entries || []).map((e) => normalizeRel(e.path)))].sort()
  };
}

function safePlanId(planId) {
  const id = String(planId || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id === '.' || id === '..') {
    throw new Error(`refused: invalid cleanup plan id "${id}"; nothing deleted`);
  }
  return id;
}

function writePlan(plan, stateDirAbs) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('refused: cleanup plan must be an object; nothing written');
  }
  const id = safePlanId(plan.planId || plan.id);
  const decorated = { ...plan, planId: id, id };
  if (!decorated.hash) {
    decorated.hash = computePlanHash(decorated.entries || []);
    decorated.entryHash = decorated.hash;
    decorated.planHash = decorated.hash;
  }
  const dir = path.join(stateDirAbs, 'cleanup-plans');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify(decorated, null, 2)}\n`);
  return decorated;
}

function loadPlan(stateDirAbs, planId) {
  const id = safePlanId(planId);
  const file = path.join(stateDirAbs, 'cleanup-plans', `${id}.json`);
  if (!fs.existsSync(file)) return null;
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    throw new Error(`refused: cleanup plan "${id}" is unreadable JSON; nothing deleted`);
  }
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error(`refused: cleanup plan "${id}" must be a JSON object; nothing deleted`);
  }
  return plan;
}

function samePath(rootAbs, a, b) {
  return path.resolve(rootAbs, normalizeRel(a)) === path.resolve(rootAbs, normalizeRel(b));
}

function findEntry(entries, rootAbs, target) {
  return (entries || []).find((e) => e && typeof e.path === 'string' && samePath(rootAbs, e.path, target)) || null;
}

function pathExists(absPath) {
  try { fs.lstatSync(absPath); return true; } catch (_) { return false; }
}

// The single removal implementation for cleanup deletions (INV2). A plan
// is applied only after confirmation, a plan-hash check, and a fresh
// re-scan: planned paths that vanished are reported as skipped, planned
// paths reclassified away from disposable and fresh disposable paths the
// plan never listed refuse the whole apply before anything is deleted.
function applyPlan(plan, confirmation, options) {
  const opts = options || {};
  const rootAbs = path.resolve(opts.root || process.cwd());
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('refused: no cleanup plan supplied; nothing deleted');
  }
  const planId = String(plan.planId || plan.id || '');
  if (!confirmation || confirmation.yes !== true) {
    throw new Error(`refused: cleanup plan "${planId}" requires --plan <id> --yes confirmation; nothing deleted`);
  }
  const plannedEntries = (Array.isArray(plan.entries) ? plan.entries : [])
    .filter((e) => e && typeof e.path === 'string' && e.category === 'disposable')
    .map((e) => ({ ...e, path: normalizeRel(e.path) }));
  if (plannedEntries.length === 0 && Array.isArray(plan.disposablePaths)) {
    for (const p of plan.disposablePaths) {
      if (typeof p === 'string') plannedEntries.push({ path: normalizeRel(p), category: 'disposable' });
    }
  }
  const expectedHash = computePlanHash(plannedEntries);
  const declaredHash = plan.hash || plan.entryHash || plan.planHash || plan.digest || null;
  if (declaredHash && declaredHash !== expectedHash) {
    throw new Error(`refused: cleanup plan "${planId}" hash mismatch (stale plan hash ${declaredHash} != entry hash ${expectedHash}); write a new plan and confirm it again; nothing deleted`);
  }
  const fresh = opts.scan || scanProject(rootAbs);
  let rootReal = rootAbs;
  try { rootReal = fs.realpathSync(rootAbs); } catch (_) {}
  const kind = opts.kind === 'worktrees' ? 'worktrees' : 'clean';
  const requested = (opts.paths || [])
    .map((p) => normalizeRel(String(p).replace(/\/$/, '')))
    .filter(Boolean);
  const plannedByAbs = new Map();
  for (const e of plannedEntries) plannedByAbs.set(path.resolve(rootAbs, e.path), e);

  // Consumers with a configured subtree outside the project root (the
  // sdw-run sandbox root) pass that root explicitly; confinement then
  // accepts the project root or any declared allowed root, and nothing else.
  const allowedRoots = (Array.isArray(opts.allowedRoots) ? opts.allowedRoots : [])
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => path.resolve(p));
  const allowedReals = allowedRoots.map((abs) => {
    try { return fs.realpathSync(abs); } catch (_) { return abs; }
  });
  const confinementError = (display, abs, wtRow) => {
    const insideAllowed = isInside(rootAbs, abs) || allowedRoots.some((allowed) => isInside(allowed, abs));
    if (!insideAllowed && !wtRow) {
      return new Error(`refused: ${display} resolves outside the project root (confinement); nothing deleted`);
    }
    if (pathExists(abs)) {
      const real = resolvePathThroughSymlinks(abs);
      const insideReal = isInside(rootReal, real) || allowedReals.some((allowed) => isInside(allowed, real));
      if (!insideReal) {
        return new Error(`refused: ${display} is a symlink escaping the project root (outside confinement); nothing deleted`);
      }
    }
    return null;
  };

  const validated = [];
  if (requested.length > 0) {
    for (const target of requested) {
      const abs = path.resolve(rootAbs, target);
      const wtRow = findEntry(fresh.worktrees || [], rootAbs, target);
      if (kind === 'worktrees' && !wtRow) {
        const other = findEntry(fresh.entries || [], rootAbs, target);
        throw new Error(`refused: ${target} is not a scanned worktree subtree (${other ? other.category : 'no classification'}); worktree apply deletes only disposable worktrees`);
      }
      const entry = wtRow || findEntry(fresh.entries || [], rootAbs, target);
      if (!entry) {
        if (plannedByAbs.has(abs) && !pathExists(abs)) {
          validated.push({ displayPath: target, abs, skipped: true });
          continue;
        }
        throw new Error(`refused: ${target} has no fresh scan classification; nothing deleted`);
      }
      if (entry.category !== 'disposable') {
        throw new Error(`refused: ${entry.path} is ${entry.category} (${entry.reason}); only disposable entries can be deleted and tracked or leased paths stay byte-identical`);
      }
      if (!plannedByAbs.has(abs)) {
        throw new Error(`refused: ${entry.path} is disposable in a fresh re-scan but is not listed in cleanup plan "${planId}"; the plan hash is stale, write a new plan and confirm it again; nothing deleted`);
      }
      const confined = confinementError(entry.path, abs, wtRow);
      if (confined) throw confined;
      validated.push({ displayPath: entry.path, abs, entry, isWorktree: Boolean(wtRow) });
    }
  } else {
    for (const planned of plannedEntries) {
      const abs = path.resolve(rootAbs, planned.path);
      const wtRow = findEntry(fresh.worktrees || [], rootAbs, planned.path);
      const entry = wtRow || findEntry(fresh.entries || [], rootAbs, planned.path);
      if (!entry) {
        validated.push({ displayPath: planned.path, abs, skipped: true });
        continue;
      }
      if (entry.category !== 'disposable') {
        throw new Error(`refused: planned path ${planned.path} is now ${entry.category} (${entry.reason}) on fresh re-scan; plan hash ${expectedHash} is stale, write a new plan and confirm it again; nothing deleted`);
      }
      if (kind === 'worktrees' && !wtRow) continue;
      const confined = confinementError(entry.path, abs, wtRow);
      if (confined) throw confined;
      validated.push({ displayPath: entry.path, abs, entry, isWorktree: Boolean(wtRow) });
    }
  }

  // AC14 + AC13/NS12: enforce fresh-scan stale-plan divergence validation for
  // both full-plan and --path-targeted applies, bounded to the plan's scope
  // when a touched-set/paths scope was declared so out-of-scope disposable
  // artifacts (e.g. from sdw-batch autoCleanUp) remain report-only.
  const scopeTokens = (plan.scope && Array.isArray(plan.scope.touched))
    ? plan.scope.touched.map((t) => String(t)).filter(Boolean)
    : null;
  const isInPlanScope = (entryPath) => {
    if (!scopeTokens || scopeTokens.length === 0) return true;
    const norm = normalizeRel(entryPath);
    return scopeTokens.some((token) => norm.includes(token));
  };
  const freshDisposable = (fresh.entries || []).filter((e) => e.category === 'disposable');
  for (const entry of freshDisposable) {
    const abs = path.resolve(rootAbs, entry.path);
    if (plannedByAbs.has(abs)) continue;
    if (!isInPlanScope(entry.path)) continue;
    if (kind === 'worktrees' && !findEntry(fresh.worktrees || [], rootAbs, entry.path)) continue;
    throw new Error(`refused: fresh re-scan found disposable path ${entry.path} that is not in cleanup plan "${planId}"; plan hash ${computePlanHash(freshDisposable)} differs from planned hash ${expectedHash} (stale plan), write a new plan and confirm it again; nothing deleted`);
  }
  if (Array.isArray(plan.snapshotPaths)) {
    let stateDirAbs = null;
    try { stateDirAbs = path.resolve(opts.stateDir || resolveProjectDirs(rootAbs).stateDir); } catch (_) { stateDirAbs = null; }
    const snapshotAbs = new Set(plan.snapshotPaths.map((p) => path.resolve(rootAbs, normalizeRel(String(p)))));
    for (const entry of fresh.entries || []) {
      const abs = path.resolve(rootAbs, entry.path);
      if (snapshotAbs.has(abs)) continue;
      if (!isInPlanScope(entry.path)) continue;
      if (stateDirAbs) {
        const relState = relPosix(stateDirAbs, abs);
        if (relState === 'cleanup-plans' || relState.startsWith('cleanup-plans/')) continue;
      }
      throw new Error(`refused: fresh re-scan found entry ${entry.path} (${entry.category}) that is not in cleanup plan "${planId}"; the planned entry hash ${expectedHash} is stale against the re-scan, write a new plan and confirm it again; nothing deleted`);
    }
  }

  const results = [];
  for (const target of validated) {
    if (target.skipped) {
      results.push({ path: target.displayPath, status: 'skipped', reason: 'already deleted; skipped' });
      continue;
    }
    try {
      if (target.isWorktree) {
        const res = runGit(rootAbs, ['worktree', 'remove', '--force', target.abs]);
        if (!res.ok) {
          const prune = runGit(rootAbs, ['worktree', 'prune', '--expire', 'now']);
          if (!prune.ok) throw new Error(`${(res.stderr || res.stdout || '').trim()} ${(prune.stderr || '').trim()}`.trim());
          if (pathExists(target.abs) && isInside(rootAbs, target.abs)) {
            fs.rmSync(target.abs, { recursive: true, force: true });
          }
          const stillListed = findEntry(parseWorktreeList(rootAbs), rootAbs, target.displayPath);
          if (stillListed) throw new Error('worktree entry still listed after prune');
        }
        results.push({ path: target.displayPath, status: 'deleted', reason: 'removed through plan-bound worktree apply' });
      } else {
        if (!pathExists(target.abs)) {
          results.push({ path: target.displayPath, status: 'skipped', reason: 'already deleted; skipped' });
          continue;
        }
        fs.rmSync(target.abs, { recursive: true, force: true });
        results.push({ path: target.displayPath, status: 'deleted', reason: 'deleted through confirmed cleanup plan' });
      }
    } catch (err) {
      results.push({ path: target.displayPath, status: 'failed', reason: String(err && err.message || err) });
    }
  }
  const failed = results.filter((r) => r.status === 'failed');
  return {
    planId,
    hash: expectedHash,
    ok: failed.length === 0,
    deleted: results.filter((r) => r.status === 'deleted').map((r) => r.path),
    skipped: results.filter((r) => r.status === 'skipped').map((r) => r.path),
    failed: failed.map((r) => r.path),
    results
  };
}

module.exports = {
  CATEGORIES,
  scanProject,
  classifyEntry,
  classifyWorktree,
  writePlan,
  applyPlan,
  buildPlan,
  loadPlan,
  computePlanHash,
  isProtectedBranch,
  listMergedBranches,
  resolveBranchTarget,
  currentBranch,
  resolveProjectDirs,
  parseGitStatus,
  parseWorktreeList,
  parseRegistry,
  runGit,
  isInside,
  normalizeRel,
  riskForCategory
};
