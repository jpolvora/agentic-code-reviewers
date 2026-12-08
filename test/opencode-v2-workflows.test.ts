import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Dedicated matrix workflow is preferred; a version matrix in the review workflow is also accepted.
const CANDIDATES = [
  '.github/workflows/engine-matrix.yml',
  '.github/workflows/code-review.yml',
];

describe('opencode-v2 CI matrix', () => {
  it('runs the automated tests against OpenCode 1.19.x and 2.4.x', () => {
    const workflows = CANDIDATES.flatMap((relativePath) => {
      const absolutePath = path.join(repoRoot, relativePath);
      if (!fs.existsSync(absolutePath)) return [];
      return [{ relativePath, content: fs.readFileSync(absolutePath, 'utf8') }];
    });

    const matrixWorkflow = workflows.find(
      ({ content }) => /1\.19(?:\.\d+)?/.test(content) && /2\.4(?:\.\d+)?/.test(content),
    );

    assert.ok(
      matrixWorkflow,
      'expected .github/workflows/engine-matrix.yml (or code-review.yml) to pin OpenCode 1.19.x and 2.4.x',
    );
    assert.match(matrixWorkflow.content, /opencode/i);
    assert.match(matrixWorkflow.content, /npm (?:run )?test/);
  });
});
