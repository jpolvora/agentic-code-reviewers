#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync, execSync } = require('child_process');

let emitMonitorErrorEvent = () => false;
try {
  const _errorEmitter = require('../../sdw-monitor/scripts/error_event_emitter.cjs');
  if (_errorEmitter && typeof _errorEmitter.emitErrorEvent === 'function') {
    emitMonitorErrorEvent = _errorEmitter.emitErrorEvent;
  }
} catch {}

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

function resolveStateRelDir(root) {
  const absRoot = path.resolve(root);
  let stateDir = path.join(absRoot, '.sdw', 'state');
  try {
    const cfgPath = path.join(absRoot, '.sdw', 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && typeof cfg.stateDir === 'string' && cfg.stateDir.trim()) {
        const expanded = cfg.stateDir.trim()
          .replace(/\{projectRoot\}/g, absRoot)
          .replace(/\{skillsRoot\}/g, path.join(absRoot, 'skills'));
        stateDir = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(absRoot, expanded);
      }
    }
  } catch (e) {}
  const rel = normalizePath(path.relative(absRoot, stateDir));
  return rel && rel !== '..' && !rel.startsWith('../') ? rel : null;
}

function findProjectRoot(startDir) {
  let curr = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(curr, '.sdw')) || fs.existsSync(path.join(curr, '.git'))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return path.resolve(startDir || process.cwd());
}

function luhnValid(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const AWS_ACCESS_KEY_REGEX = /\bAKIA[0-9A-Z]{16}\b/;

const SECRET_PATTERNS = [
  { name: 'AWS Access Key', regex: AWS_ACCESS_KEY_REGEX, severity: 'high' },
  { name: 'GitHub Token', regex: /\b(gh[ps]_[a-zA-Z0-9]{36,}|github_pat_[a-zA-Z0-9]{36,})\b/, severity: 'high' },
  { name: 'Slack Token', regex: /\bxox[bpras]-[0-9a-zA-Z-]{24,}\b/, severity: 'high' },
  { name: 'API Key (sk-...)', regex: /\bsk-[a-zA-Z0-9]{32,}\b/, severity: 'high' },
  { name: 'Private Key Block', regex: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, severity: 'high' },
  { name: 'Database Connection String with Credentials', regex: /(postgresql|mysql|mongodb(\+srv)?|redis|jdbc):\/\/[^:\s]+:[^@\s]+@/, severity: 'high' },
  { name: 'Authorization Bearer Token', regex: /Bearer\s+[A-Za-z0-9\-._~+/]{40,}/, severity: 'medium' },
  { name: 'npm Token', regex: /\bnpm_[A-Za-z0-9]{36}\b/, severity: 'high' },
  { name: 'PyPI Token', regex: /\bpypi-[A-Za-z0-9_-]{16,}\b/, severity: 'high' },
  { name: 'Google API Key', regex: /\bAIza[0-9A-Za-z\-_]{35}\b/, severity: 'high' },
  { name: 'Google OAuth Token', regex: /\bya29\.[0-9A-Za-z\-_]{10,}\b/, severity: 'high' },
  { name: 'JWT Token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, severity: 'high' },
  { name: 'Generic Credential Assignment', regex: /\b(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*['"][^'"\s]{8,}['"]/i, severity: 'medium' }
];

const MACHINE_PATTERNS = [
  { name: 'Absolute home path', regex: /(?:^|[\s'"(=])\/(?:home|Users)\/[A-Za-z0-9._-]+\//, severity: 'high' },
  { name: 'Absolute home path', regex: /\b[A-Za-z]:\\Users\\[^\\\s'"]+\\/, severity: 'high' },
  { name: 'Private IP address', regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/, severity: 'medium' },
  { name: 'MAC address', regex: /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/, severity: 'medium' },
  { name: 'Hostname', regex: /\bhostname\s*[:=]\s*[^\s,;'\"]+/i, severity: 'medium' },
  { name: 'Username', regex: /(?:\b(?:username|userName)\s*[:=]\s*[^\s,;'\"]+|\bUSER\s*=\s*[^\s,;'\"]+|os\.userInfo\(\)|process\.env\.USER\b|\$USER\b|%USERNAME%)/i, severity: 'medium' }, // pragma: allowlist secret
  { name: 'Local git identity', regex: /(?:\buser\.(?:name|email)\b\s*[:=]\s*\S+|\bgit\s+config\b[^\n]*\buser\.(?:name|email)\b)/i, severity: 'medium' }
];

const PII_PATTERNS = [
  { name: 'Email address', regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, severity: 'medium' },
  { name: 'Phone number', regex: /(?<!\d)(?!1\d{12}\b)\+?\d{1,3}[\s.-]?\(?\d{2,3}\)?[\s.-]?\d{4,5}[\s.-]?\d{4}\b/, severity: 'medium' },
  { name: 'CPF (Brazilian Taxpayer ID)', regex: /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/, severity: 'medium' },
  { name: 'CNPJ (Brazilian Company ID)', regex: /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/, severity: 'medium' },
  { name: 'Credit card number', regex: /\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/, severity: 'high', validate: luhnValid }
];

const ALL_PATTERNS = [...SECRET_PATTERNS, ...MACHINE_PATTERNS, ...PII_PATTERNS];
const PUBLIC_STRICT_TYPES = new Set([
  'Absolute home path', 'Private IP address', 'MAC address', 'Hostname', 'Username',
  'Local git identity', 'Email address', 'Phone number',
  'CPF (Brazilian Taxpayer ID)', 'CNPJ (Brazilian Company ID)'
]);

const REDACT_PATTERNS = [
  /(?<![A-Za-z0-9/._-])\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s'"\]]*)?/g,
  /\b[A-Za-z]:\\Users\\[^\\\s'"]+(?:\\[^\s'"]*)?/g,
  new RegExp(`\\b(?:${AWS_ACCESS_KEY_REGEX.source.replace(/^\\b/, '').replace(/\\b$/, '')}|gh[ps]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9]{36,}|xox[bpras]-[0-9A-Za-z-]{24,}|sk-[A-Za-z0-9]{32,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z\\-_]{35}|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)\\b`, 'g'),
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  /((?:postgresql|mysql|mongodb(?:\+srv)?|redis|jdbc):\/\/[^:\s/]+:)[^@\s]+@/gi,
  /\bBearer\s+[A-Za-z0-9\-._~+/]{20,}/g,
  /\b(api[_-]?key|secret|token|password|passwd)(\s*[:=]\s*['"])[^'"]{8,}(['"])/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g,
  /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g,
  /\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/g,
  /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g,
  /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g
];

function redactText(text) {
  let out = String(text == null ? '' : text);
  for (const re of REDACT_PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
    const globalRe = new RegExp(re.source, flags);
    out = out.replace(globalRe, (m, g1, g2, g3) => {
      if (g3 && g2 && /[:=]/.test(g2)) return `${g1}${g2}[REDACTED]${g3}`;
      if (g1 && String(m).includes(':') && String(m).includes('@')) return `${g1}[REDACTED]@`;
      return '[REDACTED]';
    });
  }
  try {
    const host = os.hostname();
    if (host && host.length > 2) {
      const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${escaped}\\b`, 'g'), '[REDACTED]');
    }
  } catch {}
  return out;
}

function applyVisibilityPolicy(findings, visibility) {
  if (String(visibility || '').toLowerCase() !== 'public') return findings;
  return findings.map(f => {
    // Structured commit author/committer identity fields (file label
    // `(commit <sha> metadata)`) keep their private/default severity: every
    // commit carries an author email, so upgrading it would make any
    // public-repo delivery impossible. Commit message/body findings
    // (`(commit <sha> message)`) and all content/PR findings still upgrade.
    if (typeof f.file === 'string' && f.file.endsWith('metadata)')) return f;
    return (PUBLIC_STRICT_TYPES.has(f.type) && f.severity === 'medium')
      ? { ...f, severity: 'high' }
      : f;
  });
}

function resolveVisibility(options = {}) {
  if (options.publicRepo === true || options.public === true) return 'public';
  const v = String(options.visibility || options.repoVisibility || '').toLowerCase();
  return v === 'public' ? 'public' : 'private';
}

const SENSITIVE_FILE_PATTERNS = [
  { name: 'Root or nested .env file', regex: /(^|\/)\.env$/, severity: 'high' },
  { name: 'Environment secrets file (.env.*)', regex: /(^|\/)\.env\.(?!example$)[^/\\]+$/, severity: 'high' },
  { name: 'PKCS#12 certificate/key bundle', regex: /\.(pfx|p12)$/i, severity: 'high' },
  { name: 'Secrets configuration file', regex: /(^|\/)secrets\.ya?ml$/i, severity: 'high' },
  { name: 'Credentials file', regex: /(^|\/)credentials\.(json|toml)$/i, severity: 'high' },
  { name: 'SSH private key file', regex: /(^|\/)id_(rsa|ecdsa|ed25519)$/i, severity: 'high' },
  { name: 'Certificate or key file', regex: /\.(pem|key)$/i, severity: 'medium' },
  { name: 'npm credentials file (.npmrc)', regex: /(^|\/)\.npmrc$/i, severity: 'high' },
  { name: 'Netrc credentials file (.netrc)', regex: /(^|\/)\.netrc$/i, severity: 'high' },
  { name: 'PyPI credentials file (.pypirc)', regex: /(^|\/)\.pypirc$/i, severity: 'high' },
  { name: 'Kubeconfig file', regex: /(^|\/)kubeconfig$|(^|\/)\.kube\/config$/i, severity: 'high' },
  { name: 'Terraform state file', regex: /\.tfstate(?:\.backup)?$/i, severity: 'high' },
  { name: 'Service account credentials file', regex: /(service[-_]?account[^/]*|[^/]*service[-_]?account)\.json$/i, severity: 'high' },
  { name: 'AWS credentials file', regex: /(^|\/)\.aws\/credentials$/i, severity: 'high' },
  { name: 'Azure credentials file', regex: /(^|\/)\.azure\/.*credentials/i, severity: 'high' }
];

const RECOMMENDED_GITIGNORE = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.pfx',
  '*.p12',
  'secrets.yml',
  'credentials.json',
  '.aws/',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '*.tfstate',
  '*service-account*.json'
];

const SCANNABLE_EXTENSIONS = new Set([
  '.env', '.json', '.yml', '.yaml', '.toml', '.xml', '.ini', '.cfg', '.conf', '.properties',
  '.sh', '.bash', '.ps1', '.py', '.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx', '.cs', '.java', '.go', '.rb',
  '.php', '.tf', '.md', '.txt'
]);

function parseArgs(args) {
  const result = {
    subcommand: 'scan',
    staged: false,
    json: false,
    root: null,
    failOn: 'high',
    base: null,
    head: null,
    range: null,
    metadata: false,
    branchName: null,
    prTitle: null,
    prBody: null,
    visibility: null,
    publicRepo: false,
    files: null,
    excludeStateDir: false
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === 'scan') {
      result.subcommand = 'scan';
    } else if (arg === '--staged') {
      result.staged = true;
    } else if (arg === '--json') {
      result.json = true;
    } else if (arg === '--root') {
      result.root = args[++i];
    } else if (arg.startsWith('--root=')) {
      result.root = arg.slice(7);
    } else if (arg === '--fail-on') {
      result.failOn = (args[++i] || 'high').toLowerCase();
    } else if (arg.startsWith('--fail-on=')) {
      result.failOn = arg.slice(10).toLowerCase();
    } else if (arg === '--base') {
      result.base = args[++i];
    } else if (arg.startsWith('--base=')) {
      result.base = arg.slice(7);
    } else if (arg === '--head') {
      result.head = args[++i];
    } else if (arg.startsWith('--head=')) {
      result.head = arg.slice(7);
    } else if (arg === '--range') {
      result.range = args[++i];
    } else if (arg.startsWith('--range=')) {
      result.range = arg.slice(8);
    } else if (arg === '--metadata') {
      result.metadata = true;
    } else if (arg === '--branch-name' || arg === '--branch') {
      result.branchName = args[++i];
    } else if (arg.startsWith('--branch-name=')) {
      result.branchName = arg.slice(14);
    } else if (arg === '--pr-title') {
      result.prTitle = args[++i];
    } else if (arg.startsWith('--pr-title=')) {
      result.prTitle = arg.slice(11);
    } else if (arg === '--pr-body' || arg === '--body') {
      result.prBody = args[++i];
    } else if (arg.startsWith('--pr-body=')) {
      result.prBody = arg.slice(10);
    } else if (arg === '--visibility') {
      result.visibility = args[++i];
    } else if (arg.startsWith('--visibility=')) {
      result.visibility = arg.slice(13);
    } else if (arg === '--files') {
      result.files = String(args[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--files=')) {
      result.files = arg.slice(8).split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--exclude-state-dir') {
      result.excludeStateDir = true;
    } else if (arg === '--public-repo' || arg === '--public') {
      result.publicRepo = true;
      result.visibility = 'public';
    } else if (arg === '-h' || arg === '--help') {
      result.subcommand = 'help';
    }
  }

  return result;
}

function scanTextLines(text, sourceFile, findings, pragma, maxHits, lineOffset = 1) {
  const lines = String(text == null ? '' : text).split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    if (findings.length >= maxHits) break;
    const line = lines[idx];
    if (line.toLowerCase().includes(pragma)) continue;
    if (/EXAMPLE|\[REDACTED\]|wJalrXUtnFEMI\/K7MDENG/i.test(line)) continue;
    // A line can yield multiple type findings but never raw values.
    for (const pat of ALL_PATTERNS) {
      const m = line.match(pat.regex);
      if (!m) continue;
      if (pat.validate && !pat.validate(m[0])) continue;
      findings.push({ file: normalizePath(sourceFile || '(input)'), line: lineOffset + idx, type: pat.name, severity: pat.severity });
      if (findings.length >= maxHits) break;
    }
  }
  return findings;
}

function scanText(text, sourceFile = '(input)', options = {}) {
  const pragma = (options.pragma || process.env.SECURITY_SCAN_IGNORE_PRAGMA || 'allowlist secret').toLowerCase();
  const maxHits = parseInt(options.maxHits || process.env.SECURITY_SCAN_MAX_HITS || '50', 10) || 50;
  const findings = applyVisibilityPolicy(
    scanTextLines(text, sourceFile, [], pragma, maxHits),
    resolveVisibility(options)
  );
  return findings;
}

function parseDiffHunks(diffText) {
  const lines = diffText.split('\n');
  const results = [];
  let currentFile = null;
  let currentNewLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (match) {
        currentFile = match[2];
      }
    } else if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
    } else if (line.startsWith('@@ ')) {
      // @@ -start,count +start,count @@
      const m = line.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        currentNewLine = parseInt(m[1], 10);
      }
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      results.push({
        file: currentFile || '(staged-diff)',
        line: currentNewLine,
        content: line.slice(1)
      });
      currentNewLine++;
    } else if (!line.startsWith('-')) {
      currentNewLine++;
    }
  }

  return results;
}

function scan(options = {}) {
  const root = options.root ? path.resolve(options.root) : findProjectRoot(process.cwd());
  const staged = Boolean(options.staged);
  const failOn = options.failOn === 'medium' ? 'medium' : 'high';
  const maxHits = parseInt(process.env.SECURITY_SCAN_MAX_HITS || '50', 10) || 50;
  const pragma = (process.env.SECURITY_SCAN_IGNORE_PRAGMA || 'allowlist secret').toLowerCase();

  const findings = [];
  const advisories = [];
  const visibility = resolveVisibility(options);
  const rangeSpec = options.range || (options.base ? `${options.base}..${options.head || 'HEAD'}` : null);
  const rangeMode = Boolean(rangeSpec);
  // Explicit file-list mode (task-finish gate): scan exactly the caller's
  // changed files instead of the whole worktree, so generated run artifacts
  // and legacy tracked files outside the change cannot block the checkpoint.
  // Project-wide scans (no `files` option) are unchanged and still report
  // legacy artifacts.
  const requestedFiles = Array.isArray(options.files) ? options.files : (Array.isArray(options.fileList) ? options.fileList : null);
  const filesMode = Boolean(requestedFiles) && !rangeMode;
  const explicitFiles = filesMode ? [...new Set(requestedFiles
    .filter(f => typeof f === 'string' && f.trim())
    .map(f => {
      const raw = normalizePath(f.trim());
      if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
        const rel = normalizePath(path.relative(root, path.resolve(raw)));
        return rel && rel !== '..' && !rel.startsWith('../') ? rel : null;
      }
      const rel = raw.replace(/^\.\//, '');
      return rel && rel !== '..' && !rel.startsWith('../') && !rel.split('/').includes('..') ? rel : null;
    })
    .filter(Boolean))] : [];
  const scanModeLabel = filesMode ? 'files' : (rangeMode ? 'range' : (staged ? 'staged' : 'worktree'));
  const addExtraInputs = () => {
    const branchName = options.branchName || options.branch || null;
    if (branchName && findings.length < maxHits) scanTextLines(String(branchName), '(branch name)', findings, pragma, maxHits);
    const prTitle = options.prTitle || options.title || null;
    if (prTitle && findings.length < maxHits) scanTextLines(String(prTitle), '(pr title)', findings, pragma, maxHits);
    const prBody = options.prBody || options.body || null;
    if (prBody && findings.length < maxHits) scanTextLines(String(prBody), '(pr body)', findings, pragma, maxHits);
    const freeText = options.text || null;
    if (freeText && findings.length < maxHits) scanTextLines(String(freeText), options.textName || '(input)', findings, pragma, maxHits);
  };

  try {
    // 1. Check git availability
    const gitCheck = spawnSync('git', ['--version'], { cwd: root, encoding: 'utf8' });
    if (gitCheck.error || gitCheck.status !== 0) {
      throw new Error(`Git is required for security scan but failed to execute: ${gitCheck.error ? gitCheck.error.message : 'exit ' + gitCheck.status}`);
    }

    // 2. Sensitive file check
    let fileList = [];
    // Worktree scans skip untracked runtime artifacts under the resolved
    // state dir (this run's prompts/state, excluded from delivery while
    // includeStateArtifacts is false): they are generated, never committed,
    // and pre-normalization copies carry absolute developer paths that would
    // block every checkpoint. Tracked legacy state artifacts stay in scope by
    // default and keep being reported (AC7). Opt-in excludeStateDir (CLI
    // --exclude-state-dir) additionally skips tracked files under stateDir
    // for pipeline worktree gates without changing the standalone contract;
    // staged/range/files modes are unaffected.
    const untrackedFiles = new Set();
    const excludeStateDir = Boolean(options.excludeStateDir);
    const stateRelDir = resolveStateRelDir(root);
    const isStateArtifact = (f) => {
      const n = normalizePath(f);
      return stateRelDir && (n === stateRelDir || n.startsWith(stateRelDir + '/'))
        && (excludeStateDir || untrackedFiles.has(n));
    };
    if (filesMode) {
      fileList = explicitFiles;
    } else if (rangeMode) {
      const rangeFiles = spawnSync('git', ['log', '--name-only', '--pretty=format:', rangeSpec], {
        cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
      });
      if (rangeFiles.error || rangeFiles.status !== 0) {
        throw new Error(`Failed to list branch-range files: ${rangeFiles.stderr || rangeFiles.error?.message}`);
      }
      fileList = [...new Set((rangeFiles.stdout || '').split('\n').map(l => l.trim().replace(/\r$/, '')).filter(Boolean))];
    } else if (staged) {
      const stagedList = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], {
        cwd: root,
        encoding: 'utf8'
      });
      if (stagedList.error || stagedList.status !== 0) {
        throw new Error(`Failed to list staged files: ${stagedList.stderr || stagedList.error?.message}`);
      }
      fileList = (stagedList.stdout || '').split('\n').map(l => l.trim().replace(/\r$/, '')).filter(Boolean);
      if (fileList.length === 0) {
        addExtraInputs();
        if (findings.length === 0) {
          return {
            exitCode: 0,
            root: '{projectRoot}',
            staged: true,
            empty: true,
            visibility,
            mode: scanModeLabel,
            findings: [],
            advisories: [],
            severityCounts: { high: 0, medium: 0, advisory: 0 },
            message: 'No staged files. Nothing to scan.'
          };
        }
      }
    } else {
      const listGitFiles = (extraArgs, label) => {
        const proc = spawnSync('git', ['ls-files', ...extraArgs], {
          cwd: root,
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024
        });
        if (proc.error || proc.status !== 0) {
          throw new Error(`Failed to list repository files (${label}): ${proc.stderr || proc.error?.message}`);
        }
        return (proc.stdout || '').split('\n').map(l => l.trim().replace(/\r$/, '')).filter(Boolean);
      };
      const trackedList = listGitFiles(['--cached'], 'tracked');
      const untrackedList = listGitFiles(['--others', '--exclude-standard'], 'untracked');
      for (const f of untrackedList) untrackedFiles.add(normalizePath(f));
      fileList = [...trackedList, ...untrackedList];
    }

    for (const f of fileList) {
      if (isStateArtifact(f)) continue;
      const normF = normalizePath(f);
      for (const pattern of SENSITIVE_FILE_PATTERNS) {
        if (pattern.regex.test(normF)) {
          findings.push({
            file: normF,
            line: 1,
            type: pattern.name,
            severity: pattern.severity
          });
          break;
        }
      }
      if (findings.length >= maxHits) break;
    }

    // 3. Pattern scanning
    if (rangeMode) {
      const rangeProc = spawnSync('git', ['log', '--patch', '-U0', '--reverse', rangeSpec], {
        cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
      });
      if (rangeProc.error || rangeProc.status !== 0) {
        throw new Error(`Failed to read branch-range diff: ${rangeProc.stderr || rangeProc.error?.message}`);
      }
      for (const item of parseDiffHunks(rangeProc.stdout || '')) {
        scanTextLines(item.content, normalizePath(item.file), findings, pragma, maxHits, item.line || 1);
        if (findings.length >= maxHits) break;
      }
      // Commit metadata (message, author, committer) for every commit in range.
      const metaProc = spawnSync('git', ['log', '--reverse', `--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1f%b%x1e`, rangeSpec], {
        cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
      });
      if (metaProc.error || metaProc.status !== 0) {
        throw new Error(`Failed to read commit metadata: ${metaProc.stderr || metaProc.error?.message}`);
      }
      for (const record of String(metaProc.stdout || '').split('\x1e')) {
        const parts = record.replace(/^\s+/, '').split('\x1f');
        if (parts.length < 2) continue;
        const short = String(parts[0] || '').slice(0, 7) || 'commit';
        parts.slice(1).forEach((field, fieldIdx) => {
          // Fields 0-3 are structured author/committer name+email identity;
          // fields 4+ are subject/body (message). Visibility policy treats
          // identity fields differently (see applyVisibilityPolicy).
          const label = fieldIdx < 4 ? `(commit ${short} metadata)` : `(commit ${short} metadata message)`;
          if (field && findings.length < maxHits) scanTextLines(field, label, findings, pragma, maxHits);
        });
        if (findings.length >= maxHits) break;
      }
      addExtraInputs();
    } else if (staged && !filesMode) {
      const diffProc = spawnSync('git', ['diff', '--cached', '-U0', '--diff-filter=ACM'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
      });
      if (diffProc.error || diffProc.status !== 0) {
        throw new Error(`Failed to read staged diff: ${diffProc.stderr || diffProc.error?.message}`);
      }
      const addedLines = parseDiffHunks(diffProc.stdout || '');
      for (const item of addedLines) {
        scanTextLines(item.content, normalizePath(item.file), findings, pragma, maxHits, item.line || 1);
        if (findings.length >= maxHits) break;
      }
      addExtraInputs();
    } else {
      // Worktree scan
      for (const relFile of fileList) {
        if (findings.length >= maxHits) break;
        if (isStateArtifact(relFile)) continue;
        const ext = path.extname(relFile).toLowerCase();
        const base = path.basename(relFile).toLowerCase();
        const dotfile = ['.env', '.npmrc', '.netrc', '.pypirc', '.gitconfig'].some(p => base.startsWith(p));
        if (!filesMode && !SCANNABLE_EXTENSIONS.has(ext) && !dotfile && !base.endsWith('.tfstate')) continue;

        const fullPath = path.join(root, relFile);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile() || stat.size > 512 * 1024) continue;
          const content = fs.readFileSync(fullPath, 'utf8');
          if (content.includes('\0')) continue;
          scanTextLines(content, normalizePath(relFile), findings, pragma, maxHits);
        } catch (err) {
          // File read error, skip unreadable file
        }
      }
      if (options.metadata && findings.length < maxHits) {
        const metaProc = spawnSync('git', ['log', '-1', '--format=%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1f%b'], {
          cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
        });
        if (metaProc.error || metaProc.status !== 0) {
          throw new Error(`Failed to read commit metadata: ${metaProc.stderr || metaProc.error?.message}`);
        }
        String(metaProc.stdout || '').split('\x1f').forEach((field, fieldIdx) => {
          const label = fieldIdx < 4 ? '(commit metadata)' : '(commit metadata message)';
          if (field) scanTextLines(field, label, findings, pragma, maxHits);
        });
      }
      addExtraInputs();
    }

    // 4. .gitignore advisories (AC18)
    const gitignorePath = path.join(root, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      const gi = fs.readFileSync(gitignorePath, 'utf8')
        .split('\n')
        .map(l => l.trim().replace(/\r$/, '').replace(/^\//, ''));
      for (const entry of RECOMMENDED_GITIGNORE) {
        if (!gi.includes(entry)) {
          advisories.push(`Recommended ignore rule '${entry}' not found in .gitignore`);
        }
      }
    }

    const finalFindings = [...applyVisibilityPolicy(findings, visibility)];
    findings.length = 0;
    findings.push(...finalFindings);
    const severityCounts = {
      high: findings.filter(f => f.severity === 'high').length,
      medium: findings.filter(f => f.severity === 'medium').length,
      advisory: advisories.length
    };

    let exitCode = 0;
    if (failOn === 'medium') {
      if (severityCounts.high > 0 || severityCounts.medium > 0) exitCode = 1;
    } else {
      if (severityCounts.high > 0) exitCode = 1;
    }

    return {
      exitCode,
      root: '{projectRoot}',
      staged,
      visibility,
      mode: scanModeLabel,
      findings,
      advisories,
      severityCounts,
      message: exitCode === 0 ? 'Security leak scan passed.' : 'Security leak scan detected blocking findings.'
    };
  } catch (err) {
    emitMonitorErrorEvent({
      skill: 'sdw-security-checks',
      eventType: 'skill_anomaly',
      severity: 'error',
      category: 'skill_anomaly',
      commandOrTool: staged ? 'scan --staged' : 'scan',
      exitCode: 2,
      message: `Scanner failure: ${redactText(err.message)}`,
    }, { root });
    // Fail closed (AC9)
    return {
      exitCode: 2,
      root: '{projectRoot}',
      staged,
      visibility,
      mode: scanModeLabel,
      findings: [],
      advisories: [],
      severityCounts: { high: 0, medium: 0, advisory: 0 },
      error: redactText(err.message),
      message: `Scanner failure: ${redactText(err.message)}`
    };
  }
}

function runCli(args = process.argv.slice(2)) {
  const options = parseArgs(args);

  if (options.subcommand === 'help') {
    console.log(`Usage: node sdw_security_checks.cjs scan [options]

Deterministic pre-commit secrets, credentials, and PII leak scanner.

Subcommands:
  scan                   Scan repository or staged changes for secrets & leaks

Options:
  --staged               Restrict scan to added lines in staged diff (git diff --cached)
  --base <ref>           Base ref for branch-range scan (with --head, default HEAD)
  --head <ref>           Head ref for branch-range scan
  --range <base..head>   Branch range to scan (added lines across commits)
  --metadata             Also scan commit message/author/committer metadata
  --branch-name <name>   Scan a branch name as input
  --pr-title <text>      Scan PR title input
  --pr-body <text>       Scan PR body input
  --files <a,b,...>      Scan only these project-relative files (task-checkpoint gate)
  --exclude-state-dir    Skip tracked files under stateDir in worktree scans
  --visibility <public|private>  Repository visibility policy (default private)
  --public-repo          Shorthand for --visibility public
  --json                 Output structured JSON findings report
  --root <dir>           Specify project root directory
  --fail-on <high|medium> Fail threshold (default: high)
  -h, --help             Show this help message
`);
    return 0;
  }

  const result = scan(options);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return result.exitCode;
  }

  console.log(`[sdw-security-checks] Scanning {projectRoot} (${result.mode || (result.staged ? 'staged diff' : 'worktree')})...`);
  if (result.empty) {
    console.log('No staged files. Nothing to scan.');
    return 0;
  }

  if (result.exitCode === 2) {
    console.error(`[sdw-security-checks] Error: ${result.error}`);
    return 2;
  }

  const high = result.findings.filter(f => f.severity === 'high');
  const medium = result.findings.filter(f => f.severity === 'medium');

  console.log('\n==================================================');
  console.log('       S D W   S E C U R I T Y   G A T E          ');
  console.log('==================================================\n');

  if (high.length === 0 && medium.length === 0) {
    console.log('No secret or credential leaks detected.');
  } else {
    if (high.length > 0) {
      console.log(`HIGH - Blocking findings (must resolve before commit: ${high.length}):`);
      console.log('| File | Line | Type | Severity |');
      console.log('|------|------|------|----------|');
      for (const f of high) {
        console.log(`| ${f.file} | ${f.line} | ${f.type} | HIGH |`);
      }
      console.log('');
    }
    if (medium.length > 0) {
      console.log(`MEDIUM - Warnings (review recommended: ${medium.length}):`);
      console.log('| File | Line | Type | Severity |');
      console.log('|------|------|------|----------|');
      for (const f of medium) {
        console.log(`| ${f.file} | ${f.line} | ${f.type} | MEDIUM |`);
      }
      console.log('');
    }
  }

  if (result.advisories && result.advisories.length > 0) {
    console.log('.gitignore Advisories:');
    result.advisories.forEach(adv => console.log(`  - ${adv}`));
    console.log('');
  }

  console.log('==================================================\n');
  return result.exitCode;
}

if (require.main === module) {
  const code = runCli(process.argv.slice(2));
  process.exit(code);
}

module.exports = {
  scan,
  scanText,
  parseArgs,
  parseDiffHunks,
  runCli,
  redactText,
  resolveStateRelDir,
  applyVisibilityPolicy,
  resolveVisibility,
  luhnValid,
  SECRET_PATTERNS,
  MACHINE_PATTERNS,
  PII_PATTERNS,
  ALL_PATTERNS,
  SENSITIVE_FILE_PATTERNS,
  RECOMMENDED_GITIGNORE
};
