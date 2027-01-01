#!/usr/bin/env node
'use strict';

// Shared zero-dependency HTML renderer for the Product Constitution bundle
// (router file + sorted area-*.md subfiles). Reused by `sdw-project render-html`
// for consumer projects and by repository site builders. Node.js 22.20+ stdlib only.

const fs = require('fs');
const path = require('path');

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inlineText(value) {
  const text = String(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\\([|\\`])/g, '$1');
  return escapeHtml(text);
}

function splitTableRow(line) {
  const text = String(line).trim();
  const cells = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '|' || text[i + 1] === '\\' || text[i + 1] === '`')) {
      cell += ch + text[i + 1];
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cell += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cell);
      cell = '';
      continue;
    }
    cell += ch;
  }
  cells.push(cell);
  const trimmed = cells.map((value) => value.trim());
  if (trimmed[0] === '') trimmed.shift();
  if (trimmed[trimmed.length - 1] === '') trimmed.pop();
  return trimmed;
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isTableStart(lines, index) {
  return lines[index].includes('|')
    && index + 1 < lines.length
    && isTableSeparator(lines[index + 1]);
}

function inlinePlainText(value) {
  const text = String(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\\([|\\`])/g, '$1');
  return text.replace(/\s+/g, ' ').trim();
}

function slugifyHeading(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function markdownToHtml(markdown, usedIds, topics) {
  if (!(usedIds instanceof Set)) usedIds = new Set();
  const topicList = Array.isArray(topics) ? topics : null;
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const headingRe = /^(#{1,6})\s+(.*)$/;
  const fenceRe = /^(`{3,}|~{3,})/;
  const hrRe = /^([-*_]\s*){3,}$/;
  const ulRe = /^[-*+]\s+(.*)$/;
  const olRe = /^\d+[.)]\s+(.*)$/;

  function isBlockStart(index) {
    const trimmed = lines[index].trim();
    if (!trimmed || trimmed.startsWith('<!--')) return true;
    return headingRe.test(trimmed) || fenceRe.test(trimmed) || hrRe.test(trimmed)
      || ulRe.test(trimmed) || olRe.test(trimmed) || trimmed.startsWith('>')
      || isTableStart(lines, index);
  }

  for (let i = 0; i < lines.length;) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      while (i < lines.length && !lines[i].includes('-->')) i++;
      i++;
      continue;
    }
    const fence = trimmed.match(fenceRe);
    if (fence) {
      const marker = fence[1][0];
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\${marker}{3,}`).test(lines[i].trim())) {
        body.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = trimmed.match(headingRe);
    if (heading) {
      const level = heading[1].length;
      const rawText = heading[2].trim();
      const plain = inlinePlainText(rawText);
      let baseId = slugifyHeading(plain);
      if (!baseId) baseId = 'section';
      let id = baseId;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix++;
      }
      usedIds.add(id);
      out.push(`<h${level} id="${escapeHtml(id)}">${inlineText(rawText)}</h${level}>`);
      if (topicList && plain && level <= 2) {
        topicList.push({ text: plain, id, level });
      }
      i++;
      continue;
    }
    if (hrRe.test(trimmed)) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (isTableStart(lines, i)) {
      const header = splitTableRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const head = `<thead><tr>${header.map((cell) => `<th>${inlineText(cell)}</th>`).join('')}</tr></thead>`;
      const body = `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inlineText(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<table>\n${head}\n${body}\n</table>`);
      continue;
    }
    if (trimmed.startsWith('>')) {
      const parts = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        parts.push(inlineText(lines[i].trim().replace(/^>\s?/, '')));
        i++;
      }
      out.push(`<blockquote><p>${parts.join(' ')}</p></blockquote>`);
      continue;
    }
    const ulItem = trimmed.match(ulRe);
    const olItem = trimmed.match(olRe);
    if (ulItem || olItem) {
      const tag = ulItem ? 'ul' : 'ol';
      const itemRe = ulItem ? ulRe : olRe;
      const items = [];
      while (i < lines.length) {
        const first = lines[i].trim().match(itemRe);
        if (!first) break;
        const parts = [inlineText(first[1])];
        i++;
        while (i < lines.length && lines[i].trim() && !isBlockStart(i)) {
          parts.push(inlineText(lines[i].trim()));
          i++;
        }
        items.push(`<li>${parts.join(' ')}</li>`);
      }
      out.push(`<${tag}>\n${items.join('\n')}\n</${tag}>`);
      continue;
    }
    const parts = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(i)) {
      parts.push(inlineText(lines[i].trim()));
      i++;
    }
    if (parts.length > 0) out.push(`<p>${parts.join(' ')}</p>`);
  }
  return out.join('\n');
}

function collectConstitutionSources(mainPath, areasDir) {
  if (!fs.existsSync(mainPath)) return [];
  const sourcePaths = [mainPath];
  if (areasDir && fs.existsSync(areasDir) && fs.statSync(areasDir).isDirectory()) {
    for (const name of fs.readdirSync(areasDir).filter((entry) => /^area-.*\.md$/.test(entry)).sort()) {
      sourcePaths.push(path.join(areasDir, name));
    }
  }
  return sourcePaths;
}

function buildNavItems(topics) {
  const groups = [];
  let currentGroup = null;
  for (const topic of topics) {
    if (topic.level === 1) {
      currentGroup = { topic, subtopics: [] };
      groups.push(currentGroup);
    } else if (currentGroup) {
      currentGroup.subtopics.push(topic);
    } else {
      groups.push({ topic, subtopics: [] });
    }
  }
  return groups
    .map((group) => {
      const topicId = escapeHtml(group.topic.id);
      const topicText = escapeHtml(group.topic.text);
      if (group.subtopics.length === 0) {
        return [
          `      <div class="toc-group" data-toc-group="${topicId}">`,
          '        <div class="toc-topic-row toc-topic-row--leaf">',
          '          <span class="toc-toggle-spacer" aria-hidden="true"></span>',
          `          <a class="toc-topic" href="#${topicId}">${topicText}</a>`,
          '        </div>',
          '      </div>'
        ].join('\n');
      }
      const subtopics = group.subtopics
        .map((subtopic) => `            <a class="toc-subtopic" href="#${escapeHtml(subtopic.id)}">${escapeHtml(subtopic.text)}</a>`)
        .join('\n');
      return [
        `      <div class="toc-group" data-toc-group="${topicId}">`,
        '        <div class="toc-topic-row">',
        `          <button type="button" class="toc-toggle" aria-expanded="true" aria-controls="sub-${topicId}" aria-label="Toggle subtopics for ${topicText}">&minus;</button>`,
        `          <a class="toc-topic" href="#${topicId}">${topicText}</a>`,
        '        </div>',
        `        <div class="toc-subtopics" id="sub-${topicId}">`,
        subtopics,
        '        </div>',
        '      </div>'
      ].join('\n');
    })
    .join('\n');
}

function buildTocScript() {
  return `<script>
(function () {
  'use strict';
  var groups = Array.prototype.slice.call(document.querySelectorAll('.toc-group'));
  function setExpanded(group, expanded) {
    var btn = group.querySelector('.toc-toggle');
    var sub = group.querySelector('.toc-subtopics');
    if (!btn || !sub) return;
    sub.hidden = !expanded;
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    btn.textContent = expanded ? '\\u2212' : '+';
  }
  function isExpanded(group) {
    var btn = group.querySelector('.toc-toggle');
    return !!btn && btn.getAttribute('aria-expanded') === 'true';
  }
  function groupForHash(hash) {
    if (!hash) return null;
    for (var i = 0; i < groups.length; i++) {
      var links = groups[i].querySelectorAll('a[href^="#"]');
      for (var j = 0; j < links.length; j++) {
        if (links[j].getAttribute('href') === hash) return groups[i];
      }
    }
    return null;
  }
  function expandGroupForHash(hash) {
    var group = groupForHash(hash);
    if (group) setExpanded(group, true);
    return group;
  }
  groups.forEach(function (group) {
    var btn = group.querySelector('.toc-toggle');
    if (btn) {
      btn.addEventListener('click', function () {
        setExpanded(group, !isExpanded(group));
      });
    }
    group.querySelectorAll('.toc-topic, .toc-subtopic').forEach(function (link) {
      link.addEventListener('click', function () {
        setExpanded(group, true);
      });
    });
  });
  var hashGroup = groupForHash(window.location.hash);
  var firstGroup = null;
  for (var k = 0; k < groups.length; k++) {
    if (groups[k].querySelector('.toc-toggle')) { firstGroup = groups[k]; break; }
  }
  groups.forEach(function (group) {
    setExpanded(group, hashGroup ? group === hashGroup : group === firstGroup);
  });
  window.addEventListener('hashchange', function () {
    expandGroupForHash(window.location.hash);
  });
})();
</script>`;
}

function renderConstitutionHtml({
  sourcePaths,
  title = 'Product Constitution',
  stylesheetHref = null,
  backHref = null,
  backLabel = 'Back to main page'
}) {
  const usedIds = new Set();
  const topics = [];
  const body = sourcePaths.map((sourcePath) => markdownToHtml(fs.readFileSync(sourcePath, 'utf8'), usedIds, topics)).join('\n');
  const navItems = buildNavItems(topics);
  const standaloneCss = stylesheetHref ? [] : [
    '    :root { --bg-body: #090d16; --bg-card: #101726; --text-main: #f1f5f9; --text-muted: #94a3b8; --text-heading: #ffffff; --border-subtle: rgba(255,255,255,0.08); --border-default: rgba(255,255,255,0.14); --border-hover: rgba(56,189,248,0.4); --border-focus: #38bdf8; --accent-cyan: #38bdf8; --radius-xs: 4px; --content-width: 1120px; }',
    '    @media (prefers-color-scheme: light) { :root { --bg-body: #ffffff; --bg-card: #f8fafc; --text-main: #0f172a; --text-muted: #475569; --text-heading: #020617; --border-subtle: rgba(15,23,42,0.08); --border-default: rgba(15,23,42,0.18); --border-hover: rgba(2,132,199,0.5); --border-focus: #0284c7; --accent-cyan: #0284c7; } }',
    '    html { scroll-behavior: smooth; }',
    '    @media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }',
    '    body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; line-height: 1.6; background: var(--bg-body); color: var(--text-main); }',
    '    main a { color: var(--accent-cyan); }',
    '    h1, h2, h3, h4 { color: var(--text-heading); line-height: 1.3; }'
  ];
  const backLinkLine = backHref ? `    <p><a href="${escapeHtml(backHref)}">${escapeHtml(backLabel)}</a></p>` : null;
  const lines = [
    '<!DOCTYPE html>',
    '<html lang="en-US">',
    '<head>',
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `  <title>${escapeHtml(title)}</title>`,
    ...(stylesheetHref ? [`  <link rel="stylesheet" href="${escapeHtml(stylesheetHref)}">`] : []),
    '  <style>',
    ...standaloneCss,
    '    html, body { overflow-x: clip; }',
    '    .constitution-layout { display: grid; grid-template-columns: 260px 1fr; gap: 2rem; max-width: var(--content-width, 1120px); margin: 0 auto; padding: 2rem 1rem 4rem; padding-right: calc(2.75rem + 2rem); }',
    '    .constitution-sidebar { position: sticky; top: 1rem; align-self: start; max-height: calc(100vh - 2rem); overflow-y: auto; }',
    '    .constitution-sidebar nav a { display: block; margin: 0.25rem 0; }',
    '    .constitution-sidebar nav a { text-decoration: none; }',
    '    .toc-group { margin-bottom: 0.55rem; }',
    '    .toc-topic-row { display: flex; align-items: center; gap: 0.4rem; }',
    '    .toc-toggle { width: 1.25rem; height: 1.25rem; flex: 0 0 1.25rem; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--border-default, #94a3b8); border-radius: var(--radius-xs, 4px); background: var(--bg-card, transparent); color: var(--text-main, #f8fafc); font-size: 0.85rem; line-height: 1; cursor: pointer; padding: 0; }',
    '    .toc-toggle:hover { border-color: var(--border-hover, #38bdf8); }',
    '    .toc-toggle:focus-visible { outline: 2px solid var(--border-focus, #38bdf8); }',
    '    .toc-toggle-spacer { width: 1.25rem; height: 1.25rem; flex: 0 0 1.25rem; }',
    '    .toc-topic { font-size: 0.92rem; font-weight: 600; line-height: 1.3; color: var(--text-heading, #ffffff); }',
    '    .toc-topic:hover { color: var(--accent-cyan, #38bdf8); }',
    '    .toc-subtopics { margin: 0.15rem 0 0.4rem 0.6rem; padding-left: 0.4rem; border-left: 1px solid var(--border-subtle, rgba(255,255,255,0.08)); }',
    '    .toc-subtopics[hidden] { display: none; }',
    '    .toc-subtopic { font-size: 0.78rem; font-weight: 400; line-height: 1.35; color: var(--text-muted, #94a3b8); padding: 0.15rem 0 0.15rem 0.6rem; }',
    '    .toc-subtopics .toc-subtopic { display: block; margin: 0; }',
    '    .back-to-top { position: fixed; bottom: 1rem; right: 1rem; display: flex; align-items: center; justify-content: center; width: 2.75rem; height: 2.75rem; border-radius: 9999px; border: 1px solid var(--border-default, #94a3b8); background: var(--bg-body, #0f172a); color: var(--text-main, #f8fafc); text-decoration: none; font-size: 1.25rem; line-height: 1; z-index: 1000; }',
    '    main { min-width: 0; }',
    '    table { border-collapse: collapse; width: 100%; margin: 1rem 0; }',
    '    th, td { border: 1px solid var(--border-default, #94a3b8); padding: 0.4rem 0.6rem; text-align: left; vertical-align: top; }',
    '    pre { overflow-x: auto; padding: 1rem; }',
    '    @media (max-width: 768px) { .constitution-layout { grid-template-columns: 1fr; } .constitution-sidebar { position: static; max-height: none; overflow-y: visible; } }',
    '  </style>',
    '</head>',
    '<body>',
    '<div class="constitution-layout">',
    '  <aside class="constitution-sidebar">',
    '    <nav aria-label="Constitution topics">',
    navItems,
    '    </nav>',
    '  </aside>',
    '  <main>',
    ...(backLinkLine ? [backLinkLine] : []),
    body,
    ...(backLinkLine ? [backLinkLine] : []),
    '  </main>',
    '</div>',
    '<a class="back-to-top" href="#top" aria-label="Back to top">&uarr;</a>',
    buildTocScript(),
    '</body>',
    '</html>',
    ''
  ];
  return lines.join('\n');
}

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch { /* ignore */ }
    throw err;
  }
}

function writeConstitutionPage(root, options = {}) {
  const specsDir = path.join(root, '.sdw', 'specs');
  const mainPath = options.mainPath || path.join(specsDir, 'constitution.md');
  const areasDir = options.areasDir || path.join(specsDir, 'constitution');
  const pagePath = options.outPath || path.join(root, 'docs', 'constitution.html');
  const sourcePaths = collectConstitutionSources(mainPath, areasDir);
  if (sourcePaths.length === 0) {
    if (options.removeIfMissing && fs.existsSync(pagePath)) fs.unlinkSync(pagePath);
    return { written: false, path: pagePath, unchanged: false };
  }
  const html = renderConstitutionHtml({
    sourcePaths,
    title: options.title || 'Product Constitution',
    stylesheetHref: options.stylesheetHref !== undefined ? options.stylesheetHref : null,
    backHref: options.backHref !== undefined ? options.backHref : null,
    backLabel: options.backLabel || 'Back to main page'
  });
  if (fs.existsSync(pagePath) && fs.readFileSync(pagePath, 'utf8') === html) {
    return { written: false, path: pagePath, unchanged: true };
  }
  writeFileAtomic(pagePath, html);
  return { written: true, path: pagePath, unchanged: false };
}

module.exports = {
  collectConstitutionSources,
  escapeHtml,
  markdownToHtml,
  renderConstitutionHtml,
  writeConstitutionPage
};
