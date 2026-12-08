import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const runSh = './run.sh';

function runShArgs(args: string[], options?: { expectFailure?: boolean }): string {
  try {
    return execFileSync('bash', [runSh, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (!options?.expectFailure) throw error;
    const execError = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; status?: number };
    return `${execError.stdout ?? ''}${execError.stderr ?? ''}`;
  }
}

describe('run.sh', () => {
  it('--help documenta --local e modo remoto', () => {
    const output = runShArgs(['--help']);
    assert.match(output, /--local/);
    assert.match(output, /review-remote\.yml/);
    assert.match(output, /AGENTIC_CODE_REVIEWERS_RELEASE_BRANCH/);
  });

  it('rejeita engine inválida', () => {
    const output = runShArgs(['--engine', 'invalid-engine'], { expectFailure: true });
    assert.match(output, /Engine inválida/i);
  });

  it('--help documenta opencode-v2 e as variáveis de pin dos CLIs v1/v2', () => {
    const output = runShArgs(['--help']);
    assert.match(output, /opencode-v2/);
    assert.match(output, /AGENTIC_CODE_REVIEWERS_OPENCODE_BIN/);
    assert.match(output, /AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN/);
  });

  it('normaliza cursor para cursor-sdk via env', () => {
    const output = execFileSync(
      'bash',
      ['-c', `AGENTIC_CODE_REVIEWERS_LOCAL=1 CURSOR_API_KEY=test bash "${runSh}" --engine cursor --help`],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.match(output, /--local/);
  });

  describe('prepare_opencode', () => {
    let tempDir: string;
    let mockBinDir: string;
    let mockHome: string;

    /** Path for Git Bash `HOME=…` on win32 (`/c/…`). Avoid `/mnt/c/…` from `wslpath` — that breaks when `bash` is Git Bash, not WSL. */
    function toBashHomePath(winPath: string): string {
      if (process.platform !== 'win32') {
        return winPath.replace(/\\/g, '/');
      }
      const drive = winPath.match(/^([a-zA-Z]):/);
      if (drive) {
        return `/${drive[1].toLowerCase()}${winPath.slice(2).replace(/\\/g, '/')}`;
      }
      return winPath.replace(/\\/g, '/');
    }

    before(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-test-'));
      mockBinDir = path.join(tempDir, 'bin');
      mockHome = path.join(tempDir, 'home');
      fs.mkdirSync(mockBinDir, { recursive: true });
      fs.mkdirSync(mockHome, { recursive: true });

      // Mock OpenCode CLIs: report the tested version line, exit 0 otherwise.
      function writeMockCli(name: string, version: string): void {
        const cliPath = path.join(mockBinDir, name);
        fs.writeFileSync(
          cliPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "${version}"\n  exit 0\nfi\nexit 0\n`,
        );
        fs.chmodSync(cliPath, 0o755);
      }
      writeMockCli('opencode', '1.19.6');
      writeMockCli('opencode2', '2.4.5');

      // Write mock npx binary
      const npxPath = path.join(mockBinDir, 'npx');
      fs.writeFileSync(npxPath, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(npxPath, 0o755);

      // Write mock node wrapper if on Windows to delegate to node.exe inside WSL
      if (process.platform === 'win32') {
        const nodePath = path.join(mockBinDir, 'node');
        fs.writeFileSync(nodePath, '#!/bin/sh\nnode.exe "$@"\n');
        fs.chmodSync(nodePath, 0o755);
      }
    });

    after(() => {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    /**
     * Runs `run.sh` in local mode with the mock CLIs first on PATH and a mock
     * `npx` that exits 0, so `prepare_opencode` is exercised without network.
     */
    function runLocalReviewer(engine: string): string {
      const mockBinDirSafe = mockBinDir.replace(/\\/g, '/');
      const mockHomeUnix = toBashHomePath(mockHome);
      const originalPath = process.env.PATH || '';

      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.AGENTIC_CODE_REVIEWERS_OPENCODE_BIN;
      delete env.AGENTIC_CODE_REVIEWERS_OPENCODE_V2_BIN;
      delete env.AGENTIC_CODE_REVIEWERS_USE_TSX;
      delete env.OPENCODE_API_KEY;

      return execFileSync('bash', ['-c', `HOME="${mockHomeUnix}" bash "${runSh}"`], {
        cwd: repoRoot,
        env: {
          ...env,
          PATH: `${mockBinDirSafe}${path.delimiter}${originalPath}`,
          AGENTIC_CODE_REVIEWERS_LOCAL: 'true',
          AGENTIC_CODE_REVIEWERS_ENGINE: engine,
          MSYS_NO_PATHCONV: '1',
        },
        encoding: 'utf8',
      });
    }

    it('seleciona o CLI v1 (opencode) e loga caminho e versão', () => {
      const output = runLocalReviewer('opencode');

      assert.match(output, /Engine: opencode/);
      assert.match(output, /[\\/]opencode\b/);
      assert.match(output, /1\.19\.6/);
      assert.doesNotMatch(output, /2\.4\.5/);
    });

    it('seleciona o CLI v2 (opencode2) e loga caminho e versão', () => {
      const output = runLocalReviewer('opencode-v2');

      assert.match(output, /Engine: opencode-v2/);
      assert.match(output, /[\\/]opencode2\b/);
      assert.match(output, /2\.4\.5/);
      assert.doesNotMatch(output, /1\.19\.6/);
    });

    it('trims OPENCODE_API_KEY with surrounding spaces and writes it to auth.json', () => {
      const mockBinDirSafe = mockBinDir.replace(/\\/g, '/');
      const mockHomeUnix = toBashHomePath(mockHome);
      const originalPath = process.env.PATH || '';

      const customEnv = {
        PATH: `${mockBinDirSafe}${path.delimiter}${originalPath}`,
        AGENTIC_CODE_REVIEWERS_LOCAL: 'true',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
        OPENCODE_API_KEY: '  my-clean-key  ',
      };

      const authJsonPath = path.join(mockHome, '.local/share/opencode/auth.json');
      if (fs.existsSync(authJsonPath)) {
        fs.unlinkSync(authJsonPath);
      }

      execFileSync('bash', ['-c', `HOME="${mockHomeUnix}" bash "${runSh}"`], {
        cwd: repoRoot,
        env: { ...process.env, ...customEnv, MSYS_NO_PATHCONV: '1' },
        encoding: 'utf8',
      });

      assert.strictEqual(fs.existsSync(authJsonPath), true);
      const authData = JSON.parse(fs.readFileSync(authJsonPath, 'utf8'));
      assert.strictEqual(authData['opencode-go'].key, 'my-clean-key');
    });

    it('does not write or overwrite auth.json if OPENCODE_API_KEY is whitespace-only', () => {
      const mockBinDirSafe = mockBinDir.replace(/\\/g, '/');
      const mockHomeUnix = toBashHomePath(mockHome);
      const originalPath = process.env.PATH || '';

      const customEnv = {
        PATH: `${mockBinDirSafe}${path.delimiter}${originalPath}`,
        AGENTIC_CODE_REVIEWERS_LOCAL: 'true',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
        OPENCODE_API_KEY: '    ',
      };

      const authJsonPath = path.join(mockHome, '.local/share/opencode/auth.json');

      // Ensure file exists with some pre-existing content
      fs.mkdirSync(path.dirname(authJsonPath), { recursive: true });
      fs.writeFileSync(authJsonPath, JSON.stringify({ existing: true }));

      execFileSync('bash', ['-c', `HOME="${mockHomeUnix}" bash "${runSh}"`], {
        cwd: repoRoot,
        env: { ...process.env, ...customEnv, MSYS_NO_PATHCONV: '1' },
        encoding: 'utf8',
      });

      // Assert it was NOT overwritten/deleted, and still has the old content
      assert.strictEqual(fs.existsSync(authJsonPath), true);
      const authData = JSON.parse(fs.readFileSync(authJsonPath, 'utf8'));
      assert.strictEqual(authData.existing, true);
      assert.strictEqual(authData['opencode-go'], undefined);
    });
  });
});
