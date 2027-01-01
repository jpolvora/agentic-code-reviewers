#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function stripMatchingSurroundingQuotes(value) {
  const trimmed = String(value == null ? '' : value).trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function findProjectRoot(startDir) {
  let curr = path.resolve(startDir || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(curr, '.sdw')) ||
        fs.existsSync(path.join(curr, '.git')) ||
        fs.existsSync(path.join(curr, 'skills')) ||
        fs.existsSync(path.join(curr, 'package.json'))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return path.resolve(startDir || process.cwd());
}

function parseArgs(args) {
  const result = {
    subcommand: null,
    specFile: null,
    slug: null,
    title: null,
    avoid: null,
    action: null,
    layer: 'general',
    root: null,
    json: false
  };

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') {
      result.json = true;
    } else if (arg === '--root') {
      result.root = args[++i];
    } else if (arg.startsWith('--root=')) {
      result.root = arg.slice(7);
    } else if (arg === '--slug') {
      result.slug = args[++i];
    } else if (arg.startsWith('--slug=')) {
      result.slug = arg.slice(7);
    } else if (arg === '--title') {
      result.title = args[++i];
    } else if (arg.startsWith('--title=')) {
      result.title = arg.slice(8);
    } else if (arg === '--avoid') {
      result.avoid = args[++i];
    } else if (arg.startsWith('--avoid=')) {
      result.avoid = arg.slice(8);
    } else if (arg === '--action') {
      result.action = args[++i];
    } else if (arg.startsWith('--action=')) {
      result.action = arg.slice(9);
    } else if (arg === '--layer') {
      result.layer = args[++i];
    } else if (arg.startsWith('--layer=')) {
      result.layer = arg.slice(8);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }

  result.subcommand = positional[0] || null;
  result.specFile = positional[1] || null;

  return result;
}

/**
 * Subcommand: doctor
 * Audits skills for context line budget (<= 150 lines; sdw-rules <= 80) and cross-references to sdw-rules.
 */
function cmdDoctor(options) {
  const root = path.resolve(options.root || findProjectRoot());
  // Canonical skills/ wins when present (upstream repo); a fresh skeleton
  // provisions skills only vendored under .agents/skills/, so fall back there.
  const canonicalSkillsDir = path.join(root, 'skills');
  const consumerSkillsDir = path.join(root, '.agents', 'skills');
  const skillsDir = fs.existsSync(canonicalSkillsDir)
    ? canonicalSkillsDir
    : (fs.existsSync(consumerSkillsDir) ? consumerSkillsDir : canonicalSkillsDir);
  const violations = [];
  const checkedSkills = [];

  if (!fs.existsSync(skillsDir)) {
    return {
      passed: false,
      error: `Skills directory not found at ${normalizePath(skillsDir)}`,
      checkedSkills: [],
      violations: [{ skill: 'skills', rule: 'dir_exists', message: 'skills directory does not exist' }]
    };
  }

  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillName = entry.name;
    const skillMdPath = path.join(skillsDir, skillName, 'SKILL.md');
    
    if (!fs.existsSync(skillMdPath)) {
      violations.push({
        skill: skillName,
        rule: 'skill_md_exists',
        message: `Missing SKILL.md in ${skillName}`
      });
      continue;
    }

    const content = fs.readFileSync(skillMdPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const lineCount = lines.length;
    const skillInfo = { name: skillName, lineCount, referencesRules: false, hasBanner: false };

    // 1. Line budget check (<= maxLines lines)
    const maxLines = skillName === 'sdw-rules' ? SKILL_AUDIT_BUDGETS.rulesSkillMdMaxLines : SKILL_AUDIT_BUDGETS.skillMdMaxLines;
    if (lineCount > maxLines) {
      violations.push({
        skill: skillName,
        rule: 'line_budget_exceeded',
        message: `SKILL.md in "${skillName}" exceeds ${maxLines} lines (${lineCount} lines)`
      });
    }

    // 2. Announcement banner check
    if (/>\s*When this skill is loaded,\s*output/i.test(content)) {
      skillInfo.hasBanner = true;
    } else {
      violations.push({
        skill: skillName,
        rule: 'missing_announcement_banner',
        message: `SKILL.md in "${skillName}" is missing required announcement banner`
      });
    }

    // 3. Product-skill purity: no root harness document tokens in SKILL.md prose.
    const harnessDocRe = /\b(AGENTS|README|GLOSSARY|FEATURES)\.md\b/gi;
    lines.forEach((lineText, idx) => {
      for (const match of String(lineText).matchAll(harnessDocRe)) {
        violations.push({
          skill: skillName,
          rule: 'harness_document_reference',
          line: idx + 1,
          message: `SKILL.md in "${skillName}" (skills/${skillName}/SKILL.md) at line ${idx + 1} references root harness document "${match[0]}"`
        });
      }
    });

    // 4. Every skill except sdw-rules must reference the shared rules skill.
    if (skillName !== 'sdw-rules') {
      if (/sdw-rules/i.test(content)) {
        skillInfo.referencesRules = true;
      } else {
        violations.push({
          skill: skillName,
          rule: 'missing_rules_reference',
          message: `Skill "${skillName}" does not reference "sdw-rules"`
        });
      }
    } else if (/sdw-rules/i.test(content)) {
      skillInfo.referencesRules = true;
    }

    checkedSkills.push(skillInfo);
  }

  const passed = violations.length === 0;

  return {
    passed,
    checkedSkillsCount: checkedSkills.length,
    checkedSkills,
    violationsCount: violations.length,
    violations,
    summary: passed
      ? `sdw-rules doctor passed: ${checkedSkills.length} skills verified with 0 violations.`
      : `sdw-rules doctor failed: ${violations.length} violations found across ${checkedSkills.length} skills.`
  };
}

/**
 * Subcommand: audit-skills (spec 00399)
 * Deterministic per-skill inventory (SKILL.md, references/, templates/,
 * scripts/) with size/verbosity metrics, a pass/fail verdict against the
 * budgets below, semantic-duplication findings with line ranges and a
 * canonical-owner candidate, and the explicit-step rubric for weaker-model
 * adherence. Canonical owners, allowlisted repeats, and the rubric rationale
 * live in references/skill_source_of_truth.md.
 */
const SKILL_AUDIT_BUDGETS = {
  skillMdMaxLines: 150,
  rulesSkillMdMaxLines: 80,
  skillMdMaxBytes: 32768,
  skillMdMaxWords: 4000,
  duplicateMinChars: 80,
  duplicateMinWords: 8
};

// Intentional repeats: matched against the normalized line. The version
// directive is required by scripts/verify_skills.cjs in every SKILL.md, so
// it is kept at each point of use; the dispatch-model sentence is a
// high-stakes checklist weaker models must see where they act.
const SKILL_AUDIT_ALLOWLIST = [
  {
    id: 'tier1-version-directive',
    match: 'read version from package.json',
    canonicalOwner: 'skills/sdw-rules/SKILL.md',
    action: 'keep-intentionally',
    reason: 'Tier 1 authoring standard requires the version directive in every SKILL.md (enforced by scripts/verify_skills.cjs); repeated at point of use, not drift.'
  },
  {
    id: 'dispatch-model-envelope',
    match: 'honor the resolved model passed in the dispatch envelope',
    canonicalOwner: 'skills/sdw-rules/SKILL.md',
    action: 'keep-intentionally',
    reason: 'High-stakes dispatch checklist repeated at each point of use so weaker models do not skip model resolution; wording must stay identical.'
  }
];

// sdw-verify is LLM-driven by contract (its SKILL.md: no mandatory
// deterministic probe scripts); exact commands are replaced by the explicit
// approval/probe steps. Recorded here so the exemption is auditable, not silent.
const SKILL_AUDIT_COMMAND_EXEMPT = {
  'sdw-verify': 'LLM-driven skill with no mandatory deterministic scripts by contract; ordered approval and probe steps are the exact commands.'
};

function collectSkillFiles(dir, predicate) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSkillFiles(full, predicate));
    else if (entry.isFile() && predicate(entry.name)) out.push(full);
  }
  return out;
}

function skillFileMetrics(absPath, root) {
  const content = fs.readFileSync(absPath, 'utf8');
  return {
    file: normalizePath(path.relative(root, absPath)),
    lines: content.split(/\r?\n/).length,
    bytes: Buffer.byteLength(content, 'utf8'),
    words: (content.match(/\S+/g) || []).length
  };
}

function normalizeSkillLine(line) {
  return String(line || '')
    .trim()
    .replace(/^[-*#>\d.)\s]+/, '')
    .replace(/[`*_]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function explicitStepRubric(content, skillName) {
  const exempt = SKILL_AUDIT_COMMAND_EXEMPT[skillName] || null;
  const rubric = {
    intent: /^description:\s*\S+/m.test(content),
    orderedSteps: /^\s*\d+[.)]\s+/m.test(content) || /^#{1,4}\s+Step\s+\d+/im.test(content) || /##\s*Steps/i.test(content),
    doneWhen: /Done when:/i.test(content),
    exactCommands: exempt ? true : (/`(?:node|npm)\s[^`]+`/.test(content) || /^\s*node\s+\S+\.cjs/m.test(content) || /scripts\/[\w./-]+\.cjs/.test(content)),
    prohibitions: /\b(never|must not|do not|forbidden|prohibited)\b/i.test(content),
    negativeScenarios: /\b(negative|failure|fail|fails|failed|stop|halt|error|missing|invalid|timeout|unreadable|blocked|declin\w*)\b/i.test(content)
  };
  if (exempt) rubric.exactCommandsExemption = exempt;
  rubric.missing = Object.keys(rubric).filter(k => k !== 'missing' && k !== 'exactCommandsExemption' && rubric[k] !== true);
  return rubric;
}

function cmdAuditSkills(options) {
  const root = path.resolve((options && options.root) || findProjectRoot());
  const canonicalSkillsDir = path.join(root, 'skills');
  const consumerSkillsDir = path.join(root, '.agents', 'skills');
  const skillsDir = fs.existsSync(canonicalSkillsDir) ? canonicalSkillsDir
    : (fs.existsSync(consumerSkillsDir) ? consumerSkillsDir : canonicalSkillsDir);
  const budgets = SKILL_AUDIT_BUDGETS;
  const violations = [];
  const skills = [];
  const lineIndex = new Map(); // normalized line -> [{file,line,skill}]

  if (!fs.existsSync(skillsDir)) {
    return { passed: false, budgets, skills: [], duplicates: [], violations: [{ skill: 'skills', rule: 'dir_exists', message: 'skills directory does not exist' }], summary: 'skill audit failed: skills directory does not exist.' };
  }

  const skillNames = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => e.name).sort();

  for (const skillName of skillNames) {
    const skillDir = path.join(skillsDir, skillName);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    const groups = {};
    for (const kind of ['references', 'templates', 'scripts']) {
      const files = collectSkillFiles(path.join(skillDir, kind), () => true);
      const ms = files.map(f => skillFileMetrics(f, root));
      groups[kind] = {
        files: ms.length,
        lines: ms.reduce((s, m) => s + m.lines, 0),
        bytes: ms.reduce((s, m) => s + m.bytes, 0),
        words: ms.reduce((s, m) => s + m.words, 0)
      };
    }
    if (!fs.existsSync(skillMdPath)) {
      violations.push({ skill: skillName, rule: 'skill_md_exists', message: `Missing SKILL.md in ${skillName}` });
      skills.push({ name: skillName, skillMd: null, groups, totals: { files: 0, lines: 0, bytes: 0, words: 0 }, rubric: null, verdict: 'fail' });
      continue;
    }
    const content = fs.readFileSync(skillMdPath, 'utf8');
    const skillMd = skillFileMetrics(skillMdPath, root);
    const maxLines = skillName === 'sdw-rules' ? budgets.rulesSkillMdMaxLines : budgets.skillMdMaxLines;
    if (skillMd.lines > maxLines) violations.push({ skill: skillName, rule: 'skill_md_budget_exceeded', message: `SKILL.md in "${skillName}" is ${skillMd.lines} lines (budget ${maxLines})` });
    if (skillMd.bytes > budgets.skillMdMaxBytes) violations.push({ skill: skillName, rule: 'skill_md_budget_exceeded', message: `SKILL.md in "${skillName}" is ${skillMd.bytes} bytes (budget ${budgets.skillMdMaxBytes})` });
    if (skillMd.words > budgets.skillMdMaxWords) violations.push({ skill: skillName, rule: 'skill_md_budget_exceeded', message: `SKILL.md in "${skillName}" is ${skillMd.words} words (budget ${budgets.skillMdMaxWords})` });

    const rubric = explicitStepRubric(content, skillName);
    if (rubric.missing.length > 0) {
      violations.push({ skill: skillName, rule: 'explicit_step_missing', message: `SKILL.md in "${skillName}" is missing explicit-step rubric item(s): ${rubric.missing.join(', ')}` });
    }

    // Index instruction prose for cross-skill duplication (SKILL.md + refs + templates).
    const proseFiles = [skillMdPath,
      ...collectSkillFiles(path.join(skillDir, 'references'), n => n.endsWith('.md')),
      ...collectSkillFiles(path.join(skillDir, 'templates'), n => n.endsWith('.md'))];
    for (const abs of proseFiles) {
      const rel = normalizePath(path.relative(root, abs));
      fs.readFileSync(abs, 'utf8').split(/\r?\n/).forEach((lineText, idx) => {
        const norm = normalizeSkillLine(lineText);
        if (norm.length >= budgets.duplicateMinChars && norm.split(' ').length >= budgets.duplicateMinWords) {
          if (!lineIndex.has(norm)) lineIndex.set(norm, []);
          lineIndex.get(norm).push({ file: rel, line: idx + 1, skill: skillName });
        }
      });
    }

    const totals = {
      files: 1 + groups.references.files + groups.templates.files + groups.scripts.files,
      lines: skillMd.lines + groups.references.lines + groups.templates.lines + groups.scripts.lines,
      bytes: skillMd.bytes + groups.references.bytes + groups.templates.bytes + groups.scripts.bytes,
      words: skillMd.words + groups.references.words + groups.templates.words + groups.scripts.words
    };
    skills.push({ name: skillName, skillMd, groups, totals, rubric, verdict: 'pending' });
  }

  const duplicates = [];
  for (const [norm, locations] of [...lineIndex.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const ownerSkills = new Set(locations.map(l => l.skill));
    if (ownerSkills.size < 2) continue;
    const allow = SKILL_AUDIT_ALLOWLIST.find(a => norm.includes(a.match));
    const sdwRulesLoc = locations.find(l => l.skill === 'sdw-rules');
    const canonicalOwnerCandidate = allow ? allow.canonicalOwner
      : (sdwRulesLoc ? sdwRulesLoc.file : [...locations].sort((a, b) => (a.file < b.file ? -1 : 1))[0].file);
    duplicates.push({
      kind: 'line',
      text: norm.slice(0, 160),
      locations: locations.map(({ file, line }) => ({ file, line, lineEnd: line })),
      canonicalOwnerCandidate,
      requiredAction: allow ? allow.action : 'deduplicate',
      ...(allow ? { allowlistId: allow.id, reason: allow.reason } : { reason: 'Long instruction line repeated across skills with no allowlist entry; move to the canonical owner and reference it, or allowlist with a keep-intentionally reason.' })
    });
    if (!allow) {
      violations.push({
        skill: [...ownerSkills].sort().join(','),
        rule: 'semantic_duplication',
        message: `Duplicated instruction line (canonical owner candidate: ${canonicalOwnerCandidate}) at ${locations.map(l => `${l.file}:${l.line}`).join(', ')}: "${norm.slice(0, 80)}..."`
      });
    }
  }

  for (const s of skills) {
    s.verdict = violations.some(v => v.skill === s.name || String(v.skill).split(',').includes(s.name)) ? 'fail' : 'pass';
  }
  const passed = violations.length === 0;
  return {
    passed,
    budgets,
    skillsCheckedCount: skills.length,
    skills,
    duplicates,
    duplicatesCount: duplicates.length,
    violationsCount: violations.length,
    violations,
    summary: passed
      ? `skill audit passed: ${skills.length} skills within budgets and explicit-step rubric; ${duplicates.length} allowlisted duplicate group(s), 0 to deduplicate.`
      : `skill audit failed: ${violations.length} violation(s) across ${skills.length} skills; ${duplicates.filter(d => d.requiredAction === 'deduplicate').length} duplicate group(s) require deduplication.`
  };
}

/**
 * Subcommand: audit-spec
 * Scans a spec file for potential scope creep markers or excessive complexity.
 */
function cmdAuditSpec(specPath, options) {
  const root = path.resolve(options.root || findProjectRoot());
  let resolvedPath = path.isAbsolute(specPath) ? specPath : path.resolve(root, specPath);
  
  if (!fs.existsSync(resolvedPath)) {
    const insideSpecs = path.resolve(root, '.sdw', 'specs', specPath);
    if (fs.existsSync(insideSpecs)) {
      resolvedPath = insideSpecs;
    } else if (fs.existsSync(`${insideSpecs}.md`)) {
      resolvedPath = `${insideSpecs}.md`;
    } else {
      return {
        passed: false,
        error: `Specification file not found at: ${specPath}`,
        findings: []
      };
    }
  }

  const content = fs.readFileSync(resolvedPath, 'utf8');
  const findings = [];

  // Check 1: Out of Scope section presence
  if (!/##\s*Out of Scope/i.test(content)) {
    findings.push({
      severity: 'warning',
      rule: 'missing_out_of_scope_section',
      message: 'Specification is missing a dedicated "## Out of Scope" section to bound scope.'
    });
  }

  // Check 2: Unrequested or speculative scope creep markers
  const speculativeKeywords = [
    { pattern: /\b(speculative|speculatively)\b/i, label: 'speculative feature mention' },
    { pattern: /\b(future enhancements?|planned for future)\b/i, label: 'unrequested future expansion' },
    { pattern: /\b(optional extras?|nice to have)\b/i, label: 'scope creep: nice-to-have items' }
  ];

  for (const kw of speculativeKeywords) {
    if (kw.pattern.test(content)) {
      findings.push({
        severity: 'warning',
        rule: 'speculative_scope_marker',
        message: `Found potential scope creep marker: "${kw.label}"`
      });
    }
  }

  // Check 3: Composite acceptance criteria check (anti-pattern: composite criteria)
  const acMatches = content.match(/- AC\d+:([^\r\n]+)/g) || [];
  for (const ac of acMatches) {
    const acText = ac.replace(/^- AC\d+:\s*/, '');
    // Check if AC has multiple clauses like "shall ... and shall ..." or multiple conjunctions
    if (/\bshall\b.+\band\b.+\bshall\b/i.test(acText)) {
      findings.push({
        severity: 'warning',
        rule: 'composite_acceptance_criteria',
        message: `Composite acceptance criteria detected (split into atomic criteria): "${acText.slice(0, 80)}..."`
      });
    }
  }

  // Check 4 (CR-003): mirror the validate_spec invariants gate applicability
  // signal so audit-spec flags applicable imported specs (persisted state,
  // shared files, or cross-skill contracts) that lack the section. Local and
  // already-approved/implemented specs stay outside, as in validate_spec.cjs.
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/);
  const fmValue = (key) => {
    if (!fmMatch) return null;
    const m = fmMatch[1].match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
    return m ? stripMatchingSurroundingQuotes(m[1]) : null;
  };
  const descriptionMatch = content.match(/## Description\s*\n([\s\S]*?)(?=\n## |$)/);
  const acText = [...content.matchAll(/^- AC\d+:.*$/gm)].map((row) => row[0]).join('\n');
  const invariantsApplicable = ['github', 'azure-devops'].includes(fmValue('source'))
    && ['draft', 'awaiting-approval'].includes(fmValue('status'))
    && /(?:persist|state|shared|contract|cross-skill|on-disk|database|multi-step|lifecycle)/i.test(`${descriptionMatch ? descriptionMatch[1] : ''}\n${acText}`);
  if (invariantsApplicable) {
    const heading = '## Invariants & Edge Cases';
    if (!new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(content)) {
      findings.push({
        severity: 'warning',
        rule: 'missing_invariants_section',
        message: 'Specification touches persisted state, shared files, or cross-skill contracts but is missing the "## Invariants & Edge Cases" section (or explicit n/a because <reason>).'
      });
    } else {
      const bodyMatch = content.match(/## Invariants & Edge Cases\s*\n([\s\S]*?)(?=\n## |$)/);
      const body = bodyMatch ? bodyMatch[1].trim() : '';
      if (!body || /^n\/?a$/i.test(body) || /^(?:tbd|todo|placeholder)$/i.test(body)) {
        findings.push({
          severity: 'warning',
          rule: 'invariants_section_empty',
          message: '"## Invariants & Edge Cases" must be non-empty or state n/a because <reason> for specs touching persisted state, shared files, or cross-skill contracts.'
        });
      }
    }
  }

  const hasErrors = findings.some(f => f.severity === 'error');
  const passed = !hasErrors;

  return {
    passed,
    file: normalizePath(path.relative(root, resolvedPath)),
    findingsCount: findings.length,
    findings,
    summary: passed
      ? (findings.length === 0 ? 'Specification scope audit passed with zero findings.' : `Specification scope audit passed with ${findings.length} advisory warning(s).`)
      : `Specification scope audit failed with blocking issues.`
  };
}

/**
 * Subcommand: log-trap
 * Records a verified trap through the central sdw-memory wrapper
 * (vault first, local `.sdw/memory/traps.md` table as fallback).
 */
function cmdLogTrap(options) {
  const root = path.resolve(options.root || findProjectRoot());
  const { slug, title, avoid, action, layer } = options;

  if (!avoid || !action) {
    return {
      success: false,
      error: 'Missing required parameters: both --avoid and --action are mandatory for logging a trap.'
    };
  }

  const trapSlug = slug || 'trap-' + Date.now();
  const trapTitle = title || trapSlug;
  const trapLayer = layer || 'general';
  const today = new Date().toISOString().slice(0, 10);

  // All writes go through sdw-memory when the skill is installed; otherwise
  // fall back to a direct local table append (same schema) so standalone
  // checkouts and hermetic tests never depend on the vault.
  let memoryModule = null;
  try {
    const memScriptPath = path.join(root, 'skills', 'sdw-memory', 'scripts', 'sdw_memory.cjs');
    if (fs.existsSync(memScriptPath)) memoryModule = require(memScriptPath);
  } catch (e) {
    memoryModule = null;
  }

  const trapsFile = (memoryModule && typeof memoryModule.trapsPathFor === 'function')
    ? memoryModule.trapsPathFor(root)
    : path.join(root, '.sdw', 'memory', 'traps.md');

  let memorySynced = false;
  if (memoryModule && typeof memoryModule.recordTrap === 'function') {
    let res;
    try {
      res = memoryModule.recordTrap({ slug: trapSlug, title: trapTitle, avoid, action, layer: trapLayer, root, backend: 'all' });
    } catch (e) {
      return { success: false, error: `sdw-memory record failed: ${e.message}` };
    }
    if (!res || !res.recorded) {
      return { success: false, error: (res && res.reason) || 'sdw-memory refused the trap entry' };
    }
    memorySynced = res.backend === 'ws-memo';
  } else {
    // Sanitize fields for markdown table
    const clean = str => String(str).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

    const row = `| ${clean(trapSlug)} | ${clean(trapTitle)} | ${clean(trapLayer)} | ${clean(avoid)} | ${clean(action)} | ${today} |\n`;

    // Ensure .sdw/memory directory exists
    const memDir = path.join(root, '.sdw', 'memory');
    if (!fs.existsSync(memDir)) {
      fs.mkdirSync(memDir, { recursive: true });
    }

    if (!fs.existsSync(trapsFile)) {
      const header = `# Anti-Regression Traps Log\n\nCentral repository log of behavioral and engineering traps to prevent repeating mistakes.\n\n| Slug | Title | Layer | Avoid | Action | Date |\n|---|---|---|---|---|---|\n`;
      fs.writeFileSync(trapsFile, header + row, 'utf8');
    } else {
      fs.appendFileSync(trapsFile, row, 'utf8');
    }
  }

  return {
    success: true,
    file: normalizePath(path.relative(root, trapsFile)),
    entry: {
      slug: trapSlug,
      title: trapTitle,
      layer: trapLayer,
      avoid,
      action,
      date: today
    },
    memorySynced
  };
}

function main() {
  const args = process.argv.slice(2);
  const options = parseArgs(args);

  if (!options.subcommand) {
    console.error('Usage: sdw_rules.cjs <doctor|audit-skills|audit-spec|log-trap> [options]');
    process.exit(1);
  }

  if (options.subcommand === 'doctor') {
    const result = cmdDoctor(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[sdw-rules doctor] ${result.summary}`);
      if (result.violations.length > 0) {
        for (const v of result.violations) {
          console.error(`  - [${v.rule}] ${v.skill}: ${v.message}`);
        }
      }
    }
    process.exit(result.passed ? 0 : 1);
  } else if (options.subcommand === 'audit-skills') {
    const result = cmdAuditSkills(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[sdw-rules audit-skills] ${result.summary}`);
      for (const s of result.skills) {
        if (s.skillMd) console.log(`  ${s.verdict === 'pass' ? '+' : '!'} ${s.name} (SKILL.md: ${s.skillMd.lines} lines, ${s.skillMd.bytes} bytes, ${s.skillMd.words} words; refs ${s.groups.references.files}, templates ${s.groups.templates.files}, scripts ${s.groups.scripts.files})`);
      }
      for (const d of result.duplicates) {
        console.log(`  ~ [${d.requiredAction}] canonical owner candidate: ${d.canonicalOwnerCandidate}; at ${d.locations.map(l => `${l.file}:${l.line}`).join(', ')}`);
      }
      for (const v of result.violations) console.error(`  - [${v.rule}] ${v.skill}: ${v.message}`);
    }
    process.exit(result.passed ? 0 : 1);
  } else if (options.subcommand === 'audit-spec') {
    if (!options.specFile) {
      console.error('Error: audit-spec requires <specFile>');
      process.exit(1);
    }
    const result = cmdAuditSpec(options.specFile, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[sdw-rules audit-spec] ${result.summary}`);
      if (result.findings && result.findings.length > 0) {
        for (const f of result.findings) {
          console.log(`  * [${f.severity}] ${f.message}`);
        }
      }
    }
    process.exit(result.passed ? 0 : 1);
  } else if (options.subcommand === 'log-trap') {
    const result = cmdLogTrap(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.success) {
        console.log(`[sdw-rules log-trap] Trap recorded in ${result.file}: "${result.entry.title}"`);
      } else {
        console.error(`[sdw-rules log-trap] Error: ${result.error}`);
      }
    }
    process.exit(result.success ? 0 : 1);
  } else {
    console.error(`Unknown subcommand "${options.subcommand}". Available: doctor, audit-skills, audit-spec, log-trap`);
    process.exit(1);
  }
}

module.exports = {
  cmdDoctor,
  cmdAuditSkills,
  cmdAuditSpec,
  cmdLogTrap,
  findProjectRoot,
  SKILL_AUDIT_BUDGETS,
  SKILL_AUDIT_ALLOWLIST,
  explicitStepRubric,
  normalizeSkillLine
};

if (require.main === module) {
  main();
}
