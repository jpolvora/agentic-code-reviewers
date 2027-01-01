#!/usr/bin/env node
'use strict';

// Per-role CLI dispatcher (spec 00411): executes one role dispatch envelope
// per invocation against the role's configured agent CLI, reusing
// harness_adapters.cjs command shapes and a sanitized child environment.
// Node.js built-ins only; no shell interpolation of prompt content.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const harnessAdapters = require('./harness_adapters.cjs');
const runnerRegistry = require('./runners/registry.cjs');

const LLM_ROLES = ['implement', 'test', 'judge', 'reviewer', 'fixer', 'ship', 'retro', 'refine'];
const DEFAULT_TIMEOUT_MS = 1800000;
const PREFLIGHT_PROBE_TIMEOUT_MS = 15000;
const RUNNER_DEFAULTS = {
  pollIntervalMs: 5000,
  idleTimeoutMs: 300000,
  completionGraceMs: 15000,
  killGraceMs: 5000,
  maxRetries: 1,
  advisorySkipRoles: ['retro']
};
let dispatchCounter = 0;

const MANDATORY_PIPELINE_ROLES = ['implement', 'test', 'judge', 'reviewer', 'fixer', 'ship'];
const FATAL_NON_RETRYABLE_PATTERN = /(?:\b401\b[^\n]*\bunauthori[sz]ed\b|\bunauthori[sz]ed\b|\binvalid api key\b|\bapi key\b[^\n]*\b(?:invalid|expired|missing)\b|\bauthentication failed\b|\bunauthenticated\b|\bauth(?:entication)? error\b|\binsufficient_quota\b|\bquota exceeded\b|\bquota_exceeded\b|\bexceeded\b[^\n]*\bquota\b|\busage limit (?:exceeded|reached)\b|\bresource_exhausted\b|\b403\b[^\n]*\b(?:forbidden|permission denied)\b)/i;

function isFatalNonRetryableOutput(text) {
  if (text === undefined || text === null || text === '') return false;
  return FATAL_NON_RETRYABLE_PATTERN.test(String(text));
}

const TASK_ROLE_TO_LLM_ROLE = {
  implementation: 'implement', implement: 'implement', implementation_worker: 'implement',
  test_author: 'test', test: 'test',
  conformance_judge: 'judge', judge: 'judge',
  code_reviewer: 'reviewer', reviewer: 'reviewer',
  review_fixer: 'fixer', fixer: 'fixer',
  ship: 'ship', retro: 'retro', refine: 'refine', refiner: 'refine'
};

function taskRoleToLlmRole(role) {
  if (!role || typeof role !== 'string') return null;
  const normalized = role.trim().toLowerCase();
  return TASK_ROLE_TO_LLM_ROLE[normalized] || null;
}

function normalizeAgent(agent) {
  if (typeof agent !== 'string' || !agent.trim()) return null;
  const trimmed = agent.trim().toLowerCase();
  try {
    return runnerRegistry.createRunner(trimmed, {}).descriptor.id;
  } catch (_) {
    return trimmed;
  }
}

function agentBinaryFor(agent) {
  const canonical = normalizeAgent(agent);
  if (!canonical) return null;
  try {
    return runnerRegistry.createRunner(canonical, {}).descriptor.binary || null;
  } catch (_) {
    return null;
  }
}

function buildAgentBinariesMap() {
  const map = {};
  for (const RunnerClass of runnerRegistry.RUNNER_REGISTRY) {
    const descriptor = RunnerClass.descriptor || {};
    if (!descriptor.binary) continue;
    map[descriptor.id] = descriptor.binary;
    for (const alias of descriptor.aliases || []) map[alias] = descriptor.binary;
    for (const configId of descriptor.configAgentIds || []) map[configId] = descriptor.binary;
  }
  return map;
}

function isExecutableFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    return (stat.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

function findBinaryOnPath(binary, env) {
  if (!binary || typeof binary !== 'string') return null;
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  if (binary.includes('/') || binary.includes('\\')) {
    const candidate = path.resolve(binary);
    return isExecutableFile(candidate) ? candidate : null;
  }
  const pathValue = effectiveEnv.PATH || effectiveEnv.Path || '';
  for (const dir of String(pathValue).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function sanitizedEnv(env, agent) {
  const source = env && typeof env === 'object' ? env : process.env;
  const canonical = normalizeAgent(agent);
  if (canonical) {
    try {
      return runnerRegistry.createRunner(canonical, {}).sanitizeEnv(source);
    } catch (_) {}
  }
  return runnerRegistry.createRunner('generic', {}).sanitizeEnv(source);
}

function loadConfigAtRoot(root) {
  const resolvedRoot = root ? path.resolve(root) : process.cwd();
  const configFile = path.join(resolvedRoot, '.sdw', 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function expandRootTokens(value, root) {
  return String(value).replace(/\{projectRoot\}/g, root);
}

function resolveRunnerConfig(options = {}, config = {}, root = process.cwd()) {
  const fromConfig = (config && typeof config.runner === 'object' && config.runner) ? config.runner : {};
  const fromOptions = (options.runner && typeof options.runner === 'object') ? options.runner : {};
  const pick = (key) => {
    if (options[key] !== undefined) return options[key];
    if (fromOptions[key] !== undefined) return fromOptions[key];
    return fromConfig[key];
  };
  const maxRetriesRaw = pick('maxRetries') !== undefined ? pick('maxRetries') : options['max-retries'];
  const maxRetriesNum = Number(maxRetriesRaw);
  const advisoryRaw = pick('advisorySkipRoles');
  return {
    pollIntervalMs: Math.ceil(positiveNumber(pick('pollIntervalMs'), RUNNER_DEFAULTS.pollIntervalMs)),
    idleTimeoutMs: Math.ceil(positiveNumber(pick('idleTimeoutMs'), RUNNER_DEFAULTS.idleTimeoutMs)),
    completionGraceMs: Math.ceil(positiveNumber(pick('completionGraceMs'), RUNNER_DEFAULTS.completionGraceMs)),
    killGraceMs: Math.ceil(positiveNumber(pick('killGraceMs'), RUNNER_DEFAULTS.killGraceMs)),
    maxRetries: Number.isInteger(maxRetriesNum) && maxRetriesNum >= 0 ? maxRetriesNum : RUNNER_DEFAULTS.maxRetries,
    advisorySkipRoles: Array.isArray(advisoryRaw)
      ? advisoryRaw.map((r) => String(r).trim()).filter(Boolean)
      : [...RUNNER_DEFAULTS.advisorySkipRoles]
  };
}

function resolveStateDir(options = {}, config = {}, root = process.cwd()) {
  const raw = options.stateDir || options['state-dir'] || (config && config.stateDir) || path.join(root, '.sdw', 'state');
  const expanded = expandRootTokens(raw, root);
  return path.resolve(root, expanded);
}

function isValidContractOutput(raw) {
  if (raw === undefined || raw === null) return false;
  const text = String(raw).trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (parsed && typeof parsed === 'object') return Object.keys(parsed).length > 0;
    return false;
  } catch (_) {
    return false;
  }
}

function readArtifactState(file) {
  if (!file) return { exists: false, valid: false, signature: null };
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return { exists: stat.isFile(), valid: false, signature: `${stat.mtimeMs}:${stat.size}` };
    const raw = fs.readFileSync(file, 'utf8');
    const signature = crypto.createHash('sha1').update(`${stat.mtimeMs}:${stat.size}:${raw}`).digest('hex');
    return { exists: true, valid: isValidContractOutput(raw), signature };
  } catch (_) {
    return { exists: false, valid: false, signature: null };
  }
}

const SNAPSHOT_SKIP_DIRS = new Set(['.git', 'node_modules']);

function snapshotWatchedFiles(rootDir, excludeDir) {
  const out = {};
  const resolvedRoot = path.resolve(rootDir);
  const resolvedExclude = excludeDir ? path.resolve(excludeDir) : null;
  let count = 0;
  const stack = [resolvedRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (count > 10000) break;
      const full = path.join(dir, entry.name);
      if (resolvedExclude && (full === resolvedExclude || full.startsWith(`${resolvedExclude}${path.sep}`))) continue;
      if (entry.isDirectory()) {
        if (SNAPSHOT_SKIP_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(full);
          out[path.relative(resolvedRoot, full)] = `${stat.mtimeMs}:${stat.size}`;
          count += 1;
        } catch (_) {}
      }
    }
    if (count > 10000) break;
  }
  return out;
}

function snapshotsEqual(a, b) {
  const aKeys = Object.keys(a || {});
  const bKeys = Object.keys(b || {});
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => b[k] === a[k]);
}

function changedPathsBetween(baseline, current) {
  const keys = new Set([...Object.keys(baseline || {}), ...Object.keys(current || {})]);
  return [...keys].filter((k) => !baseline || !current || baseline[k] !== current[k]).sort();
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessGroupAlive(pgid) {
  if (!pgid || !Number.isInteger(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function signalProcessGroup(pgid, pid, signal) {
  if (process.platform !== 'win32' && Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid) {
    try {
      process.kill(-pgid, signal);
      return true;
    } catch (err) {
      if (err.code === 'ESRCH') return false;
    }
  }
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, signal); return true; } catch (_) { return false; }
  }
  return false;
}

async function reapProcessGroup(pgidOrOptions, killGraceMsOrOptions, maybeChild) {
  let pgid;
  let pid;
  let killGraceMs = RUNNER_DEFAULTS.killGraceMs;
  let child = maybeChild || null;
  if (pgidOrOptions && typeof pgidOrOptions === 'object' && !Array.isArray(pgidOrOptions)) {
    pgid = pgidOrOptions.pgid;
    pid = pgidOrOptions.pid;
    child = pgidOrOptions.child || child;
    if (Number(pgidOrOptions.killGraceMs) > 0) killGraceMs = Number(pgidOrOptions.killGraceMs);
  } else {
    pgid = pgidOrOptions;
    pid = pgid;
  }
  if (killGraceMsOrOptions && typeof killGraceMsOrOptions === 'object') {
    if (Number(killGraceMsOrOptions.killGraceMs) > 0) killGraceMs = Number(killGraceMsOrOptions.killGraceMs);
    if (killGraceMsOrOptions.child) child = killGraceMsOrOptions.child;
    if (killGraceMsOrOptions.pid) pid = killGraceMsOrOptions.pid;
  } else if (Number(killGraceMsOrOptions) > 0) {
    killGraceMs = Number(killGraceMsOrOptions);
  }
  if (!Number.isInteger(pid) && child && Number.isInteger(child.pid)) pid = child.pid;
  if (!Number.isInteger(pgid)) pgid = pid;
  if (!signalProcessGroup(pgid, pid, 'SIGTERM') && child && typeof child.kill === 'function') {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  const deadline = Date.now() + killGraceMs;
  while (Date.now() < deadline) {
    if (process.platform !== 'win32') {
      if (!isProcessGroupAlive(pgid)) break;
    } else {
      let alive = false;
      if (Number.isInteger(pid)) { try { process.kill(pid, 0); alive = true; } catch (_) {} }
      if (!alive) break;
    }
    await sleepMs(10);
  }
  const groupStillAlive = process.platform !== 'win32' ? isProcessGroupAlive(pgid) : false;
  if (groupStillAlive) {
    signalProcessGroup(pgid, pid, 'SIGKILL');
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline) {
      if (!isProcessGroupAlive(pgid)) break;
      await sleepMs(10);
    }
  }
}

function classifyDispatchOutcome(outcome = {}, context = {}) {
  const kind = outcome.kind || outcome.failureClass || null;
  if (kind === 'completed') return { failureClass: null, recoveryAction: null, status: 'completed', ok: true };
  if (kind === 'completed_unterminated') {
    return { failureClass: 'completed_unterminated', recoveryAction: 'harvest_and_continue', status: 'completed_recovered', ok: true };
  }
  let failureClass = (kind && kind !== 'failed') ? kind : (outcome.failureClass || 'unexpected_exit_transient');
  if (failureClass === 'unexpected_exit_transient'
    && isFatalNonRetryableOutput(`${outcome.stderr || ''}\n${outcome.stdout || ''}\n${outcome.error || ''}`)) {
    failureClass = 'fatal_non_retryable';
  }
  const role = context.role || outcome.role || null;
  const llmRoleRaw = taskRoleToLlmRole(role) || role;
  const llmRole = llmRoleRaw ? String(llmRoleRaw).trim().toLowerCase() : null;
  const maxRetries = Number.isInteger(context.maxRetries) ? context.maxRetries : RUNNER_DEFAULTS.maxRetries;
  const attempt = Number.isInteger(context.attempt) ? context.attempt : 1;
  const advisoryRaw = Array.isArray(context.advisorySkipRoles) ? context.advisorySkipRoles : RUNNER_DEFAULTS.advisorySkipRoles;
  const advisory = advisoryRaw.map((entry) => {
    const normalized = String(entry).trim().toLowerCase();
    return taskRoleToLlmRole(normalized) || normalized;
  });
  if (failureClass === 'fatal_non_retryable') {
    return { failureClass, recoveryAction: 'stop', status: 'failed', ok: false };
  }
  if (failureClass === 'wall_timeout_partial_progress') {
    if (attempt <= maxRetries) {
      return { failureClass, recoveryAction: 'recontinue', status: 'failed', ok: false };
    }
    return { failureClass, recoveryAction: 'stop', status: 'failed', ok: false };
  }
  if (attempt <= maxRetries) {
    return { failureClass, recoveryAction: 'retry', status: 'failed', ok: false };
  }
  if (llmRole && !MANDATORY_PIPELINE_ROLES.includes(llmRole) && advisory.includes(llmRole)) {
    return { failureClass, recoveryAction: 'skip', status: 'skipped_stale', ok: true };
  }
  return { failureClass, recoveryAction: 'stop', status: 'failed', ok: false };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function isActiveRunnerRecord(record) {
  return Boolean(record && (record.status === 'running' || record.status === 'terminating'));
}

function runnerRecordDeadlineExceeded(record, nowMs = Date.now()) {
  if (!record) return false;
  const startedMs = Date.parse(record.startedAt || '');
  const timeoutMs = Number(record.timeoutMs);
  return Number.isFinite(startedMs) && Number.isFinite(timeoutMs) && timeoutMs > 0 && nowMs - startedMs >= timeoutMs;
}

// Spec 00515 INV5: legacy runner records written before the dispatch
// channel existed (no `dispatchChannel` field) read as `cli-runner` and
// keep the PID-based watchdog semantics below.
function normalizedDispatchChannel(record) {
  return record && record.dispatchChannel === 'host-subagent' ? 'host-subagent' : 'cli-runner';
}

function loadRunStatesById(stateDir) {
  const byId = new Map();
  let names = [];
  try {
    names = fs.readdirSync(stateDir).filter((name) => name.endsWith('.state.json'));
  } catch (_) {
    return byId;
  }
  for (const name of names) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      byId.set(String(parsed.runId || name.replace(/\.state\.json$/, '')), parsed);
    } catch (_) {}
  }
  return byId;
}

// Spec 00515 AC7: a host-subagent record is advanced past when its step
// is no longer the run's awaiting step (step status terminal, or the
// run's current step moved beyond the record's step).
function nativeRecordAdvanced(record, runState) {
  if (!record || !runState || typeof runState !== 'object') return false;
  const recordStep = Number(record.step);
  if (!Number.isFinite(recordStep)) return false;
  const steps = runState.steps && typeof runState.steps === 'object' && !Array.isArray(runState.steps)
    ? runState.steps
    : null;
  const stepEntry = steps ? steps[String(recordStep)] : null;
  const stepStatus = stepEntry && typeof stepEntry.status === 'string' ? stepEntry.status : null;
  if (stepStatus && !/await|pending|in_progress|dispatched|running/i.test(stepStatus)) return true;
  let currentStep = null;
  const rawCurrent = runState.step !== undefined && runState.step !== null
    ? Number(runState.step)
    : (typeof runState.currentStep === 'number' ? runState.currentStep : null);
  if (Number.isFinite(rawCurrent)) currentStep = rawCurrent;
  if (currentStep === null && steps) {
    const keys = Object.keys(steps).map((key) => Number(key)).filter((n) => Number.isFinite(n));
    if (keys.length > 0) currentStep = Math.max(...keys);
  }
  return currentStep !== null && recordStep < currentStep;
}

function runnerRecordStale(record, nowMs = Date.now(), runState = null) {
  if (!record) return false;
  if (normalizedDispatchChannel(record) === 'host-subagent') {
    // Spec 00515 AC7/INV4: host-subagent records never use PID liveness;
    // stale means timed out or left behind by an advanced step.
    if (record.status !== 'native_dispatched') return false;
    return runnerRecordDeadlineExceeded(record, nowMs) || nativeRecordAdvanced(record, runState);
  }
  if (!isActiveRunnerRecord(record)) return false;
  const pid = Number.isInteger(record.pid) ? record.pid : null;
  const dead = pid !== null && pid > 0 && !isPidAlive(pid);
  return dead || runnerRecordDeadlineExceeded(record, nowMs);
}

function normalizeRunnerLookup(input, maybeOptions = {}) {
  let opts = {};
  if (typeof input === 'string') {
    opts = { stateDir: input, ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}) };
  } else if (input && typeof input === 'object') {
    opts = { ...input, ...(maybeOptions && typeof maybeOptions === 'object' && !Array.isArray(maybeOptions) ? maybeOptions : {}) };
  } else if (maybeOptions && typeof maybeOptions === 'object') {
    opts = { ...maybeOptions };
  }
  const root = opts.root ? path.resolve(String(opts.root)) : process.cwd();
  const config = opts.config && typeof opts.config === 'object' && !Array.isArray(opts.config)
    ? opts.config
    : loadConfigAtRoot(root);
  const stateDir = resolveStateDir(opts, config, root);
  const runnerConfig = resolveRunnerConfig(opts, config, root);
  return { root, config, stateDir, runnerConfig, opts };
}

function listRunnerRecords(stateDir) {
  const runnerDir = path.join(stateDir, 'runner');
  const entries = [];
  const warnings = [];
  let names = [];
  try {
    names = fs.readdirSync(runnerDir).filter((name) => name.endsWith('.json')).sort();
  } catch (_) {
    return { runnerDir, entries, warnings };
  }
  for (const name of names) {
    const recordPath = path.join(runnerDir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('runner record must be a JSON object');
      entries.push({ fileName: name, recordPath, record: parsed });
    } catch (err) {
      warnings.push({ file: name, message: `Unable to parse runner record ${name}: ${err.message}` });
    }
  }
  return { runnerDir, entries, warnings };
}

function writeRunnerRecordFile(recordPath, record) {
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  const tmpPath = `${recordPath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, recordPath);
  } catch (_) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  }
}

// Keep dispatch IDs and derived runner record filenames strictly single-segment
// inside `{stateDir}/runner/` (no separators, traversal dots, or control chars).
function sanitizeDispatchId(value, fallback = 'dispatch') {
  const cleaned = String(value === undefined || value === null ? '' : value)
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned || fallback;
}

// Spec 00515 AC6/INV4: host-subagent dispatches write a lightweight
// record under `{stateDir}/runner/` with no pid/pgid and no watchdog
// semantics; the matching finish command closes it by dispatchId.
// Re-emitting the identical envelope (same run/role/step/task plus
// agent/model/effort/promptFile/evidenceFile/timeoutMs while still
// native_dispatched) returns the existing record instead of duplicating.
function writeNativeDispatchRecord(input = {}) {
  if (!input.stateDir) return null;
  const stateDir = path.resolve(String(input.stateDir));
  const role = input.role || 'dispatch';
  const runId = input.runId || null;
  const stepRaw = Number(input.step);
  const step = Number.isInteger(stepRaw) && input.step !== undefined && input.step !== null && String(input.step).trim() !== ''
    ? stepRaw
    : null;
  const taskId = input.taskId || null;
  const agent = input.agent || null;
  const model = input.model || null;
  const effort = input.effort || null;
  const promptFile = input.promptFile || null;
  const evidenceFile = input.evidenceFile || null;
  const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : null;
  const hasExplicitDispatchId = input.dispatchId !== undefined && input.dispatchId !== null && String(input.dispatchId).trim() !== '';
  const requestedDispatchId = hasExplicitDispatchId ? sanitizeDispatchId(input.dispatchId, '') : null;
  const dispatchId = requestedDispatchId || makeDispatchId(role);
  try {
    const { entries } = listRunnerRecords(stateDir);
    const existing = entries.map((entry) => entry.record).find((record) => record
      && record.dispatchChannel === 'host-subagent'
      && record.status === 'native_dispatched'
      && (!requestedDispatchId || record.dispatchId === requestedDispatchId)
      && record.role === role
      && (record.runId || null) === runId
      && (Number.isInteger(record.step) ? record.step : null) === step
      && (record.taskId || null) === taskId
      && (record.agent || null) === agent
      && (record.model || null) === model
      && (record.effort || null) === effort
      && (record.promptFile || null) === promptFile
      && (record.evidenceFile || null) === evidenceFile
      && (Number(record.timeoutMs) > 0 ? Number(record.timeoutMs) : null) === timeoutMs);
    if (existing) return existing;
  } catch (_) {}
  const runnerDir = path.resolve(stateDir, 'runner');
  const recordPath = path.resolve(runnerDir, `${dispatchId}.json`);
  if (!recordPath.startsWith(runnerDir + path.sep)) return null;
  const record = {
    dispatchId,
    dispatchChannel: 'host-subagent',
    status: 'native_dispatched',
    role,
    agent,
    model,
    effort,
    runId,
    step,
    startedAt: new Date().toISOString(),
    timeoutMs
  };
  if (taskId) record.taskId = taskId;
  if (promptFile) record.promptFile = promptFile;
  if (evidenceFile) record.evidenceFile = evidenceFile;
  writeRunnerRecordFile(recordPath, record);
  return record;
}

function closeNativeDispatchRecord(input = {}) {
  if (!input.stateDir || !input.dispatchId) return null;
  const stateDir = path.resolve(String(input.stateDir));
  const status = input.status === 'failed' ? 'failed' : 'completed';
  const { entries } = listRunnerRecords(stateDir);
  const entry = entries.find((candidate) => candidate.record
    && candidate.record.dispatchId === input.dispatchId
    && candidate.record.dispatchChannel === 'host-subagent'
    && candidate.record.status === 'native_dispatched');
  if (!entry) return null;
  const updated = { ...entry.record, status, endedAt: new Date().toISOString() };
  writeRunnerRecordFile(entry.recordPath, updated);
  return updated;
}

async function reconcileRunnerRecords(input, maybeOptions = {}) {
  const { root, stateDir, runnerConfig } = normalizeRunnerLookup(input, maybeOptions);
  const { entries, warnings } = listRunnerRecords(stateDir);
  const reconciled = [];
  const nowMs = Date.now();
  for (const entry of entries) {
    const record = entry.record;
    // Spec 00515 AC7: PID orphan reconciliation never touches
    // host-subagent records (they carry no PID by construction).
    if (normalizedDispatchChannel(record) === 'host-subagent') continue;
    if (!isActiveRunnerRecord(record)) continue;
    const pid = Number.isInteger(record.pid) ? record.pid : null;
    const pgid = Number.isInteger(record.pgid) ? record.pgid : pid;
    const dead = pid !== null && pid > 0 && !isPidAlive(pid);
    const expired = runnerRecordDeadlineExceeded(record, nowMs);
    if (!dead && !expired) continue;
    if (!dead && expired && (pgid || pid) && pid !== process.pid) {
      try {
        await reapProcessGroup(pgid, runnerConfig.killGraceMs);
      } catch (_) {}
    }
    let harvest = false;
    if (record.evidenceFile) {
      const artifactPath = path.isAbsolute(String(record.evidenceFile))
        ? String(record.evidenceFile)
        : path.resolve(root, String(record.evidenceFile));
      harvest = Boolean(readArtifactState(artifactPath).valid);
    }
    const endedAt = toIso(nowMs);
    const updated = {
      ...record,
      status: 'reconciled_orphan',
      failureClass: 'orphaned_stale_record',
      recoveryAction: harvest ? 'harvest_and_continue' : 'reconcile',
      endedAt: record.endedAt || endedAt,
      reconciledAt: endedAt
    };
    try {
      writeRunnerRecordFile(entry.recordPath, updated);
    } catch (_) {
      continue;
    }
    reconciled.push(updated);
  }
  return { ok: true, reconciled, warnings };
}

function getRunnerStatus(input, maybeOptions = {}) {
  const { stateDir } = normalizeRunnerLookup(input, maybeOptions);
  const { entries, warnings } = listRunnerRecords(stateDir);
  const runStates = loadRunStatesById(stateDir);
  const nowMs = Date.now();
  const records = entries.map((entry) => ({
    ...entry.record,
    dispatchChannel: normalizedDispatchChannel(entry.record),
    stale: runnerRecordStale(
      entry.record,
      nowMs,
      entry.record.runId ? runStates.get(String(entry.record.runId)) || null : null
    )
  }));
  return { ok: true, records, warnings };
}

function makeDispatchId(role) {
  dispatchCounter += 1;
  const suffix = crypto.randomBytes(4).toString('hex');
  const safeRole = sanitizeDispatchId(role, 'dispatch');
  return `${safeRole}-${Date.now()}-${process.pid}-${dispatchCounter}-${suffix}`;
}

function resolveRoleAgent(role, config, env) {
  try {
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.resolveRoleConfig === 'function') {
      const resolved = llmMod.resolveRoleConfig(config || {}, role, { env: env || process.env });
      if (resolved && resolved.agent) {
        const host = typeof llmMod.resolveHostHarness === 'function'
          ? (normalizeAgent(llmMod.resolveHostHarness(config || {}, env || process.env)) || resolved.agent)
          : resolved.agent;
        return {
          agent: normalizeAgent(resolved.agent) || resolved.agent,
          model: resolved.model || null,
          effort: resolved.effort || null,
          dispatchChannel: resolved.dispatchChannel !== undefined ? resolved.dispatchChannel : null,
          incompatible: resolved.dispatchChannel === null,
          host
        };
      }
    }
  } catch (_) {}
  return { agent: null, model: null, effort: null, dispatchChannel: null, incompatible: false, host: null };
}

function normalizeProbeResult(raw) {
  if (raw === true) return { ok: true, errorCode: null, signal: null, timedOut: false };
  if (raw === false || raw === undefined || raw === null) {
    return { ok: false, errorCode: null, signal: null, timedOut: false };
  }
  if (typeof raw === 'object') {
    const errorCode = raw.errorCode || raw.code || (raw.error && raw.error.code) || null;
    return {
      ok: Boolean(raw.ok),
      errorCode,
      signal: raw.signal || null,
      timedOut: Boolean(raw.timedOut || errorCode === 'ETIMEDOUT')
    };
  }
  return { ok: Boolean(raw), errorCode: null, signal: null, timedOut: false };
}

// Spec 00549 AC2/AC3: retry exactly once on a transient ETIMEDOUT; every
// other failure (ENOENT, EACCES, ...) fails immediately, fail-closed.
function probeRunnable(binaryPath, env, options = {}) {
  const attemptProbe = () => {
    if (typeof options.probe === 'function') {
      try {
        return normalizeProbeResult(options.probe(binaryPath));
      } catch (err) {
        const errorCode = err && err.code ? err.code : null;
        return { ok: false, errorCode, signal: null, timedOut: errorCode === 'ETIMEDOUT' };
      }
    }
    const result = spawnSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: options.probeTimeoutMs || PREFLIGHT_PROBE_TIMEOUT_MS,
      env: sanitizedEnv(env, null)
    });
    if (result.error) {
      const errorCode = result.error.code || null;
      return { ok: false, errorCode, signal: result.signal || null, timedOut: errorCode === 'ETIMEDOUT' };
    }
    if (result.signal) {
      return { ok: false, errorCode: null, signal: result.signal, timedOut: false };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        errorCode: result.status === null ? null : `EXIT_${result.status}`,
        signal: null,
        timedOut: false
      };
    }
    return { ok: true, errorCode: null, signal: null, timedOut: false };
  };
  const first = attemptProbe();
  if (first.ok || !first.timedOut) return first;
  return attemptProbe();
}

function runPreflight(options = {}) {
  const root = options.root ? path.resolve(options.root) : process.cwd();
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const config = options.config && typeof options.config === 'object'
    ? options.config
    : loadConfigAtRoot(root);
  if (config.enableMultiAgent !== true && !options.force) {
    return { ok: true, skipped: true, enableMultiAgent: false, checked: [], failures: [] };
  }
  const requested = Array.isArray(options.roles) && options.roles.length > 0
    ? options.roles.map((r) => String(r).trim()).filter(Boolean)
    : [...LLM_ROLES];
  const checked = [];
  const failures = [];
  // Spec 00549 AC1/NS3: probe each unique binaryPath at most once per
  // runPreflight() call and reuse the cached outcome for every role
  // sharing that binary, so shared roles never disagree within a call.
  const probeCache = new Map();
  for (const role of requested) {
    const resolved = resolveRoleAgent(role, config, env);
    const agent = normalizeAgent(resolved.agent) || resolved.agent || 'generic';
    const binary = agentBinaryFor(agent);
    // Spec 00515 AC4: fail closed when llm_config marks a host-agent role
    // incompatible with the detected host instead of masking null or
    // reporting ok.
    if (resolved.incompatible) {
      let reason = `Dispatch fail-closed: role "${role}" agent "${agent}" model "${resolved.model}" is incompatible with host "${resolved.host || agent}".`;
      try {
        const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
        if (llmMod && typeof llmMod.resolveDispatchChannel === 'function') {
          llmMod.resolveDispatchChannel(config, role, { env });
        }
      } catch (err) {
        if (err && err.message) reason = err.message;
      }
      failures.push({ role, agent, binary, ok: false, dispatchChannel: null, reason });
      checked.push({ role, agent, binary, ok: false, dispatchChannel: null });
      continue;
    }
    // Spec 00515 AC5: host-subagent roles run inside the host harness and
    // never spawn a CLI binary, so preflight skips their probe entirely;
    // only cli-runner roles are probed (and fail closed when missing).
    if (resolved.dispatchChannel === 'host-subagent') {
      checked.push({
        role, agent, binary, binaryPath: null,
        model: resolved.model, effort: resolved.effort,
        dispatchChannel: 'host-subagent', ok: true, skipped: true
      });
      continue;
    }
    if (!binary) {
      checked.push({ role, agent, binary: null, ok: true, skipped: true });
      continue;
    }
    const binaryPath = findBinaryOnPath(binary, env);
    if (!binaryPath) {
      failures.push({
        role, agent, binary, ok: false,
        dispatchChannel: resolved.dispatchChannel,
        reason: `role "${role}" agent "${agent}" CLI "${binary}" is missing or unrunnable (not found executable on PATH)`
      });
      checked.push({ role, agent, binary, ok: false, dispatchChannel: resolved.dispatchChannel });
      continue;
    }
    if (!probeCache.has(binaryPath)) {
      probeCache.set(binaryPath, probeRunnable(binaryPath, env, options));
    }
    const runnable = normalizeProbeResult(probeCache.get(binaryPath));
    if (!runnable.ok) {
      const detail = runnable.errorCode || (runnable.signal ? `signal ${runnable.signal}` : null);
      failures.push({
        role, agent, binary, ok: false,
        dispatchChannel: resolved.dispatchChannel,
        reason: `role "${role}" agent "${agent}" CLI "${binary}" is missing or unrunnable (probe failed at ${binaryPath}${detail ? `: ${detail}` : ''})`
      });
      checked.push({ role, agent, binary, binaryPath, ok: false, dispatchChannel: resolved.dispatchChannel });
      continue;
    }
    checked.push({ role, agent, binary, binaryPath, model: resolved.model, effort: resolved.effort, dispatchChannel: resolved.dispatchChannel, ok: true });
  }
  return { ok: failures.length === 0, skipped: false, enableMultiAgent: true, checked, failures };
}

function formatPreflightFailure(failure) {
  return failure && failure.reason ? failure.reason : String(failure || 'pre-flight failed');
}

function buildDispatchArgv(a = {}, b) {
  let opts = {};
  if (typeof a === 'string') {
    opts = { ...(b && typeof b === 'object' ? b : {}), agent: a };
  } else if (a && typeof a === 'object') {
    opts = a;
  } else if (b && typeof b === 'object') {
    opts = b;
  }
  const agent = normalizeAgent(opts.agent);
  if (!agent) return null;
  let runner;
  try {
    runner = runnerRegistry.createRunner(agent, {});
  } catch (_) {
    return null;
  }
  if (!runner.descriptor || !runner.descriptor.binary) return null;
  const ctx = {
    ...opts,
    agent,
    role: taskRoleToLlmRole(opts.role) || opts.role || null,
    nonInteractive: true
  };
  return runner.buildArgv(ctx);
}

function quoteShellValue(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`')}"`;
}

function defaultRunnerScriptPath() {
  return path.join(__dirname, 'sdw_runner.cjs');
}

function buildDispatchCommand(opts = {}) {
  const scriptPath = opts.scriptPath || defaultRunnerScriptPath();
  const parts = [`node ${quoteShellValue(scriptPath)} dispatch`];
  const pushFlag = (flag, value) => {
    if (value !== undefined && value !== null && String(value).trim()) {
      parts.push(`${flag} ${quoteShellValue(value)}`);
    }
  };
  pushFlag('--role', opts.role);
  pushFlag('--agent', opts.agent);
  pushFlag('--model', opts.model);
  pushFlag('--effort', opts.effort);
  pushFlag('--prompt', opts.promptFile || opts.prompt);
  pushFlag('--cwd', opts.cwd);
  pushFlag('--state-dir', opts.stateDir);
  pushFlag('--evidence', opts.evidenceFile || opts.evidence);
  pushFlag('--artifact', opts.artifactFile || opts.artifact);
  if (Number(opts.pollIntervalMs) > 0) parts.push(`--poll-interval-ms ${Math.ceil(Number(opts.pollIntervalMs))}`);
  if (Number(opts.idleTimeoutMs) > 0) parts.push(`--idle-timeout-ms ${Math.ceil(Number(opts.idleTimeoutMs))}`);
  if (Number(opts.completionGraceMs) > 0) parts.push(`--completion-grace-ms ${Math.ceil(Number(opts.completionGraceMs))}`);
  if (Number(opts.killGraceMs) > 0) parts.push(`--kill-grace-ms ${Math.ceil(Number(opts.killGraceMs))}`);
  if (Number.isInteger(Number(opts.maxRetries)) && opts.maxRetries !== undefined) parts.push(`--max-retries ${Math.trunc(Number(opts.maxRetries))}`);
  if (Number(opts.timeoutMs) > 0) parts.push(`--timeout ${Math.ceil(Number(opts.timeoutMs))}`);
  parts.push('--json');
  return parts.join(' ');
}

function toIso(ms) {
  return ms ? new Date(ms).toISOString() : null;
}

function runSingleDispatchAttempt(ctx) {
  return new Promise((resolve) => {
    const attemptStartedMs = Date.now();
    const spawnFn = ctx.spawnFn;
    let stdout = '';
    let stderr = '';
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError = null;
    let settled = false;
    let termination = null;
    let terminating = false;
    let lastOutputMs = attemptStartedMs;
    let outputSeen = false;
    let lastFsMs = attemptStartedMs;
    let fsSeen = false;
    let lastActivityMs = attemptStartedMs;
    let lastHeartbeatMs = attemptStartedMs;
    let prevSnapshot = { ...(ctx.baselineSnapshot || {}) };
    let currentSnapshot = prevSnapshot;
    let evidenceSignature = null;
    let evidenceFirstValidMs = 0;
    let child = null;
    let pid = null;
    let pgid = null;
    let pollTimer = null;

    const record = {
      dispatchId: ctx.dispatchId,
      dispatchChannel: 'cli-runner',
      pid: null,
      pgid: null,
      role: ctx.role,
      agent: ctx.agent,
      model: ctx.model,
      effort: ctx.effort,
      startedAt: toIso(attemptStartedMs),
      lastHeartbeatAt: toIso(lastHeartbeatMs),
      lastOutputAt: null,
      lastFsActivityAt: null,
      evidenceFile: ctx.evidenceFile,
      attempt: ctx.attempt,
      status: 'running',
      timeoutMs: ctx.timeoutMs,
      endedAt: null,
      failureClass: null,
      recoveryAction: null
    };

    function writeRecord(status, extra = {}) {
      record.pid = pid;
      record.pgid = pgid;
      record.attempt = ctx.attempt;
      record.status = status || record.status;
      record.lastHeartbeatAt = toIso(lastHeartbeatMs);
      record.lastOutputAt = outputSeen ? toIso(lastOutputMs) : record.lastOutputAt;
      record.lastFsActivityAt = fsSeen ? toIso(lastFsMs) : record.lastFsActivityAt;
      Object.assign(record, extra);
      try {
        fs.mkdirSync(ctx.runnerDir, { recursive: true });
        const tmpPath = `${ctx.recordPath}.tmp-${process.pid}`;
        fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
        fs.renameSync(tmpPath, ctx.recordPath);
      } catch (_) {
        try {
          fs.mkdirSync(ctx.runnerDir, { recursive: true });
          fs.writeFileSync(ctx.recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
        } catch (_) {}
      }
    }

    function settle(outcome) {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      const endedMs = Date.now();
      try { currentSnapshot = snapshotWatchedFiles(ctx.cwd, ctx.runnerDir); } catch (_) {}
      const changedPaths = changedPathsBetween(ctx.baselineSnapshot || {}, currentSnapshot);
      const finalOutcome = {
        ...outcome,
        stdout,
        stderr,
        pid,
        pgid,
        exitCode,
        signal: exitSignal,
        startedMs: attemptStartedMs,
        startedAt: toIso(attemptStartedMs),
        endedMs,
        endedAt: toIso(endedMs),
        lastHeartbeatAt: toIso(lastHeartbeatMs),
        lastOutputAt: outputSeen ? toIso(lastOutputMs) : null,
        lastFsActivityAt: fsSeen ? toIso(lastFsMs) : null,
        changedPaths
      };
      const classification = classifyDispatchOutcome(
        { kind: outcome.kind, failureClass: outcome.failureClass },
        { role: ctx.role, maxRetries: ctx.runnerConfig.maxRetries, attempt: ctx.attempt, advisorySkipRoles: ctx.runnerConfig.advisorySkipRoles }
      );
      writeRecord(classification.status, {
        endedAt: toIso(endedMs),
        failureClass: classification.failureClass,
        recoveryAction: classification.recoveryAction
      });
      resolve(finalOutcome);
    }

    async function terminateAndSettle(term) {
      if (settled || terminating) return;
      terminating = true;
      termination = term;
      if (pollTimer) clearInterval(pollTimer);
      writeRecord('terminating', { failureClass: term.failureClass });
      try {
        await reapProcessGroup(pgid, ctx.runnerConfig.killGraceMs, child);
      } catch (_) {}
      settle(term);
    }

    function poll() {
      if (settled || terminating || exited) return;
      const now = Date.now();
      lastHeartbeatMs = now;
      try {
        currentSnapshot = snapshotWatchedFiles(ctx.cwd, ctx.runnerDir);
        if (!snapshotsEqual(prevSnapshot, currentSnapshot)) {
          prevSnapshot = currentSnapshot;
          lastFsMs = now;
          fsSeen = true;
          lastActivityMs = Math.max(lastActivityMs, now);
        }
      } catch (_) {}

      let validArtifact = false;
      if (ctx.evidenceFile) {
        const art = readArtifactState(ctx.evidenceFile);
        validArtifact = Boolean(art.valid);
        if (art.valid) {
          if (art.signature !== evidenceSignature) {
            evidenceSignature = art.signature;
            evidenceFirstValidMs = now;
          } else if (now - evidenceFirstValidMs >= ctx.runnerConfig.completionGraceMs) {
            terminateAndSettle({ kind: 'completed_unterminated', failureClass: 'completed_unterminated', error: null });
            return;
          }
        } else {
          evidenceSignature = null;
          evidenceFirstValidMs = 0;
        }
      }

      const elapsed = now - attemptStartedMs;
      if (elapsed >= ctx.timeoutMs) {
        const changed = changedPathsBetween(ctx.baselineSnapshot || {}, currentSnapshot);
        const failureClass = changed.length > 0 ? 'wall_timeout_partial_progress' : 'wall_timeout_no_progress';
        terminateAndSettle({
          kind: failureClass,
          failureClass,
          error: `dispatch timed out after ${ctx.timeoutMs}ms.`
        });
        return;
      }
      if (!validArtifact && now - lastActivityMs >= ctx.runnerConfig.idleTimeoutMs) {
        terminateAndSettle({
          kind: 'stale_no_activity',
          failureClass: 'stale_no_activity',
          error: `dispatch stale_no_activity: no output or filesystem activity for ${ctx.runnerConfig.idleTimeoutMs}ms.`
        });
        return;
      }
      writeRecord('running');
    }

    try {
      child = spawnFn(ctx.binaryPath, ctx.built.argv, {
        cwd: ctx.cwd,
        env: sanitizedEnv(ctx.env, ctx.agent),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      spawnError = err;
      exited = true;
      settle({ kind: 'fatal_non_retryable', failureClass: 'fatal_non_retryable', error: err.message });
      return;
    }
    pid = child && Number.isInteger(child.pid) ? child.pid : null;
    pgid = pid;
    writeRecord('running');

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (stdout.length < 10 * 1024 * 1024) stdout += text;
        lastOutputMs = Date.now();
        outputSeen = true;
        lastActivityMs = Math.max(lastActivityMs, lastOutputMs);
      });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (stderr.length < 10 * 1024 * 1024) stderr += text;
        lastOutputMs = Date.now();
        outputSeen = true;
        lastActivityMs = Math.max(lastActivityMs, lastOutputMs);
      });
    }
    if (typeof child.on === 'function') {
      child.on('error', (err) => {
        if (settled || terminating) return;
        spawnError = err;
        exited = true;
        settle({
          kind: 'fatal_non_retryable',
          failureClass: 'fatal_non_retryable',
          error: err && err.message ? err.message : String(err)
        });
      });
      child.on('close', (code, signal) => {
        exited = true;
        exitCode = typeof code === 'number' ? code : null;
        exitSignal = signal || null;
        if (settled || terminating || termination) return;
        if (spawnError) {
          settle({ kind: 'fatal_non_retryable', failureClass: 'fatal_non_retryable', error: spawnError.message });
        } else if (code === 0) {
          settle({ kind: 'completed', failureClass: null, error: null });
        } else {
          const fatalClass = isFatalNonRetryableOutput(`${stdout}\n${stderr}`) ? 'fatal_non_retryable' : 'unexpected_exit_transient';
          settle({
            kind: fatalClass,
            failureClass: fatalClass,
            error: signal ? `dispatch terminated by signal ${signal}.` : `dispatch exited with code ${code}.`
          });
        }
      });
    }
    pollTimer = setInterval(poll, ctx.runnerConfig.pollIntervalMs);
  });
}

async function runWatchdogDispatch(ctx) {
  const attempts = [];
  let finalOutcome = null;
  let classification = null;
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await runSingleDispatchAttempt({ ...ctx, attempt });
    finalOutcome = outcome;
    classification = classifyDispatchOutcome(
      { kind: outcome.kind, failureClass: outcome.failureClass },
      { role: ctx.role, maxRetries: ctx.runnerConfig.maxRetries, attempt, advisorySkipRoles: ctx.runnerConfig.advisorySkipRoles }
    );
    attempts.push({
      attempt,
      status: classification.status,
      failureClass: classification.failureClass,
      recoveryAction: classification.recoveryAction,
      ok: classification.ok,
      pid: outcome.pid,
      pgid: outcome.pgid,
      exitCode: outcome.exitCode,
      signal: outcome.signal || null,
      startedAt: outcome.startedAt,
      endedAt: outcome.endedAt,
      error: outcome.error || null
    });
    if (classification.recoveryAction !== 'retry') break;
  }
  const startedAtMs = ctx.startedAtMs;
  const ok = Boolean(classification.ok);
  const exitCode = ok ? 0 : (finalOutcome && typeof finalOutcome.exitCode === 'number' && finalOutcome.exitCode !== 0 ? finalOutcome.exitCode : 1);
  const timedOut = Boolean(classification.failureClass && classification.failureClass.startsWith('wall_timeout'));
  const error = ok ? null : (finalOutcome.error || (`dispatch failed (${classification.failureClass || 'failed'}).`));
  return {
    ...ctx.base,
    model: ctx.model,
    effort: ctx.effort,
    binary: ctx.built.binary,
    binaryPath: ctx.binaryPath,
    commandArgs: ctx.built.argv,
    dispatchId: ctx.dispatchId,
    pid: finalOutcome ? finalOutcome.pid : null,
    pgid: finalOutcome ? finalOutcome.pgid : null,
    ok,
    status: classification.status,
    exitCode,
    timedOut,
    failureClass: classification.failureClass,
    recoveryAction: classification.recoveryAction,
    attempt: attempts.length,
    maxRetries: ctx.runnerConfig.maxRetries,
    attempts,
    partialProgress: { changedPaths: (finalOutcome && finalOutcome.changedPaths) || [] },
    liveness: {
      startedAt: toIso(startedAtMs),
      lastHeartbeatAt: finalOutcome ? finalOutcome.lastHeartbeatAt : null,
      lastOutputAt: finalOutcome ? finalOutcome.lastOutputAt : null,
      lastFsActivityAt: finalOutcome ? finalOutcome.lastFsActivityAt : null,
      pollIntervalMs: ctx.runnerConfig.pollIntervalMs,
      idleTimeoutMs: ctx.runnerConfig.idleTimeoutMs,
      completionGraceMs: ctx.runnerConfig.completionGraceMs,
      killGraceMs: ctx.runnerConfig.killGraceMs
    },
    evidenceFile: ctx.evidenceFile,
    stdout: finalOutcome ? finalOutcome.stdout : '',
    stderr: String((finalOutcome && finalOutcome.stderr) || '').trim(),
    error,
    durationMs: Date.now() - startedAtMs
  };
}

function dispatchEnvelope(options = {}) {
  const startedAt = Date.now();
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const root = options.root ? path.resolve(String(options.root)) : process.cwd();
  const role = options.role ? String(options.role).trim() : null;
  const agent = normalizeAgent(options.agent);
  const cwdRaw = options.cwd ? String(options.cwd) : root;
  const cwd = path.resolve(root, cwdRaw);
  const promptRaw = options.promptFile || options.prompt || null;
  const dispatchId = makeDispatchId(role || 'dispatch');
  const loadedConfig = loadConfigAtRoot(root);
  const effectiveConfig = options.config && typeof options.config === 'object'
    ? { ...loadedConfig, ...options.config }
    : loadedConfig;
  if (options.config && !options.config.runner && loadedConfig.runner) effectiveConfig.runner = loadedConfig.runner;
  if (options.config && !options.config.stateDir && loadedConfig.stateDir) effectiveConfig.stateDir = loadedConfig.stateDir;
  const runnerConfig = resolveRunnerConfig(options, effectiveConfig, root);
  const stateDir = resolveStateDir(options, effectiveConfig, root);
  const evidenceRaw = options.evidenceFile || options.evidence || options.artifactFile || options.artifact || null;
  const evidenceFile = evidenceRaw ? path.resolve(root, expandRootTokens(String(evidenceRaw), root)) : null;
  const base = {
    role, agent, cwd,
    promptFile: promptRaw ? path.resolve(root, String(promptRaw)) : null,
    timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS,
    dispatchId,
    evidenceFile
  };
  const enrichFailure = (extra) => ({
    pid: null,
    pgid: null,
    failureClass: 'fatal_non_retryable',
    recoveryAction: 'stop',
    attempt: 1,
    maxRetries: runnerConfig.maxRetries,
    attempts: [{ attempt: 1, status: 'failed', failureClass: 'fatal_non_retryable', recoveryAction: 'stop', ok: false, pid: null, pgid: null, exitCode: 1, signal: null, startedAt: toIso(startedAt), endedAt: toIso(Date.now()), error: extra.error }],
    partialProgress: { changedPaths: [] },
    liveness: {
      startedAt: toIso(startedAt),
      lastHeartbeatAt: null,
      lastOutputAt: null,
      lastFsActivityAt: null,
      pollIntervalMs: runnerConfig.pollIntervalMs,
      idleTimeoutMs: runnerConfig.idleTimeoutMs,
      completionGraceMs: runnerConfig.completionGraceMs,
      killGraceMs: runnerConfig.killGraceMs
    },
    ...extra
  });
  const fail = (error) => enrichFailure({
    ...base, ok: false, status: 'failed', exitCode: 1, timedOut: false,
    stdout: '', stderr: error, error, durationMs: Date.now() - startedAt
  });
  if (!role) return fail('dispatch requires --role.');
  if (!promptRaw) return fail('dispatch requires --prompt <file>.');
  if (!agent) return fail(`dispatch requires a known --agent (got "${options.agent || ''}").`);
  const binary = agentBinaryFor(agent);
  if (!binary) return fail(`dispatch agent "${agent}" has no external CLI binary to spawn.`);
  let promptIsFile = false;
  try { promptIsFile = fs.existsSync(base.promptFile) && fs.statSync(base.promptFile).isFile(); } catch (_) {}
  if (!promptIsFile) {
    return fail(`dispatch prompt file not found: "${base.promptFile}".`);
  }
  let cwdStat = null;
  try { cwdStat = fs.statSync(cwd); } catch (_) {}
  if (!cwdStat || !cwdStat.isDirectory()) return fail(`dispatch cwd not found: "${cwd}".`);

  let dispatchRunner = null;
  try {
    dispatchRunner = runnerRegistry.createRunner(agent, {});
  } catch (_) {
    dispatchRunner = null;
  }
  const dshSuffixEffort = (ref) => {
    if (!ref || !dispatchRunner || typeof dispatchRunner.parseModelRef !== 'function') return null;
    const parsedRef = dispatchRunner.parseModelRef(ref);
    return (parsedRef && parsedRef.suffixEffort) || null;
  };
  const isEffortUnsetOrDefault = (val) => !val || String(val).trim().toLowerCase() === 'default';
  let model = options.model || null;
  let effort = options.effort || null;
  if (isEffortUnsetOrDefault(effort)) {
    const fromModel = dshSuffixEffort(model);
    if (fromModel) effort = fromModel;
  }
  if ((!model || !effort) && options.config) {
    try {
      const resolved = harnessAdapters.resolveDispatchModel(
        { role, model: model || undefined, effort: effort || undefined }, { config: options.config, env });
      if (!model) model = resolved.model;
      if (!effort) effort = resolved.effort;
    } catch (_) {}
  }
  if (isEffortUnsetOrDefault(effort)) {
    const fromModel = dshSuffixEffort(model);
    if (fromModel) effort = fromModel;
  }
  // Spec 00515 AC4: fail closed before building argv or spawning when the
  // requested agent equals the detected host and the model is incompatible
  // with that host.
  try {
    const llmMod = require('../../sdw-config/scripts/llm_config.cjs');
    if (llmMod && typeof llmMod.resolveHostHarness === 'function' && typeof llmMod.isModelCompatibleWithAgent === 'function') {
      const hostCanon = normalizeAgent(llmMod.resolveHostHarness(effectiveConfig, env));
      const llmRole = taskRoleToLlmRole(role) || role;
      const effectiveModel = model || (effectiveConfig.enableMultiAgent === true && typeof llmMod.resolveRoleConfig === 'function'
        ? (llmMod.resolveRoleConfig(effectiveConfig, llmRole, { env }) || {}).model
        : null);
      if (hostCanon && hostCanon !== 'generic' && hostCanon !== 'auto'
        && agent === hostCanon
        && effectiveModel && !llmMod.isModelCompatibleWithAgent(agent, effectiveModel)) {
        return fail(
          `Dispatch fail-closed: role "${role}" agent "${agent}" model "${effectiveModel}" is incompatible with host "${hostCanon}". ` +
          `Set ${role}.agent to the matching harness or override llmConfig.${role} with a model compatible with host ${hostCanon}.`
        );
      }
    }
  } catch (_) {}
  const promptText = `Read ${base.promptFile} and execute it exactly as written, then report back per its report contract.`;
  let preparedPatch = { patchFile: null, cleanup() {} };
  if (dispatchRunner && typeof dispatchRunner.prepare === 'function') {
    try {
      preparedPatch = dispatchRunner.prepare({
        model,
        effort,
        dispatchId,
        stateDir,
        tmpDir: os.tmpdir()
      }) || { patchFile: null, cleanup() {} };
    } catch (_) {
      preparedPatch = { patchFile: null, cleanup() {} };
    }
  }
  let dshPatchFile = preparedPatch && preparedPatch.patchFile ? preparedPatch.patchFile : null;
  const cleanupDshPatch = () => {
    if (preparedPatch && typeof preparedPatch.cleanup === 'function') {
      try { preparedPatch.cleanup(); } catch (_) {}
    }
    preparedPatch = null;
    dshPatchFile = null;
  };
  if (preparedPatch && preparedPatch.error) {
    const message = agent === 'dsh'
      ? `dispatch failed to materialize dsh --patch overlay for agent "${agent}".`
      : `dispatch failed to materialize --patch overlay for agent "${agent}".`;
    cleanupDshPatch();
    return fail(message);
  }
  const built = buildDispatchArgv({ agent, role, model, effort, promptText, timeoutMs: base.timeoutMs, patchFile: dshPatchFile });
  if (!built) { cleanupDshPatch(); return fail(`dispatch agent "${agent}" has no external CLI binary to spawn.`); }
  const binaryPath = findBinaryOnPath(built.binary, env);
  if (!binaryPath) {
    cleanupDshPatch();
    const missingError = `dispatch CLI "${built.binary}" for agent "${agent}" is missing or unrunnable on PATH.`;
    return enrichFailure({
      ...base, model, effort, binary: built.binary, commandArgs: built.argv, ok: false, status: 'failed', exitCode: 1, timedOut: false,
      stdout: '', stderr: missingError, error: missingError, durationMs: Date.now() - startedAt
    });
  }

  if (typeof options.spawnSync === 'function') {
    try {
    const result = options.spawnSync(binaryPath, built.argv, {
      cwd, env: sanitizedEnv(env, agent), timeout: base.timeoutMs, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024
    });
    const timedOut = Boolean(result && result.error && result.error.code === 'ETIMEDOUT');
    const exitCode = timedOut ? 1 : (result && typeof result.status === 'number' ? result.status : 1);
    const stderr = String((result && result.stderr) || '').trim();
    const error = result && result.error
      ? (timedOut ? `dispatch timed out after ${base.timeoutMs}ms.` : result.error.message)
      : null;
    const ok = exitCode === 0 && !error;
    const spawnSyncFailureClass = ok ? null : (isFatalNonRetryableOutput(`${String((result && result.stdout) || '')}\n${stderr}`) ? 'fatal_non_retryable' : 'unexpected_exit_transient');
    return {
      ...base, model, effort, binary: built.binary, binaryPath, commandArgs: built.argv,
      pid: null, pgid: null,
      ok,
      status: ok ? 'completed' : 'failed',
      exitCode, timedOut,
      failureClass: spawnSyncFailureClass,
      recoveryAction: ok ? null : 'stop',
      attempt: 1,
      maxRetries: runnerConfig.maxRetries,
      attempts: [{ attempt: 1, status: ok ? 'completed' : 'failed', failureClass: spawnSyncFailureClass, recoveryAction: ok ? null : 'stop', ok, pid: null, pgid: null, exitCode, signal: null, startedAt: toIso(startedAt), endedAt: toIso(Date.now()), error }],
      partialProgress: { changedPaths: [] },
      liveness: { startedAt: toIso(startedAt), lastHeartbeatAt: null, lastOutputAt: null, lastFsActivityAt: null, pollIntervalMs: runnerConfig.pollIntervalMs, idleTimeoutMs: runnerConfig.idleTimeoutMs, completionGraceMs: runnerConfig.completionGraceMs, killGraceMs: runnerConfig.killGraceMs },
      stdout: String((result && result.stdout) || ''),
      stderr,
      error,
      durationMs: Date.now() - startedAt
    };
    } finally {
      cleanupDshPatch();
    }
  }

  const runnerDir = path.resolve(stateDir, 'runner');
  const recordPath = path.resolve(runnerDir, `${dispatchId}.json`);
  if (!recordPath.startsWith(runnerDir + path.sep)) {
    cleanupDshPatch();
    return fail(`dispatch record path escaped runner directory for dispatchId "${dispatchId}".`);
  }
  const baselineSnapshot = snapshotWatchedFiles(cwd, runnerDir);
  const ctx = {
    base,
    startedAtMs: startedAt,
    env,
    root,
    role,
    agent,
    cwd,
    model,
    effort,
    timeoutMs: base.timeoutMs,
    binaryPath,
    built,
    dispatchId,
    evidenceFile,
    stateDir,
    runnerDir,
    recordPath,
    runnerConfig,
    baselineSnapshot,
    spawnFn: typeof options.spawn === 'function' ? options.spawn : spawn
  };
  return (async () => {
    try {
      await reconcileRunnerRecords({ root, stateDir, config: effectiveConfig, runner: runnerConfig });
    } catch (_) {}
    return runWatchdogDispatch(ctx);
  })().finally(() => cleanupDshPatch());
}

const runCli = dispatchEnvelope;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        args[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || String(next).startsWith('--')) args[key] = true;
        else { args[key] = next; i += 1; }
      }
    } else args._.push(arg);
  }
  return args;
}

function main(argv = process.argv.slice(2), options = {}) {
  const args = parseArgs(argv);
  const subcommand = args._[0] || (args.role || args.agent ? 'dispatch' : null);
  const root = args.root ? path.resolve(String(args.root)) : process.cwd();
  const env = options.env || process.env;
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    console.log([
      'Usage:',
      '  node sdw_runner.cjs preflight [--roles <csv>] [--root <dir>] [--json]',
      '  node sdw_runner.cjs dispatch --role <role> --agent <agent> [--model <m>] [--effort <e>] --prompt <file> --cwd <dir> [--timeout <ms>] [--json]',
      '  node sdw_runner.cjs status [--root <dir>] [--state-dir <dir>] [--json]',
      '  node sdw_runner.cjs reconcile [--root <dir>] [--state-dir <dir>] [--json]'
    ].join('\n'));
    return subcommand ? 0 : 1;
  }
  if (subcommand === 'preflight') {
    const roles = args.roles ? String(args.roles).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const result = runPreflight({ root, roles: roles && roles.length ? roles : undefined, env, force: args.force === true, config: options.config });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(result.skipped ? 'Pre-flight skipped (enableMultiAgent is false).' : `Pre-flight passed for ${result.checked.length} role(s).`);
      for (const c of result.checked) console.log(`  ${c.role}: ${c.agent}${c.binary ? ` (${c.binary})` : ''} ok`);
    }
    if (!result.ok) {
      for (const f of result.failures) console.error(`Error: ${formatPreflightFailure(f)}`);
      return 1;
    }
    return 0;
  }
  if (subcommand === 'status' || subcommand === 'reconcile') {
    const runnerOverrides = {};
    const pickNum = (value, key) => { if (value !== undefined && Number(value) > 0) runnerOverrides[key] = Number(value); };
    pickNum(args.pollIntervalMs || args['poll-interval-ms'], 'pollIntervalMs');
    pickNum(args.idleTimeoutMs || args['idle-timeout-ms'], 'idleTimeoutMs');
    pickNum(args.completionGraceMs || args['completion-grace-ms'], 'completionGraceMs');
    pickNum(args.killGraceMs || args['kill-grace-ms'], 'killGraceMs');
    const maxRetriesRaw = args['max-retries'] !== undefined ? args['max-retries'] : args.maxRetries;
    if (maxRetriesRaw !== undefined && maxRetriesRaw !== true && Number.isInteger(Number(maxRetriesRaw))) runnerOverrides.maxRetries = Number(maxRetriesRaw);
    const lookup = {
      root,
      stateDir: args.stateDir || args['state-dir'],
      config: options.config,
      runner: runnerOverrides
    };
    return (async () => {
      let swept = { ok: true, reconciled: [], warnings: [] };
      try {
        swept = await reconcileRunnerRecords(lookup);
      } catch (_) {}
      const result = subcommand === 'status' ? getRunnerStatus(lookup) : swept;
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (subcommand === 'status') {
        for (const record of result.records) {
          console.log(`${record.dispatchId}: ${record.status}${record.stale ? ' (stale)' : ''}`);
        }
        if (result.records.length === 0) console.log('No runner records.');
      } else {
        for (const record of result.reconciled) {
          console.log(`${record.dispatchId}: ${record.status} (${record.recoveryAction})`);
        }
        if (result.reconciled.length === 0) console.log('No runner records reconciled.');
      }
      return 0;
    })();
  }
  if (subcommand === 'dispatch') {
    const timeoutRaw = args.timeoutMs || args.timeout || args['timeout-ms'];
    const timeoutMs = timeoutRaw !== undefined && Number(timeoutRaw) > 0 ? Number(timeoutRaw) : DEFAULT_TIMEOUT_MS;
    const runnerOverrides = {};
    const pickNum = (value, key) => { if (value !== undefined && Number(value) > 0) runnerOverrides[key] = Number(value); };
    pickNum(args.pollIntervalMs || args['poll-interval-ms'], 'pollIntervalMs');
    pickNum(args.idleTimeoutMs || args['idle-timeout-ms'], 'idleTimeoutMs');
    pickNum(args.completionGraceMs || args['completion-grace-ms'], 'completionGraceMs');
    pickNum(args.killGraceMs || args['kill-grace-ms'], 'killGraceMs');
    const maxRetriesRaw = args['max-retries'] !== undefined ? args['max-retries'] : args.maxRetries;
    if (maxRetriesRaw !== undefined && maxRetriesRaw !== true && Number.isInteger(Number(maxRetriesRaw))) runnerOverrides.maxRetries = Number(maxRetriesRaw);
    const finish = (result) => {
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
        if (result.stderr) console.error(result.stderr);
        if (!result.ok && result.error) console.error(`Error: ${result.error}`);
      }
      return result.ok ? 0 : 1;
    };
    const maybePromise = dispatchEnvelope({
      role: args.role, agent: args.agent, model: args.model, effort: args.effort,
      promptFile: args.prompt, cwd: args.cwd || root, root, timeoutMs, env,
      config: options.config, spawnSync: options.spawnSync, spawn: options.spawn,
      stateDir: args.stateDir || args['state-dir'],
      evidenceFile: args.evidenceFile || args.evidence,
      artifactFile: args.artifactFile || args.artifact,
      artifact: args.artifact,
      evidence: args.evidence,
      runner: runnerOverrides
    });
    if (maybePromise && typeof maybePromise.then === 'function') {
      return maybePromise.then(finish);
    }
    return finish(maybePromise);
  }
  console.error(`Error: unknown subcommand "${subcommand}". Expected preflight, dispatch, status, or reconcile.`);
  return 1;
}

if (require.main === module) {
  Promise.resolve(main()).then(
    (code) => process.exit(typeof code === 'number' ? code : 0),
    (err) => {
      console.error(`Error: ${err && err.message ? err.message : err}`);
      process.exit(1);
    }
  );
}

module.exports = {
  LLM_ROLES,
  AGENT_BINARIES: buildAgentBinariesMap(),
  DEFAULT_TIMEOUT_MS,
  normalizeAgent,
  taskRoleToLlmRole,
  agentBinaryFor,
  findBinaryOnPath,
  sanitizedEnv,
  runPreflight,
  probeRunnable,
  PREFLIGHT_PROBE_TIMEOUT_MS,
  formatPreflightFailure,
  buildDispatchArgv,
  buildDispatchCommand,
  dispatchEnvelope,
  runCli,
  parseArgs,
  main,
  reapProcessGroup,
  classifyDispatchOutcome,
  resolveRunnerConfig,
  isValidContractOutput,
  reconcileRunnerRecords,
  getRunnerStatus,
  writeNativeDispatchRecord,
  closeNativeDispatchRecord
};
