import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildSiteScript = path.join(repoRoot, 'scripts', 'build-site.js');

function writeFixtureSkill(root: string, slug: string, frontmatter: string | null): void {
  const dir = path.join(root, '.agents', 'skills', slug);
  fs.mkdirSync(dir, { recursive: true });
  if (frontmatter !== null) {
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n# ${slug}\n`);
  }
}

function makeFixtureRoot(withSkills: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-site-'));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.copyFileSync(buildSiteScript, path.join(root, 'scripts', 'build-site.js'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'docs', 'index.html'),
    '<span class="badge">0 skills</span>\n<section id="catalog">\n  <h2>Skill Catalog</h2>\n</section>\n',
  );
  if (withSkills) {
    writeFixtureSkill(root, 'alpha-skill', 'name: alpha-skill\ndescription: Alpha description.\nversion: 1.2.3');
    writeFixtureSkill(root, 'beta-skill', 'name: beta-skill');
    writeFixtureSkill(root, 'no-skill-file', null);
  }
  return root;
}

function runBuildSite(root: string): string {
  return execFileSync('node', [path.join(root, 'scripts', 'build-site.js')], { cwd: root, encoding: 'utf8' });
}

describe('docs-site build script', () => {
  it('regenerates the catalog from SKILL.md frontmatter and updates the badge', () => {
    const root = makeFixtureRoot(true);
    const output = runBuildSite(root);
    assert.match(output, /Registered 2 skills/);

    const html = fs.readFileSync(path.join(root, 'docs', 'index.html'), 'utf8');
    assert.match(html, /<span class="badge">2 skills<\/span>/);
    assert.equal((html.match(/<div class="skill-card" data-path=/g) ?? []).length, 2);
    assert.match(html, /Alpha description\./);
    assert.match(html, /No description provided\./);
    assert.match(html, /v1\.0/);
    assert.ok(!html.includes('no-skill-file'));
  });

  it('fails when the skills directory is missing', () => {
    const root = makeFixtureRoot(false);
    assert.throws(
      () => runBuildSite(root),
      (error: unknown) => {
        const err = error as { status?: number; stderr?: string };
        return err.status === 1 && String(err.stderr).includes('Skills directory not found');
      },
    );
  });
});

describe('committed docs site', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'docs', 'index.html'), 'utf8');

  it('contains the main sections and the three engines', () => {
    for (const id of ['about', 'how-it-works', 'install', 'catalog']) {
      assert.ok(html.includes(`id="${id}"`), `missing section #${id}`);
    }
    for (const engine of ['cursor-sdk', 'opencode', 'opencode-v2']) {
      assert.ok(html.includes(engine), `missing engine ${engine}`);
    }
  });

  it('contains no legacy identifiers', () => {
    assert.ok(!html.includes('CURSOR_REVIEWER_'));
    assert.ok(!html.includes('jpolvora/cursor-reviewer'));
  });

  it('badge count matches catalog cards and installed skills', () => {
    const badge = html.match(/<span class="badge">(\d+) skills<\/span>/);
    assert.ok(badge, 'skills badge not found');
    const badgeCount = Number(badge[1]);
    const cardCount = (html.match(/<div class="skill-card" data-path=/g) ?? []).length;
    assert.equal(cardCount, badgeCount);

    const skillsDir = path.join(repoRoot, '.agents', 'skills');
    const installed = fs.readdirSync(skillsDir).filter((name) => {
      return fs.existsSync(path.join(skillsDir, name, 'SKILL.md'));
    });
    assert.equal(installed.length, badgeCount);
  });

  it('ships the stylesheet and .nojekyll marker', () => {
    assert.ok(fs.existsSync(path.join(repoRoot, 'docs', 'assets', 'css', 'style.css')));
    assert.ok(fs.existsSync(path.join(repoRoot, 'docs', '.nojekyll')));
  });

  it('deploy workflow regenerates the catalog on Node 22', () => {
    const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'deploy-site.yml'), 'utf8');
    assert.match(workflow, /branches: \[main\]/);
    assert.match(workflow, /node-version: 22/);
    assert.match(workflow, /node scripts\/build-site\.js/);
    assert.match(workflow, /\[skip ci\]/);
  });
});
