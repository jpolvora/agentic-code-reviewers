#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

const skillsDir = path.join(root, '.agents', 'skills');

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readFrontmatter(filePath) {
  if (!fs.existsSync(filePath)) return { name: '', description: '', version: '' };
  const content = fs.readFileSync(filePath, 'utf-8');
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return { name: '', description: '', version: '' };
  const raw = fm[1];
  const nameMatch = raw.match(/^name:\s*(.+)$/m);
  const name = nameMatch ? nameMatch[1].trim() : '';

  let description = '';
  const descMatch = raw.match(/^description:\s*(?:"([^"]*)"|'([^']*)')\s*$/m);
  if (descMatch) {
    description = (descMatch[1] || descMatch[2] || '').trim();
  } else {
    const lines = raw.split('\n');
    let inDesc = false;
    const descLines = [];
    for (const line of lines) {
      if (line.startsWith('description:')) {
        inDesc = true;
        const after = line.slice('description:'.length).trim();
        if (after && !after.startsWith('>') && !after.startsWith('|')) {
          descLines.push(after);
        }
      } else if (inDesc) {
        if (line.startsWith(' ') || line.startsWith('\t')) {
          descLines.push(line.trimEnd());
        } else {
          break;
        }
      }
    }
    description = descLines.join(' ').trim();
  }

  const v = raw.match(/^version:\s*(.+)$/m);
  const version = v ? v[1].trim() : '';
  return { name, description, version };
}

function findSkillMdPath(slug) {
  const p = path.join(skillsDir, slug, 'SKILL.md');
  if (fs.existsSync(p)) return p;
  return '';
}

function main() {
  if (!fs.existsSync(skillsDir)) {
    console.error(`Error: Skills directory not found at ${skillsDir}`);
    process.exit(1);
  }

  const skillDirs = fs.readdirSync(skillsDir).filter((name) => {
    return fs.statSync(path.join(skillsDir, name)).isDirectory();
  });

  const skillsList = [];

  for (const slug of skillDirs) {
    const mdPath = findSkillMdPath(slug);
    if (!mdPath) continue;
    const fm = readFrontmatter(mdPath);
    const relPath = path.relative(root, mdPath).replace(/\\/g, '/');
    skillsList.push({
      slug,
      name: fm.name || slug,
      description: fm.description || 'No description provided.',
      version: fm.version || '1.0',
      path: relPath,
    });
  }

  const workflowSlugs = [
    'sdw-spec', 'sdw-run', 'sdw-batch', 'sdw-code-review',
    'sdw-fixer', 'sdw-ship-pr',
  ];

  const governanceSlugs = [
    'sdw-rules', 'sdw-router', 'sdw-config', 'sdw-doctor',
    'sdw-project', 'sdw-security-checks', 'sdw-changelog', 'sdw-retro',
  ];

  const memorySlugs = [
    'sdw-memory', 'ws-memo',
  ];

  const categories = {
    workflow: {
      title: 'Workflow & Delivery',
      description: 'Specification lifecycle, orchestration, review, fixing, and PR shipping (Spec-Driven Workflow).',
      skills: []
    },
    governance: {
      title: 'Governance & Quality',
      description: 'Engineering rules, routing, configuration, installation health, security checks, constitution, and retrospectives.',
      skills: []
    },
    memory: {
      title: 'Memory',
      description: 'Traps, decisions, and knowledge continuity across sessions.',
      skills: []
    },
    general: {
      title: 'General Utilities',
      description: 'Additional installed skills not classified above.',
      skills: []
    }
  };

  for (const s of skillsList) {
    if (workflowSlugs.includes(s.slug)) {
      categories.workflow.skills.push(s);
    } else if (governanceSlugs.includes(s.slug)) {
      categories.governance.skills.push(s);
    } else if (memorySlugs.includes(s.slug)) {
      categories.memory.skills.push(s);
    } else {
      categories.general.skills.push(s);
    }
  }

  for (const cat of Object.values(categories)) {
    cat.skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  const categoryOrder = [categories.workflow, categories.governance, categories.memory, categories.general];

  let catalogHtml = '';

  for (const cat of categoryOrder) {
    if (cat.skills.length === 0) continue;
    catalogHtml += `  <!-- Category: ${escapeHtml(cat.title)} -->\n`;
    catalogHtml += `  <div class="layer">\n`;
    catalogHtml += `    <h3>${escapeHtml(cat.title)} <span class="count">(${cat.skills.length})</span></h3>\n`;
    catalogHtml += `    <p class="layer-desc" style="color:var(--text-muted);font-size:0.875rem;margin-bottom:16px;">${escapeHtml(cat.description)}</p>\n`;
    catalogHtml += `    <div class="skill-grid">\n`;
    for (const sk of cat.skills) {
      const safePath = escapeHtml(sk.path);
      catalogHtml += `      <div class="skill-card" data-path="${safePath}">\n`;
      catalogHtml += `        <div class="name">${escapeHtml(sk.name)}</div>\n`;
      catalogHtml += `        <div class="desc">${escapeHtml(sk.description)}</div>\n`;
      catalogHtml += `        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:auto;">\n`;
      catalogHtml += `          <a class="view-skill" href="#" data-path="${safePath}">View skill</a>\n`;
      catalogHtml += `          <span style="font-family:var(--font-mono);font-size:0.7rem;color:var(--text-muted)">v${escapeHtml(sk.version)}</span>\n`;
      catalogHtml += `        </div>\n`;
      catalogHtml += `      </div>\n`;
    }
    catalogHtml += `    </div>\n`;
    catalogHtml += `  </div>\n`;
  }

  const indexPath = path.join(root, 'docs', 'index.html');
  if (!fs.existsSync(indexPath)) {
    console.error(`docs/index.html template not found at ${indexPath}`);
    process.exit(1);
  }

  let html = fs.readFileSync(indexPath, 'utf-8');

  const catStart = html.indexOf('<section id="catalog">');
  const catEnd = html.indexOf('</section>', catStart) + '</section>'.length;
  if (catStart !== -1 && catEnd !== -1) {
    const newSection = `<section id="catalog">\n  <h2>Skill Catalog</h2>\n\n${catalogHtml}</section>`;
    html = html.slice(0, catStart) + newSection + html.slice(catEnd);
  }

  const totalSkills = skillsList.length;
  html = html.replace(
    /(<span class="badge">)\d+( skills<\/span>)/,
    `$1${totalSkills}$2`
  );

  fs.writeFileSync(indexPath, html);
  console.log(`Site updated successfully. Registered ${totalSkills} skills.`);
}

main();
