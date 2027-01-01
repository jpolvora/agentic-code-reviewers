#!/usr/bin/env node
'use strict';

// Thin CLI over cleanup_core.cjs (00531): scan, plan-gated clean, named
// stash/restore, merged-branch listing/deletion, and worktree listing
// with plan-bound removal. All cleanup deletions route through the
// core applyPlan implementation.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./cleanup_core.cjs');

function parseArgs(argv) {
  const opts = {
    root: process.cwd(), json: false, yes: false, plan: null, paths: [],
    branches: [], worktrees: [], positional: [], subcommand: null,
    writePlan: false, includeUntracked: false, drop: false, apply: false,
    stashRef: null, help: false
  };
  const needValue = (flag, i) => {
    if (argv[i + 1] === undefined) throw new Error(`missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!opts.subcommand && !arg.startsWith('-')) {
      opts.subcommand = arg;
    } else if (!arg.startsWith('-')) {
      opts.positional.push(arg);
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--yes') {
      opts.yes = true;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--drop') {
      opts.drop = true;
    } else if (arg === '--write-plan') {
      opts.writePlan = true;
    } else if (arg === '--include-untracked') {
      opts.includeUntracked = true;
    } else if (arg === '--root') {
      opts.root = needValue(arg, i); i += 1;
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--plan') {
      opts.plan = needValue(arg, i); i += 1;
    } else if (arg.startsWith('--plan=')) {
      opts.plan = arg.slice('--plan='.length);
    } else if (arg === '--path') {
      opts.paths.push(needValue(arg, i)); i += 1;
    } else if (arg.startsWith('--path=')) {
      opts.paths.push(arg.slice('--path='.length));
    } else if (arg === '--worktree') {
      opts.worktrees.push(needValue(arg, i)); i += 1;
    } else if (arg.startsWith('--worktree=')) {
      opts.worktrees.push(arg.slice('--worktree='.length));
    } else if (arg === '--branch') {
      opts.branches.push(needValue(arg, i)); i += 1;
    } else if (arg.startsWith('--branch=')) {
      opts.branches.push(arg.slice('--branch='.length));
    } else if (arg === '--stash') {
      opts.stashRef = needValue(arg, i); i += 1;
    } else if (arg.startsWith('--stash=')) {
      opts.stashRef = arg.slice('--stash='.length);
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log('Usage: node sdw_cleanup.cjs <scan|clean|stash|restore|branches|worktrees> [--root <path>] [--json] [--plan <id> --yes] [--path <path>] [--branch <name>] [--stash <ref>] [--drop] [--include-untracked] [--apply]');
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function printHuman(data) {
  for (const category of ['needs-commit', 'disposable', 'keep', 'warn']) {
    const rows = data.entries.filter((e) => e.category === category);
    console.log(`${category} (${rows.length}):`);
    for (const row of rows) {
      console.log(`  ${row.path} - ${row.reason} [${row.action}]`);
    }
  }
}

function findByPath(entries, rootAbs, target) {
  const abs = path.resolve(rootAbs, core.normalizeRel(target));
  return (entries || []).find((e) => path.resolve(rootAbs, core.normalizeRel(e.path)) === abs) || null;
}

function printApplyResult(result, opts, verb) {
  if (opts.json) {
    console.log(JSON.stringify({
      planId: result.planId, deleted: result.deleted,
      skipped: result.skipped, failed: result.failed, results: result.results
    }, null, 2));
    return;
  }
  for (const row of result.results) {
    console.log(`${row.status} ${row.path} - ${row.reason}`);
  }
  console.log(`${verb} complete: ${result.deleted.length} deleted, ${result.skipped.length} skipped`);
}

function scanOrFail(rootAbs) {
  try {
    return core.scanProject(rootAbs);
  } catch (err) {
    fail(err.message);
    return null;
  }
}

function dirsOrFail(rootAbs) {
  try {
    return core.resolveProjectDirs(rootAbs);
  } catch (err) {
    fail(err.message);
    return null;
  }
}

function cmdScan(opts) {
  const data = scanOrFail(path.resolve(opts.root || process.cwd()));
  if (opts.json) console.log(JSON.stringify(data, null, 2));
  else printHuman(data);
}

function cmdClean(opts) {
  const rootAbs = path.resolve(opts.root || process.cwd());
  if (opts.yes && !opts.plan) {
    fail('refused: clean --yes requires a confirmed --plan <id>; nothing deleted');
  }
  const data = scanOrFail(rootAbs);
  const dirs = dirsOrFail(rootAbs);
  if (opts.paths.length > 0 && (!opts.yes || !opts.plan)) {
    fail(`refused: ${core.normalizeRel(opts.paths[0])} needs a confirmed --plan <id> --yes before any deletion; nothing deleted`);
  }
  if (opts.plan && opts.yes) {
    if (opts.paths.length > 0) {
      for (const targetRaw of opts.paths) {
        const target = core.normalizeRel(targetRaw);
        const entry = findByPath(data.entries, rootAbs, target);
        if (!entry || entry.category !== 'disposable') {
          const found = entry ? `${entry.category} (${entry.reason})` : 'no classification';
          fail(`refused: ${target} is ${found}; clean --path deletes only disposable entries and tracked modifications stay byte-identical`);
        }
      }
    }
    let plan;
    try {
      plan = core.loadPlan(dirs.stateDir, opts.plan);
    } catch (err) {
      fail(err.message);
    }
    if (!plan) {
      fail(`refused: cleanup plan "${opts.plan}" not found under stateDir/cleanup-plans/; nothing deleted`);
    }
    let result;
    try {
      result = core.applyPlan(plan, { yes: true, planId: opts.plan }, {
        root: rootAbs, stateDir: dirs.stateDir, paths: opts.paths, scan: data
      });
    } catch (err) {
      fail(err.message);
    }
    printApplyResult(result, opts, 'clean apply');
    if (!result.ok) {
      fail(`refused: clean apply failed for ${result.failed.join(', ')}; see per-entry results above`);
    }
    return;
  }
  if (opts.writePlan || opts.plan) {
    let plan;
    try {
      plan = core.writePlan(core.buildPlan(data, opts.plan || undefined), dirs.stateDir);
    } catch (err) {
      fail(err.message);
    }
    if (opts.json) {
      console.log(JSON.stringify({
        planId: plan.planId, id: plan.id, hash: plan.hash, scope: plan.scope,
        confirmation: plan.confirmation, entries: data.entries,
        disposablePaths: plan.disposablePaths, plan
      }, null, 2));
    } else {
      printHuman(data);
      console.log(`cleanup plan ${plan.planId} written under stateDir/cleanup-plans/; confirm with: clean --plan ${plan.planId} --yes`);
      console.log('dry-run: nothing deleted');
    }
    return;
  }
  if (opts.json) console.log(JSON.stringify(data, null, 2));
  else {
    printHuman(data);
    console.log('dry-run: nothing deleted');
  }
}

function stashListLines(rootAbs) {
  const res = core.runGit(rootAbs, ['stash', 'list']);
  return res.ok ? res.stdout.split(/\r?\n/).filter((line) => line.trim()) : [];
}

function cmdStash(opts) {
  const rootAbs = path.resolve(opts.root || process.cwd());
  const seen = new Set();
  const paths = [];
  for (const raw of [...opts.paths, ...opts.positional]) {
    const p = core.normalizeRel(String(raw).replace(/\/$/, ''));
    if (p && !seen.has(p)) { seen.add(p); paths.push(p); }
  }
  if (paths.length === 0) {
    fail('refused: stash requires --path <tracked-path> naming the tracked paths to stash; nothing stashed');
  }
  for (const p of paths) {
    if (!core.isInside(rootAbs, path.resolve(rootAbs, p))) {
      fail(`refused: ${p} resolves outside the project root; nothing stashed`);
    }
  }
  let statusEntries;
  try {
    statusEntries = core.parseGitStatus(rootAbs);
  } catch (err) {
    fail(err.message);
  }
  const byPath = new Map(statusEntries.map((e) => [core.normalizeRel(e.path), e]));
  const untracked = paths.filter((p) => byPath.get(p) && byPath.get(p).code === '??');
  const trackedChanged = paths.filter((p) => byPath.get(p) && byPath.get(p).code !== '??');
  if (trackedChanged.length === 0 && untracked.length === 0) {
    fail(`refused: ${paths.join(', ')} have no local changes to stash; nothing stashed`);
  }
  if (trackedChanged.length === 0 && untracked.length > 0 && !opts.includeUntracked) {
    fail(`refused: ${untracked.join(', ')} are untracked only; stash refuses untracked-only path lists unless --include-untracked is passed explicitly; nothing stashed`);
  }
  if (opts.includeUntracked) {
    console.log(`warning: --include-untracked stashes untracked path(s): ${[...untracked, ...paths.filter((p) => !byPath.get(p))].join(', ') || '(none untracked)'}; untracked files are included in the named sdw-cleanup stash`);
  }
  const before = stashListLines(rootAbs).length;
  const args = ['stash', 'push', '-m', 'sdw-cleanup'];
  if (opts.includeUntracked) args.push('--include-untracked');
  args.push('--', ...paths);
  const res = core.runGit(rootAbs, args);
  if (!res.ok) {
    fail(`refused: stash failed for ${paths.join(', ')}: ${(res.stderr || res.stdout || '').trim()}`);
  }
  const after = stashListLines(rootAbs).length;
  if (after <= before) {
    fail(`refused: stash created no entry for ${paths.join(', ')} (no local changes to save); nothing stashed`);
  }
  if (opts.json) {
    console.log(JSON.stringify({ stashRef: 'stash@{0}', message: 'sdw-cleanup', paths }, null, 2));
  } else {
    console.log(`stashed ${paths.join(', ')} as sdw-cleanup (stash@{0})`);
  }
}

function backupStashPaths(rootAbs, files, backupDir) {
  const records = [];
  for (const raw of files) {
    const rel = core.normalizeRel(raw);
    const abs = path.resolve(rootAbs, rel);
    let st = null;
    try { st = fs.lstatSync(abs); } catch (_) { st = null; }
    const rec = {
      rel, abs, exists: Boolean(st),
      isSymlink: Boolean(st && st.isSymbolicLink()), linkTarget: null,
      isDirectory: Boolean(st && st.isDirectory()), backupFile: null
    };
    if (rec.isSymlink) {
      try { rec.linkTarget = fs.readlinkSync(abs); } catch (_) { rec.linkTarget = null; }
    } else if (rec.isDirectory) {
      rec.backupFile = path.join(backupDir, String(records.length));
      fs.cpSync(abs, rec.backupFile, { recursive: true });
    } else if (st && st.isFile()) {
      rec.backupFile = path.join(backupDir, String(records.length));
      fs.copyFileSync(abs, rec.backupFile);
    }
    records.push(rec);
  }
  return records;
}

function rollbackRestore(rootAbs, records) {
  const gitDirRes = core.runGit(rootAbs, ['rev-parse', '--git-dir']);
  const gitDirRaw = (gitDirRes.stdout || '').trim();
  if (gitDirRaw) {
    const gitDirAbs = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(rootAbs, gitDirRaw);
    if (fs.existsSync(path.join(gitDirAbs, 'MERGE_HEAD'))) {
      core.runGit(rootAbs, ['merge', '--abort']);
    }
  }
  for (const rec of records) {
    const inHead = core.runGit(rootAbs, ['rev-parse', '--verify', '--quiet', `HEAD:${rec.rel}`]).ok;
    if (inHead) {
      core.runGit(rootAbs, ['restore', '--source=HEAD', '--staged', '--worktree', '--', rec.rel]);
    } else {
      core.runGit(rootAbs, ['rm', '-r', '--cached', '--ignore-unmatch', '-f', '--', rec.rel]);
    }
    try {
      if (!rec.exists) {
        fs.rmSync(rec.abs, { recursive: true, force: true });
      } else if (rec.isSymlink && rec.linkTarget !== null) {
        fs.rmSync(rec.abs, { force: true });
        fs.mkdirSync(path.dirname(rec.abs), { recursive: true });
        fs.symlinkSync(rec.linkTarget, rec.abs);
      } else if (rec.isDirectory && rec.backupFile) {
        fs.rmSync(rec.abs, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(rec.abs), { recursive: true });
        fs.cpSync(rec.backupFile, rec.abs, { recursive: true });
      } else if (rec.backupFile) {
        fs.mkdirSync(path.dirname(rec.abs), { recursive: true });
        fs.copyFileSync(rec.backupFile, rec.abs);
      }
    } catch (_) {}
  }
}

function cmdRestore(opts) {
  const rootAbs = path.resolve(opts.root || process.cwd());
  const refInput = opts.stashRef || opts.positional[0] || null;
  if (!refInput) {
    fail('refused: restore requires --stash <ref> naming the stash to apply; nothing restored');
  }
  const verify = (r) => core.runGit(rootAbs, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]);
  let ref = refInput;
  if (!verify(ref).ok) {
    const found = stashListLines(rootAbs)
      .map((line) => line.match(/^(stash@\{\d+\}):\s*(.*)$/))
      .filter(Boolean)
      .find((m) => m[2].includes(refInput));
    if (!found) {
      fail(`refused: stash ${refInput} not found; nothing restored`);
    }
    ref = found[1];
  }
  const stashCommit = verify(ref).stdout.trim() || ref;
  const showRes = core.runGit(rootAbs, ['stash', 'show', '--name-only', ref]);
  const stashFiles = showRes.ok ? showRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdw-cleanup-restore-'));
  const cleanupBackup = () => { try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch (_) {} };
  let records = [];
  try {
    records = backupStashPaths(rootAbs, stashFiles, backupDir);
    let alreadyApplied = false;
    const parentsRes = core.runGit(rootAbs, ['rev-list', '--parents', '-n', '1', stashCommit]);
    const parents = parentsRes.ok ? parentsRes.stdout.trim().split(/\s+/).filter(Boolean) : [];
    const hasUntrackedParent = parents.length > 3;
    if (!hasUntrackedParent && parents.length >= 2) {
      const baseRes = core.runGit(rootAbs, ['rev-parse', `${stashCommit}^1`]);
      if (baseRes.ok) {
        const createRes = core.runGit(rootAbs, ['stash', 'create']);
        const ours = (createRes.stdout || '').trim() || 'HEAD';
        const mt = core.runGit(rootAbs, ['merge-tree', '--write-tree', '--name-only', `--merge-base=${baseRes.stdout.trim()}`, ours, stashCommit]);
        if (mt.status === 1) {
          throw new Error(`refused: restore of ${ref} conflicts with the working tree; stash entry intact and nothing applied (sdw-cleanup stash ${ref})`);
        }
        if (mt.status === 0) {
          const resultTree = (mt.stdout || '').split(/\r?\n/)[0].trim();
          const oursTreeRes = core.runGit(rootAbs, ['rev-parse', `${ours}^{tree}`]);
          if (resultTree && oursTreeRes.ok && resultTree === oursTreeRes.stdout.trim()) {
            alreadyApplied = true;
          }
        }
      }
    }
    if (!alreadyApplied) {
      const applyRes = core.runGit(rootAbs, ['stash', 'apply', ref]);
      if (!applyRes.ok) {
        rollbackRestore(rootAbs, records);
        throw new Error(`refused: restore of ${ref} failed to apply cleanly (conflict); stash entry intact and working tree restored (sdw-cleanup stash ${ref}): ${(applyRes.stderr || applyRes.stdout || '').trim()}`);
      }
    }
    let dropped = false;
    if (opts.drop) {
      const dropRes = core.runGit(rootAbs, ['stash', 'drop', ref]);
      if (!dropRes.ok) {
        throw new Error(`restore applied ${ref} successfully but drop failed: ${(dropRes.stderr || '').trim()}; stash entry intact (apply succeeded, drop failed)`);
      }
      dropped = true;
    }
    cleanupBackup();
    if (opts.json) {
      console.log(JSON.stringify({ restored: ref, stashRef: ref, alreadyApplied, dropped, files: stashFiles }, null, 2));
    } else {
      console.log(`restored ${ref}${alreadyApplied ? ' (already applied)' : ''}${dropped ? ' and dropped stash entry' : ' (stash kept; pass --drop to drop after a successful apply)'}`);
    }
  } catch (err) {
    cleanupBackup();
    fail(err.message);
  }
}

function branchPlanEntries(names, listing) {
  const byName = new Map((listing.branches || []).map((row) => [row.path, row]));
  return names.map((name) => {
    const row = byName.get(name);
    return {
      path: name,
      category: 'disposable',
      reason: row ? row.reason : `local branch is fully merged into ${listing.targetBranch}`,
      evidence: row ? row.evidence : `git branch --merged ${listing.targetBranch} lists ${name}; local branch merge state`,
      action: row ? (row.action || row.proposedAction) : 'delete after confirmed branches --apply',
      proposedAction: row ? (row.action || row.proposedAction) : 'delete after confirmed branches --apply',
      risk: row ? row.risk : core.riskForCategory('disposable')
    };
  });
}

function writeBranchPlan(dirs, entries, planId, scopeExtra) {
  const scope = { root: '.', kind: 'branches', branches: entries.map((e) => e.path), ...(scopeExtra || {}) };
  return core.writePlan(core.buildPlan({ entries }, planId || undefined, scope), dirs.stateDir);
}

function cmdBranches(opts) {
  const rootAbs = path.resolve(opts.root || process.cwd());
  const dirs = dirsOrFail(rootAbs);
  let listing;
  try {
    listing = core.listMergedBranches(rootAbs, dirs);
  } catch (err) {
    fail(err.message);
  }
  if (!opts.apply) {
    // A bare listing writes nothing; --plan/--write-plan persists the branch
    // plan artifact first so a later --apply --plan <id> --yes is bound to it.
    let plan = null;
    if (opts.plan || opts.writePlan) {
      const listedNames = (listing.branches || []).map((row) => row.path);
      try {
        plan = writeBranchPlan(dirs, branchPlanEntries(listedNames, listing), opts.plan || undefined);
      } catch (err) {
        fail(err.message);
      }
    }
    if (opts.json) {
      const out = {
        targetBranch: listing.targetBranch, currentBranch: listing.currentBranch,
        branches: listing.branches, entries: listing.branches
      };
      if (plan) { out.planId = plan.planId; out.hash = plan.hash; out.entryHash = plan.entryHash; }
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const row of listing.branches) {
        console.log(`${row.path} - ${row.reason} [${row.action}]`);
      }
      if (listing.branches.length === 0) console.log(`no merged local branches into ${listing.targetBranch || '(unresolved)'}`);
      if (plan) console.log(`cleanup plan ${plan.planId} written under stateDir/cleanup-plans/; confirm with: branches --apply --branch <name> --plan ${plan.planId} --yes`);
    }
    return;
  }
  const names = [...new Set([...opts.branches, ...opts.positional].map((n) => String(n).trim()).filter(Boolean))];
  if (names.length === 0) {
    fail('refused: branches --apply requires explicitly named branch(es) via --branch <name>; nothing deleted');
  }
  const refs = {
    currentBranch: listing.currentBranch, workBranch: dirs.workBranch,
    integrationBranch: dirs.integrationBranch, targetBranch: listing.targetBranch
  };
  const checkedOut = new Set(
    core.parseWorktreeList(rootAbs)
      .map((w) => w.branch)
      .filter(Boolean)
      .map((b) => String(b).replace(/^refs\/heads\//, ''))
  );
  const problems = [];
  for (const name of names) {
    // A protected or unmerged name is refused individually, by name.
    const exists = core.runGit(rootAbs, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]).ok;
    if (!exists) { problems.push(`${name} does not exist as a local branch`); continue; }
    if (core.isProtectedBranch(name, refs)) { problems.push(`${name} is a protected branch`); continue; }
    if (checkedOut.has(name)) { problems.push(`${name} is checked out in a worktree`); continue; }
    if (!listing.mergedNames.includes(name)) {
      problems.push(`${name} is not fully merged into ${listing.targetBranch}`);
    }
  }
  if (problems.length > 0) {
    fail(`refused: branches --apply refuses ${problems.join('; ')}; nothing deleted`);
  }
  // Plan gate (AC14): the branch-deletion plan artifact is written before
  // any mutation. A supplied --plan <id> --yes binds deletion to that exact
  // artifact (hash-checked, entries must still name the requested branches);
  // otherwise --apply itself writes the plan for the named branches first.
  const planEntries = branchPlanEntries(names, listing);
  let plan = null;
  if (opts.plan && opts.yes) {
    let existing = null;
    try {
      existing = core.loadPlan(dirs.stateDir, opts.plan);
    } catch (err) {
      fail(err.message);
    }
    if (!existing) {
      fail(`refused: cleanup plan "${opts.plan}" not found under stateDir/cleanup-plans/; nothing deleted`);
    }
    if (existing) {
      const expectedHash = core.computePlanHash(existing.entries || []);
      const declaredHash = existing.hash || existing.entryHash || existing.planHash || null;
      if (declaredHash && declaredHash !== expectedHash) {
        fail(`refused: cleanup plan "${opts.plan}" hash mismatch (stale plan hash ${declaredHash} != entry hash ${expectedHash}); write a new plan and confirm it again; nothing deleted`);
      }
      const plannedNames = (existing.entries || [])
        .filter((e) => e && e.category === 'disposable' && typeof e.path === 'string')
        .map((e) => core.normalizeRel(e.path));
      const missing = names.filter((name) => !plannedNames.includes(core.normalizeRel(name)));
      if (missing.length > 0) {
        fail(`refused: cleanup plan "${opts.plan}" does not list ${missing.join(', ')}; the plan hash ${expectedHash} is stale against the fresh branch scan, write a new plan and confirm it again; nothing deleted`);
      }
      plan = existing;
    }
  }
  if (!plan) {
    try {
      plan = writeBranchPlan(dirs, planEntries, opts.plan || undefined);
    } catch (err) {
      fail(err.message);
    }
  }
  if (!opts.json) {
    console.log(`cleanup plan ${plan.planId} written under stateDir/cleanup-plans/ before branch deletion`);
  }
  const deleted = [];
  for (const name of names) {
    const res = core.runGit(rootAbs, ['branch', '-d', name]);
    if (!res.ok) {
      fail(`refused: deleting branch ${name} failed: ${(res.stderr || res.stdout || '').trim()}; already deleted: ${deleted.join(', ') || '(none)'}`);
    }
    deleted.push(name);
  }
  if (opts.json) {
    console.log(JSON.stringify({
      targetBranch: listing.targetBranch, deleted,
      planId: plan.planId, hash: plan.hash || plan.entryHash, entryHash: plan.entryHash || plan.hash
    }, null, 2));
  } else {
    for (const name of deleted) console.log(`deleted branch ${name}`);
  }
}

function cmdWorktrees(opts) {
  const rootAbs = path.resolve(opts.root || process.cwd());
  const data = scanOrFail(rootAbs);
  if (!opts.apply) {
    if (opts.json) {
      console.log(JSON.stringify({ worktrees: data.worktrees, entries: data.worktrees }, null, 2));
    } else {
      for (const row of data.worktrees) {
        console.log(`${row.path} ${row.category} - ${row.reason} [${row.action}]`);
      }
      if (data.worktrees.length === 0) console.log('no worktree subtrees inventoried');
    }
    return;
  }
  if (!opts.plan || !opts.yes) {
    fail('refused: worktrees --apply requires a confirmed --plan <id> --yes; nothing removed');
  }
  const dirs = dirsOrFail(rootAbs);
  let plan;
  try {
    plan = core.loadPlan(dirs.stateDir, opts.plan);
  } catch (err) {
    fail(err.message);
  }
  if (!plan) {
    fail(`refused: cleanup plan "${opts.plan}" not found under stateDir/cleanup-plans/; nothing removed`);
  }
  let result;
  try {
    result = core.applyPlan(plan, { yes: true, planId: opts.plan }, {
      root: rootAbs, stateDir: dirs.stateDir,
      paths: [...opts.paths, ...opts.worktrees, ...opts.positional],
      kind: 'worktrees', scan: data
    });
  } catch (err) {
    fail(err.message);
  }
  printApplyResult(result, opts, 'worktree apply');
  if (!result.ok) {
    fail(`refused: worktree apply failed for ${result.failed.join(', ')}; see per-entry results above`);
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    printUsage();
    process.exit(1);
  }
  if (opts.help || !opts.subcommand) {
    printUsage();
    process.exit(opts.help ? 0 : 1);
  }
  if (opts.subcommand === 'scan') cmdScan(opts);
  else if (opts.subcommand === 'clean') cmdClean(opts);
  else if (opts.subcommand === 'stash') cmdStash(opts);
  else if (opts.subcommand === 'restore') cmdRestore(opts);
  else if (opts.subcommand === 'branches') cmdBranches(opts);
  else if (opts.subcommand === 'worktrees') cmdWorktrees(opts);
  else fail(`unknown subcommand: ${opts.subcommand} (expected scan, clean, stash, restore, branches, or worktrees)`);
}

main();
