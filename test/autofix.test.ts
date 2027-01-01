import assert from 'node:assert/strict';
import { describe, it, mock, afterEach } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import { applyReplacements, buildRecoverySummary, computeUpdatedLineNumber, getAutoFixThreads, isThreadLineModified, parseAutoFixCommitThreadIds, runAutoFixFlow, testAutoFixSummaryAlreadyPosted } from '../src/orchestrator/autofix-runner.js';
import { AUTO_FIX_REPLY_ONLY_MARKER, AUTO_FIX_SUMMARY_MARKER } from '../src/git/markers.js';
import { GithubProvider } from '../src/provider/github.js';
import { AdoProvider } from '../src/provider/azuredevops.js';

describe('applyReplacements', () => {
  it('aplica substituição simples em arquivo', () => {
    const original = 'linha 1\nlinha 2\nlinha 3';
    const replacements = [
      {
        startLine: 2,
        endLine: 2,
        replacementContent: 'linha 2 corrigida',
      },
    ];
    const result = applyReplacements(original, replacements);
    assert.equal(result, 'linha 1\nlinha 2 corrigida\nlinha 3');
  });

  it('ordena substituições de baixo para cima corretamente', () => {
    const original = 'linha 1\nlinha 2\nlinha 3\nlinha 4';
    const replacements = [
      {
        startLine: 2,
        endLine: 2,
        replacementContent: 'linha 2 alterada',
      },
      {
        startLine: 4,
        endLine: 4,
        replacementContent: 'linha 4 alterada',
      },
    ];
    const result = applyReplacements(original, replacements);
    assert.equal(result, 'linha 1\nlinha 2 alterada\nlinha 3\nlinha 4 alterada');
  });

  it('preserva finais de linha CRLF', () => {
    const original = 'linha 1\r\nlinha 2\r\nlinha 3';
    const replacements = [
      {
        startLine: 2,
        endLine: 2,
        replacementContent: 'linha 2 corrigida',
      },
    ];
    const result = applyReplacements(original, replacements);
    assert.equal(result, 'linha 1\r\nlinha 2 corrigida\r\nlinha 3');
  });

  it('lança erro para limites fora do arquivo', () => {
    const original = 'linha 1\nlinha 2';
    const replacements = [
      {
        startLine: 3,
        endLine: 3,
        replacementContent: 'erro',
      },
    ];
    assert.throws(() => {
      applyReplacements(original, replacements);
    }, /Substituição fora dos limites/);
  });

  it('lança erro para linhas não-inteiras', () => {
    const original = 'linha 1\nlinha 2';
    const replacements = [
      {
        startLine: 1.9,
        endLine: 2.1,
        replacementContent: 'erro',
      },
    ];
    assert.throws(() => {
      applyReplacements(original, replacements);
    }, /Intervalo inválido/);
  });

  it('lança erro para substituições sobrepostas', () => {
    const original = 'linha 1\nlinha 2\nlinha 3\nlinha 4';
    const replacements = [
      { startLine: 1, endLine: 3, replacementContent: 'l1-3' },
      { startLine: 2, endLine: 4, replacementContent: 'l2-4' },
    ];
    assert.throws(() => {
      applyReplacements(original, replacements);
    }, /Replacements sobrepostos/);
  });
});

describe('isThreadLineModified', () => {
  it('retorna false quando a linha da thread está no intervalo mas o conteúdo não mudou', () => {
    const original = Array.from({ length: 5 }, (_, i) => `linha ${i + 1}`).join('\n');
    const replacements = [
      {
        startLine: 1,
        endLine: 5,
        replacementContent: 'linha 1 corrigida\nlinha 2\nlinha 3\nlinha 4\nlinha 5',
      },
    ];
    const updated = applyReplacements(original, replacements);

    assert.equal(isThreadLineModified(original, updated, 1, replacements), true);
    assert.equal(isThreadLineModified(original, updated, 5, replacements), false);
  });
});

describe('computeUpdatedLineNumber', () => {
  it('mapeia linha original para posição equivalente após replacement amplo', () => {
    const replacements = [{ startLine: 1, endLine: 10, replacementContent: 'a\nb\nc' }];
    assert.equal(computeUpdatedLineNumber(5, replacements), 3);
  });
});

describe('getAutoFixThreads', () => {
  it('retorna fileReviewThreads do contexto', () => {
    const threads = [{ threadId: '1', filePath: '/a.ts', lineNumber: 1 } as any];
    assert.deepEqual(getAutoFixThreads({ fileReviewThreads: threads } as any), threads);
  });
});

describe('parseAutoFixCommitThreadIds', () => {
  it('returns null for non auto-fix commits', () => {
    assert.equal(parseAutoFixCommitThreadIds('pending from prior engine'), null);
  });

  it('parses thread ids from auto-fix commit subject', () => {
    assert.deepEqual(
      parseAutoFixCommitThreadIds('fix(#18): auto-fix issues from review threads [PRRT_a, PRRT_b]'),
      ['PRRT_a', 'PRRT_b'],
    );
  });

  it('returns empty array when auto-fix commit has no thread list', () => {
    assert.deepEqual(parseAutoFixCommitThreadIds('fix(#18): auto-fix issues from review threads'), []);
  });
});

describe('buildRecoverySummary', () => {
  it('includes marker, files, and thread ids', () => {
    const summary = buildRecoverySummary(['src/foo.ts'], ['PRRT_1']);
    assert.match(summary, /auto-fix-summary/);
    assert.match(summary, /dual-engine recovery path/);
    assert.match(summary, /src\/foo\.ts/);
    assert.match(summary, /PRRT_1/);
  });
});

describe('testAutoFixSummaryAlreadyPosted', () => {
  const botTag = 'Agentic Code Reviewer cursor-sdk';
  const summaryBody = `${AUTO_FIX_SUMMARY_MARKER}\n\n## Auto-Fix Summary\n\nApplied 1 fix.`;

  it('returns true when stored comment matches after bot-tag and marker normalization', () => {
    const stored = `${botTag}\n\n${AUTO_FIX_SUMMARY_MARKER}\n\n## Auto-Fix Summary\n\nApplied 1 fix.`;
    const reviewContext = {
      allThreads: {
        value: [
          {
            id: 1,
            status: 'active',
            comments: [{ id: 1, parentCommentId: 0, content: stored, commentType: 1 }],
          },
        ],
      },
    } as any;

    assert.equal(testAutoFixSummaryAlreadyPosted(reviewContext, botTag, summaryBody), true);
  });

  it('returns false when no prior auto-fix summary exists', () => {
    const reviewContext = {
      allThreads: {
        value: [
          {
            id: 1,
            status: 'active',
            comments: [{ id: 1, parentCommentId: 0, content: `${botTag}\n\nOther comment`, commentType: 1 }],
          },
        ],
      },
    } as any;

    assert.equal(testAutoFixSummaryAlreadyPosted(reviewContext, botTag, summaryBody), false);
  });

  it('ignores file-anchored threads', () => {
    const stored = `${botTag}\n\n${AUTO_FIX_SUMMARY_MARKER}\n\n## Auto-Fix Summary\n\nApplied 1 fix.`;
    const reviewContext = {
      allThreads: {
        value: [
          {
            id: 1,
            status: 'active',
            threadContext: { filePath: '/src/foo.ts' },
            comments: [{ id: 1, parentCommentId: 0, content: stored, commentType: 1 }],
          },
        ],
      },
    } as any;

    assert.equal(testAutoFixSummaryAlreadyPosted(reviewContext, botTag, summaryBody), false);
  });
});

describe('runAutoFixFlow', () => {
  const dummyLogger = {
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
    section: () => {},
  } as any;

  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupTempWorkspace() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-test-'));
    const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-remote-'));
    tempDirs.push(tmpDir, remoteDir);
    fs.mkdirSync(path.join(tmpDir, 'skills'));
    fs.writeFileSync(path.join(tmpDir, 'skills', 'AUTO_FIX.md'), 'dummy prompt');
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'linha 1\nlinha 2\nlinha 3');
    
    // Configura repositório git para evitar falhas nos comandos git
    execSync('git init -b master', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git init --bare', { cwd: remoteDir, stdio: 'ignore' });
    execSync(`git remote add origin "${remoteDir}"`, { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.name "test"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git add .', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: tmpDir, stdio: 'ignore' });
    
    return tmpDir;
  }

  function agentJson(payload: Record<string, unknown>): string {
    return `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  }

  it('não resolve threads quando replacements está vazio', async () => {
    const tmpDir = setupTempWorkspace();
    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 1, summary: 'test issue', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment: mock.fn(async () => true),
    } as any;
    const engine = {
      run: async () => ({ fullText: agentJson({ replacements: [], resolvedThreads: [] }) }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
  });

  it('encontra arquivo PascalCase usando filePath preservando case (regressão Linux)', async () => {
    const tmpDir = setupTempWorkspace();
    fs.mkdirSync(path.join(tmpDir, 'Controllers'), { recursive: true });
    const pascalFile = path.join(tmpDir, 'Controllers', 'AuditController.cs');
    fs.writeFileSync(pascalFile, 'linha 1\nlinha 2\nlinha 3');
    execSync('git add . && git commit -m "add pascal"', { cwd: tmpDir, stdio: 'ignore' });

    const config = {
      repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true,
      provider: 'github', organization: 'o', repositoryName: 'r', pullRequestId: 1,
      project: '', botTag: 'Agentic Code Reviewer test',
    } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/Controllers/AuditController.cs', lineNumber: 1, summary: 'authz missing', threadId: '1', botCommentId: 9 }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
      postPrComment: mock.fn(async () => true),
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 fix' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added authz check.' }],
        }),
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    const content = fs.readFileSync(pascalFile, 'utf8');
    assert.equal(content, 'linha 1 fix\nlinha 2\nlinha 3', 'arquivo PascalCase deve ser encontrado e alterado');
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
  });

  it('dry-run não grava arquivo nem resolve threads na API', async () => {
    const tmpDir = setupTempWorkspace();
    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: true, autoFix: true } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 1, summary: 'test issue', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment: mock.fn(async () => true),
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Fixed validation on line 1.' }],
        }),
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    const content = fs.readFileSync(path.join(tmpDir, 'file.txt'), 'utf8');
    assert.equal(content, 'linha 1\nlinha 2\nlinha 3', 'não deve gravar em disco no dry-run');
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0, 'não deve resolver threads via API no dry-run');
  });

  it('não resolve threads quando replacements é idempotente (sem alteração de conteúdo)', async () => {
    const tmpDir = setupTempWorkspace();
    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 1, summary: 'test issue', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment: mock.fn(async () => true),
    } as any;
    const engine = {
      run: async () => ({ fullText: '```json\n{"explanation":"ok","replacements":[{"startLine":1,"endLine":1,"replacementContent":"linha 1"}]}\n```' }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
  });

  it('com múltiplos arquivos, resolve apenas as threads dos arquivos alterados', async () => {
    const tmpDir = setupTempWorkspace();
    // Cria um segundo arquivo e comita para o git ficar limpo
    fs.writeFileSync(path.join(tmpDir, 'file2.txt'), 'linha 1\nlinha 2\nlinha 3');
    execSync('git add file2.txt && git commit -m "add file2"', { cwd: tmpDir, stdio: 'ignore' });

    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true, provider: 'github', organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 1, project: '', botTag: 'Agentic Code Reviewer test' } as any;
    const reviewContext = {
      fileReviewThreads: [
        { filePath: '/file.txt', lineNumber: 1, summary: 'test issue 1', threadId: '1', botCommentId: 100 },
        { filePath: '/file2.txt', lineNumber: 1, summary: 'test issue 2', threadId: '2', botCommentId: 200 },
      ],
    } as any;
    const postPrComment = mock.fn(async () => true);
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
      postPrComment,
    } as any;
    const engine = {
      run: async (cfg: any, task: any) => {
        if (task.name.includes('file.txt')) {
          // Arquivo 1: alteração real
          return {
            fullText: agentJson({
              replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 alterada' }],
              resolvedThreads: [{ threadId: '1', explanation: 'Fixed issue on line 1.' }],
            }),
          };
        } else {
          return { fullText: agentJson({ replacements: [], resolvedThreads: [] }) };
        }
      },
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    // Apenas a thread 1 de file.txt deve ser resolvida. A thread de file2.txt não deve ser incluída.
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    const calls = provider.resolvePullRequestReviewThreads.mock.calls;
    const resolvedItemsArg = calls[0].arguments[2];
    assert.equal(resolvedItemsArg.length, 1);
    assert.equal(resolvedItemsArg[0].threadId, 1);
    assert.equal(resolvedItemsArg[0].fileName, '/file.txt');
    // Verifica que o sumário foi publicado
    assert.equal(postPrComment.mock.callCount(), 1);
    const summaryBody = postPrComment.mock.calls[0].arguments[1] as string;
    assert.match(summaryBody, /auto-fix-summary/);
    assert.match(summaryBody, /file\.txt/);
    assert.match(summaryBody, /Fixed issue on line 1/);
  });

  it('resolve apenas threads listadas em resolvedThreads pelo agente', async () => {
    const tmpDir = setupTempWorkspace();
    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true, provider: 'github', organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 1, project: '', botTag: 'Agentic Code Reviewer test' } as any;
    const reviewContext = {
      fileReviewThreads: [
        { filePath: '/file.txt', lineNumber: 1, summary: 'test issue 1', threadId: '1', botCommentId: 100 },
        { filePath: '/file.txt', lineNumber: 3, summary: 'test issue 2', threadId: '2', botCommentId: 200 },
      ],
    } as any;
    const postPrComment = mock.fn(async () => true);
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
      postPrComment,
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 alterada' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Corrigido apenas thread 1.' }],
        }),
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    // Apenas a thread 1 foi listada em resolvedThreads.
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    const calls = provider.resolvePullRequestReviewThreads.mock.calls;
    const resolvedItemsArg = calls[0].arguments[2];
    assert.equal(resolvedItemsArg.length, 1);
    assert.equal(resolvedItemsArg[0].threadId, 1);
    assert.equal(resolvedItemsArg[0].lineNumber, 1);
    assert.equal(postPrComment.mock.callCount(), 1);
  });

  it('não fecha threads omitidas em resolvedThreads mesmo com replacement amplo', async () => {
    const tmpDir = setupTempWorkspace();
    const lines = ['linha 1', 'linha 2', 'linha 3', 'linha 4', 'linha 5'];
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), lines.join('\n'));
    execSync('git add file.txt && git commit -m "reset file" --amend --no-edit', { cwd: tmpDir, stdio: 'ignore' });

    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true, provider: 'github', organization: 'test-org', repositoryName: 'test-repo', pullRequestId: 1, project: '', botTag: 'Agentic Code Reviewer test' } as any;
    const reviewContext = {
      fileReviewThreads: [
        { filePath: '/file.txt', lineNumber: 1, summary: 'issue linha 1', threadId: '1', botCommentId: 100 },
        { filePath: '/file.txt', lineNumber: 5, summary: 'issue linha 5', threadId: '2', botCommentId: 200 },
      ],
    } as any;
    const postPrComment = mock.fn(async () => true);
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
      postPrComment,
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [
            {
              startLine: 1,
              endLine: 5,
              replacementContent: 'linha 1 corrigida\nlinha 2\nlinha 3\nlinha 4\nlinha 5',
            },
          ],
          resolvedThreads: [{ threadId: '1', explanation: 'Corrigido só o defeito da thread 1.' }],
        }),
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    const resolvedItemsArg = provider.resolvePullRequestReviewThreads.mock.calls[0].arguments[2];
    assert.equal(resolvedItemsArg.length, 1);
    assert.equal(resolvedItemsArg[0].threadId, 1);
    assert.equal(resolvedItemsArg[0].lineNumber, 1);
    assert.equal(postPrComment.mock.callCount(), 1);
  });

  it('não comita quando resolvedThreads está vazio', async () => {
    const tmpDir = setupTempWorkspace();
    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 3, summary: 'issue linha 3', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment: mock.fn(async () => true),
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 2, endLine: 2, replacementContent: 'linha 2 alterada' }],
          resolvedThreads: [],
        }),
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    const content = fs.readFileSync(path.join(tmpDir, 'file.txt'), 'utf8');
    assert.equal(content, 'linha 1\nlinha 2\nlinha 3');
  });

  it('recovery: publica commit pendente quando não há threads ativas (dual-engine)', async () => {
    const tmpDir = setupTempWorkspace();
    execSync('git push -u origin master', { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'linha 1\nlinha 2 alterada\nlinha 3');
    execSync('git add file.txt && git commit -m "pending from prior engine"', {
      cwd: tmpDir,
      stdio: 'ignore',
    });

    const remoteBefore = execSync('git ls-remote origin refs/heads/master', {
      cwd: tmpDir,
      encoding: 'utf8',
    })
      .trim()
      .split('\t')[0];

    const config = { repoRoot: tmpDir, runnerRoot: tmpDir, dryRun: false, autoFix: true } as any;
    const reviewContext = { fileReviewThreads: [] } as any;
    const postPrComment = mock.fn(async () => true);
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment,
    } as any;
    const engine = {
      run: mock.fn(async () => {
        throw new Error('engine não deve rodar sem threads');
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(engine.run.mock.callCount(), 0);
    assert.equal(postPrComment.mock.callCount(), 0);
    const remoteAfter = execSync('git ls-remote origin refs/heads/master', {
      cwd: tmpDir,
      encoding: 'utf8',
    })
      .trim()
      .split('\t')[0];
    assert.notEqual(remoteBefore, remoteAfter);
    const localHead = execSync('git rev-parse HEAD', { cwd: tmpDir, encoding: 'utf8' }).trim();
    assert.equal(localHead, remoteAfter);
  });

  it('recovery: publica sumário após push de commit auto-fix pendente', async () => {
    const tmpDir = setupTempWorkspace();
    execSync('git push -u origin master', { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'linha 1\nlinha 2 alterada\nlinha 3');
    execSync(
      'git add file.txt && git commit -m "fix(#18): auto-fix issues from review threads [PRRT_a]"',
      { cwd: tmpDir, stdio: 'ignore' },
    );

    const config = {
      repoRoot: tmpDir,
      runnerRoot: tmpDir,
      dryRun: false,
      autoFix: true,
      pullRequestId: 18,
      botTag: 'Agentic Code Reviewer test',
    } as any;
    const reviewContext = { fileReviewThreads: [], allThreads: { value: [] } } as any;
    const postPrComment = mock.fn(async () => true);
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment,
    } as any;
    const engine = {
      run: mock.fn(async () => {
        throw new Error('engine não deve rodar sem threads');
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(postPrComment.mock.callCount(), 1);
    const summaryBody = postPrComment.mock.calls[0].arguments[1] as string;
    assert.match(summaryBody, /auto-fix-summary/);
    assert.match(summaryBody, /dual-engine recovery path/);
    assert.match(summaryBody, /file\.txt/);
    assert.match(summaryBody, /PRRT_a/);
  });

  it('falha quando push falha antes de qualquer resolução de threads', async () => {
    const tmpDir = setupTempWorkspace();
    execSync('git remote remove origin', { cwd: tmpDir, stdio: 'ignore' });

    const config = {
      repoRoot: tmpDir,
      runnerRoot: tmpDir,
      dryRun: false,
      autoFix: true,
      pullRequestId: 42,
      autoFixBuildCommand: null,
    } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 1, summary: 'test issue', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 alterada' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Detalhe da correção aplicada.' }],
        }),
      }),
    } as any;

    await assert.rejects(
      () => runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger),
      /push falhou — resolução de threads e replies abortados/,
    );
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
  });

  it('aborta resolução e push quando build falha após commit', async () => {
    const tmpDir = setupTempWorkspace();
    const remoteUrl = execSync('git remote get-url origin', { cwd: tmpDir, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remoteUrl, encoding: 'utf8' }).trim();

    const config = {
      repoRoot: tmpDir,
      runnerRoot: tmpDir,
      dryRun: false,
      autoFix: true,
      pullRequestId: 77,
      autoFixBuildCommand: process.platform === 'win32' ? 'cmd /c exit 1' : 'false',
    } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 1, summary: 'test issue', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 alterada' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Detalhe da correção aplicada.' }],
        }),
      }),
    } as any;

    await assert.rejects(
      () => runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger),
      /build falhou após commit local/,
    );

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    const localLog = execSync('git log -1 --oneline', { cwd: tmpDir, encoding: 'utf8' });
    assert.match(localLog, /fix\(#77\): auto-fix issues from review threads/);
    const remoteHeadAfter = execSync('git rev-parse HEAD', { cwd: remoteUrl, encoding: 'utf8' }).trim();
    assert.equal(remoteHeadBefore, remoteHeadAfter, 'push não deve ocorrer quando build falha');
  });

  it('publica o push antes da resolução e aborta replies quando a resolução de threads falha (gate cooperativo)', async () => {
    const tmpDir = setupTempWorkspace();
    const remoteUrl = execSync('git remote get-url origin', { cwd: tmpDir, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remoteUrl, encoding: 'utf8' }).trim();

    const config = {
      repoRoot: tmpDir,
      runnerRoot: tmpDir,
      dryRun: false,
      autoFix: true,
      pullRequestId: 99,
    } as any;
    const reviewContext = {
      fileReviewThreads: [{ filePath: '/file.txt', lineNumber: 1, summary: 'test issue', threadId: '1' }],
    } as any;
    const provider = {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment: mock.fn(async () => true),
    } as any;
    const engine = {
      run: async () => ({
        fullText: agentJson({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'linha 1 alterada' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Detalhe da correção aplicada.' }],
        }),
      }),
    } as any;

    await runAutoFixFlow(config, reviewContext, provider, engine, dummyLogger);

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    const localLog = execSync('git log -1 --oneline', { cwd: tmpDir, encoding: 'utf8' });
    assert.match(localLog, /fix\(#99\): auto-fix issues from review threads/);
    const remoteHeadAfter = execSync('git rev-parse HEAD', { cwd: remoteUrl, encoding: 'utf8' }).trim();
    assert.notEqual(remoteHeadBefore, remoteHeadAfter, 'push deve ocorrer antes da resolução; resolução falha deixa as threads abertas com o fix já no remoto');
  });
});

describe('auto-fix thread outcomes (spec 00008 AC1-AC3)', () => {
  const dummyLogger = {
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
    section: () => {},
  } as any;
  const VALID_OUTCOMES = new Set(['fixed', 'reply-only', 'skipped']);
  const VALID_REASONS = new Set([
    'design-level',
    'cause-outside-diff',
    'pre-existing',
    'minor',
    'unsafe-fix',
    'already-replied',
  ]);
  const REPLY_ONLY_MARKER = '<!-- auto-fix-reply-only -->';
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setup(files: Record<string, string> = { 'file.txt': 'line 1\nline 2\nline 3' }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-outcomes-'));
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-outcomes-remote-'));
    tempDirs.push(dir, remote);
    fs.mkdirSync(path.join(dir, 'skills'));
    fs.writeFileSync(path.join(dir, 'skills', 'AUTO_FIX.md'), 'dummy prompt');
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    execSync('git init -b master', { cwd: dir, stdio: 'ignore' });
    execSync('git init --bare', { cwd: remote, stdio: 'ignore' });
    execSync(`git remote add origin "${remote}"`, { cwd: dir, stdio: 'ignore' });
    execSync('git config user.name "test"', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: dir, stdio: 'ignore' });
    execSync('git add . && git commit -m "initial"', { cwd: dir, stdio: 'ignore' });
    return dir;
  }

  function configFor(root: string): any {
    return {
      repoRoot: root,
      runnerRoot: root,
      dryRun: false,
      autoFix: true,
      provider: 'github',
      organization: 'o',
      repositoryName: 'r',
      pullRequestId: 1,
      project: '',
      botTag: 'Agentic Code Reviewer test',
      autoFixBuildCommand: null,
    };
  }

  /** `diffStats.allChangedFiles` may be passed as the array itself or as the diffStats object. */
  function changedFiles(files: string[]): any {
    return Object.assign([...files], { allChangedFiles: files });
  }

  function providerMock(): any {
    return {
      resolvePullRequestReviewThreads: mock.fn(async () => 0),
      postPrComment: mock.fn(async () => true),
      replyToThread: mock.fn(async () => true),
    };
  }

  function thread(overrides: Record<string, unknown> = {}): any {
    return {
      threadId: '1',
      filePath: '/file.txt',
      lineNumber: 1,
      status: 'active',
      summary: 'Missing null guard',
      description: 'Missing null guard on line 1.',
      botCommentId: 100,
      hasResolutionReply: false,
      origin: 'introduced',
      kind: 'important',
      ...overrides,
    };
  }

  function jsonResponse(payload: Record<string, unknown>): string {
    return `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  }

  /** Per-thread outcomes aggregated by runAutoFixFlow, tolerant of reasonable field names. */
  function outcomeRecords(result: any): Array<{ threadId: string; outcome: string; reasonCode: string }> {
    const records: Array<{ threadId: string; outcome: string; reasonCode: string }> = [];
    for (const value of Object.values(result ?? {})) {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const id = item.threadId ?? item.id;
        if (id == null) continue;
        const strings = Object.values(item).filter((v): v is string => typeof v === 'string');
        const outcome = strings.find((v) => VALID_OUTCOMES.has(v));
        const reasonCode = strings.find((v) => VALID_REASONS.has(v)) ?? '';
        if (outcome) records.push({ threadId: String(id), outcome, reasonCode });
      }
    }
    return records;
  }

  function assertOutcome(result: any, threadId: string, outcome: string, reasonCode?: string): void {
    const records = outcomeRecords(result);
    const match = records.find((r) => r.threadId === String(threadId));
    assert.ok(match, `expected recorded outcome for thread ${threadId}; got ${JSON.stringify(records)}`);
    assert.equal(match.outcome, outcome);
    if (reasonCode !== undefined) {
      assert.equal(match.reasonCode, reasonCode);
    }
  }

  it('declares the outcome taxonomy and reason vocabulary in both auto-fix contract prompts', () => {
    for (const name of ['AUTO_FIX.md', 'COOPERATIVE_FIX.md']) {
      const content = fs.readFileSync(path.join(repoRoot, 'skills', name), 'utf8').toLowerCase();
      for (const token of [...VALID_OUTCOMES, ...VALID_REASONS, 'reason code']) {
        assert.ok(content.includes(token), `${name} must declare ${token} in the auto-fix contract`);
      }
    }
  });

  it('auto-fix docs and prompts describe the push-before-resolve cooperative gate', () => {
    const expectations: Array<[string, string[]]> = [
      ['skills/AUTO_FIX.md', ['pushes** to the PR branch, and **closes each fixed thread**']],
      ['src/git/autofix-commit.ts', ['push antes da resolução']],
      ['docs/workflows.md', ['commit + build + push + resolve', 'push → resolve modified threads']],
      ['docs/index.md', ['pushes, and resolves the modified threads']],
      ['README.md', ['push na branch da PR, resolução de threads']],
      ['SPEC.md', ['realizar o push do commit para o repositório remoto e resolver as threads']],
      ['.sdw/specs/00008-steward-scoped-auto-fix-outcomes.md', ['commit → build gate → push → resolve fixed threads']],
      ['.github/workflows/auto-fix.yml', ['build, push ou resolução incompleta']],
      ['docs/auto-fix.md', ['current push → resolve order leaves the threads active']],
      ['docs/faq.md', ['**validation build**, push, and thread resolution']],
      ['.env.example', ['commit local → build → push → resolver threads', 'antes do push e da resolução de threads']],
      ['examples/consumer-github-workflow.yml', ['commits, builds, pushes, resolves threads']],
    ];
    for (const [relativePath, fragments] of expectations) {
      const content = fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
      for (const fragment of fragments) {
        assert.ok(content.includes(fragment), `${relativePath} must describe push-before-resolve: ${fragment}`);
      }
    }
    const stale = [
      ['skills/AUTO_FIX.md', 'with your detailed explanation, and **pushes**'],
      ['docs/workflows.md', 'commit + build + resolve + push'],
      ['docs/workflows.md', 'resolve modified threads → push'],
      ['.sdw/specs/00008-steward-scoped-auto-fix-outcomes.md', 'resolve fixed threads → push'],
      ['docs/faq.md', 'thread resolution and push'],
      ['.env.example', 'resolver threads → push'],
      ['.env.example', 'antes de resolver threads e push'],
      ['examples/consumer-github-workflow.yml', 'resolves threads, pushes'],
    ] as const;
    for (const [relativePath, fragment] of stale) {
      const content = fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
      assert.ok(!content.includes(fragment), `${relativePath} must not keep stale order: ${fragment}`);
    }
  });

  it('auto-fix docs describe non-correctable outcomes and every summary path (CR-002)', () => {
    const docs = fs.readFileSync(path.join(repoRoot, 'docs', 'auto-fix.md'), 'utf8');
    assert.ok(
      !docs.includes("aren't a correctable code issue are ignored by the sub-agent"),
      'docs/auto-fix.md must not claim non-correctable threads are ignored',
    );
    assert.ok(
      docs.includes('design-level requests get a posted `reply-only` reply and stay open'),
      'docs/auto-fix.md must describe the reply-only outcome for non-correctable threads',
    );
    assert.ok(
      docs.includes('are pre-filtered with zero engine calls'),
      'docs/auto-fix.md must describe deterministic pre-filtering',
    );
    assert.ok(
      docs.includes('but reply-only replies and/or a skipped-only auto-fix summary may still be posted'),
      'docs/auto-fix.md must not claim a no-commit run posts nothing',
    );
    const agents = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
    assert.ok(
      !agents.includes('on both the mixed-run path after a successful commit/build/push/resolve cycle and the reply-only-without-fixes path'),
      'AGENTS.md must not omit the skipped-only summary path',
    );
    assert.ok(agents.includes('and the skipped-only path (all pre-filtered or agent-skipped)'), 'AGENTS.md must name the skipped-only path');
    assert.ok(
      agents.includes('Only summaries for runs that pushed a fix carry the automatic review-round trigger note'),
      'AGENTS.md must scope the review-round trigger note to pushed runs',
    );
  });

  it('records one outcome and reason code for every active thread evaluated', async () => {
    const root = setup();
    const config = configFor(root);
    const provider = providerMock();
    const actors = [
      thread({ threadId: '1' }),
      thread({ threadId: '2', lineNumber: 2, origin: 'pre-existing', kind: 'important' }),
      thread({ threadId: '3', lineNumber: 3, origin: 'introduced', kind: 'minor' }),
      thread({ threadId: '4', filePath: '/outside.txt', origin: 'introduced', kind: 'important' }),
      thread({ threadId: '5', filePath: '/missing.txt', hasAutoFixReplyOnly: true }),
    ];
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      config,
      { fileReviewThreads: actors, allThreads: { value: [] }, pendingThreads: [] } as any,
      provider,
      engine,
      dummyLogger,
      changedFiles(['file.txt']),
    );

    const records = outcomeRecords(result);
    assert.equal(records.length, actors.length, 'every evaluated thread needs a recorded outcome');
    for (const record of records) {
      assert.ok(VALID_OUTCOMES.has(record.outcome), `unknown outcome: ${record.outcome}`);
    }
    assertOutcome(result, '1', 'fixed');
    assertOutcome(result, '2', 'skipped', 'pre-existing');
    assertOutcome(result, '3', 'skipped', 'minor');
    assertOutcome(result, '4', 'skipped', 'cause-outside-diff');
    assertOutcome(result, '5', 'skipped', 'already-replied');
  });

  it('rejects unknown outcome and reason codes from the subagent contract', async () => {
    const root = setup();
    const provider = providerMock();
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [
            {
              threadId: '1',
              outcome: 'reply-only',
              reasonCode: 'design-level',
              replyBody: 'This requires an architectural decision; please confirm the intended API.',
            },
            { threadId: '2', outcome: 'force-push', reasonCode: 'mystery' },
          ],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [thread({ threadId: '1' }), thread({ threadId: '2', lineNumber: 2 })],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      dummyLogger,
      changedFiles(['file.txt']),
    );

    const records = outcomeRecords(result);
    assertOutcome(result, '1', 'reply-only', 'design-level');
    for (const record of records) {
      assert.ok(VALID_OUTCOMES.has(record.outcome), `unknown outcome accepted: ${record.outcome}`);
      assert.ok(VALID_REASONS.has(record.reasonCode), `unknown reason code accepted: ${record.reasonCode}`);
    }
    assert.ok(!JSON.stringify(result).includes('force-push'));
    assert.ok(!JSON.stringify(result).includes('mystery'));
  });

  for (const [label, overrides] of [
    ['pre-existing', { origin: 'pre-existing', kind: 'important' }],
    ['minor', { origin: 'introduced', kind: 'minor' }],
    ['already-replied', { origin: 'introduced', kind: 'important', hasAutoFixReplyOnly: true }],
  ] as const) {
    it(`skips ${label} threads without an engine call and records the exact reason code`, async () => {
      const root = setup();
      const file = path.join(root, 'file.txt');
      const before = fs.readFileSync(file, 'utf8');
      const provider = providerMock();
      const engine = { run: mock.fn(async () => { throw new Error('engine must not run'); }) } as any;
      const botTag = 'Agentic Code Reviewer test';
      const reviewContext = {
        fileReviewThreads: [thread(overrides)],
        allThreads: {
          value: [
            {
              id: 10,
              status: 'active',
              threadContext: { filePath: '/file.txt', rightFileStart: { line: 1 } },
              comments: [
                { id: 100, parentCommentId: 0, content: 'Missing null guard', commentType: 1 },
                ...(label === 'already-replied'
                  ? [
                      {
                        id: 101,
                        parentCommentId: 100,
                        content: `${botTag}\n\n${REPLY_ONLY_MARKER}\n\nDesign-level request.`,
                        commentType: 1,
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
        pendingThreads: [],
      } as any;

      const result = await runAutoFixFlow(
        configFor(root),
        reviewContext,
        provider,
        engine,
        dummyLogger,
        changedFiles(['file.txt']),
      );

      assert.equal(engine.run.mock.callCount(), 0, `${label} thread must not trigger an engine call`);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
      assert.equal(provider.replyToThread.mock.callCount(), 0);
      assert.deepEqual(outcomeRecords(result), [{ threadId: '1', outcome: 'skipped', reasonCode: label }]);
    });
  }

  it('re-evaluates an already-replied thread when a newer human comment follows the bot reply', async () => {
    const root = setup();
    const file = path.join(root, 'file.txt');
    const botTag = 'Agentic Code Reviewer test';
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [thread({ hasAutoFixReplyOnly: false })],
        allThreads: {
          value: [
            {
              id: 10,
              status: 'active',
              threadContext: { filePath: '/file.txt', rightFileStart: { line: 1 } },
              comments: [
                { id: 100, parentCommentId: 0, content: 'Missing null guard', commentType: 1 },
                {
                  id: 101,
                  parentCommentId: 100,
                  content: `${botTag}\n\n${REPLY_ONLY_MARKER}\n\nDesign-level request.`,
                  commentType: 1,
                },
                { id: 102, parentCommentId: 100, content: 'HUMAN_ANSWER_TOKEN: use approach A.', commentType: 1 },
              ],
            },
          ],
        },
        pendingThreads: [],
      } as any,
      providerMock(),
      engine,
      dummyLogger,
      changedFiles(['file.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 1);
    // CR-001: the human follow-up that re-enabled evaluation must reach the
    // subagent prompt, not just the stale root description.
    const prompt = engine.run.mock.calls[0]!.arguments[1].prompt as string;
    assert.ok(prompt.includes('HUMAN_ANSWER_TOKEN: use approach A.'), `prompt missing human follow-up:\n${prompt}`);
    assert.equal(fs.readFileSync(file, 'utf8'), 'line 1 fixed\nline 2\nline 3');
    assertOutcome(result, '1', 'fixed');
  });

  it('does not skip a thread whose root comment only quotes the reply-only marker (fallback detection)', async () => {
    const root = setup();
    const file = path.join(root, 'file.txt');
    const botTag = 'Agentic Code Reviewer test';
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        // No hasAutoFixReplyOnly flag: the runner fallback derives it from comments.
        fileReviewThreads: [thread()],
        allThreads: {
          value: [
            {
              id: 1,
              status: 'active',
              threadContext: { filePath: '/file.txt', rightFileStart: { line: 1 } },
              comments: [
                {
                  id: 100,
                  parentCommentId: 0,
                  content: `${botTag}\nMissing null guard — this finding mentions ${REPLY_ONLY_MARKER} as an example.`,
                  commentType: 1,
                },
              ],
            },
          ],
        },
        pendingThreads: [],
      } as any,
      providerMock(),
      engine,
      dummyLogger,
      changedFiles(['file.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'line 1 fixed\nline 2\nline 3');
    assertOutcome(result, '1', 'fixed');
  });

  it('re-evaluates via fallback when a newer human comment quoting the bot tag follows the bot reply', async () => {
    const root = setup();
    const file = path.join(root, 'file.txt');
    const botTag = 'Agentic Code Reviewer test';
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [thread()],
        allThreads: {
          value: [
            {
              id: 1,
              status: 'active',
              threadContext: { filePath: '/file.txt', rightFileStart: { line: 1 } },
              comments: [
                { id: 100, parentCommentId: 0, content: 'Missing null guard', commentType: 1 },
                {
                  id: 101,
                  parentCommentId: 100,
                  content: `${botTag}\n\n${REPLY_ONLY_MARKER}\n\nDesign-level request.`,
                  commentType: 1,
                },
                {
                  id: 102,
                  parentCommentId: 100,
                  content: `Regarding ${botTag}, please apply the guard now.`,
                  commentType: 1,
                },
              ],
            },
          ],
        },
        pendingThreads: [],
      } as any,
      providerMock(),
      engine,
      dummyLogger,
      changedFiles(['file.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'line 1 fixed\nline 2\nline 3');
    assertOutcome(result, '1', 'fixed');
  });

  it('skips out-of-diff threads with cause-outside-diff while fixing introduced threads inside the diff', async () => {
    const root = setup({ 'file.txt': 'line 1\nline 2\nline 3', 'outside.txt': 'untouched\n' });
    const inDiff = path.join(root, 'file.txt');
    const outside = path.join(root, 'outside.txt');
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '2', explanation: 'Added the missing null guard.' }],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({ threadId: '1', filePath: '/outside.txt' }),
          // Legacy thread without origin/kind markers must stay eligible (spec 00006 legacy invariant).
          thread({ threadId: '2', filePath: '/file.txt', origin: undefined, kind: undefined }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      providerMock(),
      engine,
      dummyLogger,
      changedFiles(['file.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 1, 'only in-diff files reach the engine');
    assert.match(engine.run.mock.calls[0]!.arguments[1].name, /autofix-file\.txt/);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched\n');
    assert.equal(fs.readFileSync(inDiff, 'utf8'), 'line 1 fixed\nline 2\nline 3');
    assertOutcome(result, '1', 'skipped', 'cause-outside-diff');
    assertOutcome(result, '2', 'fixed');
  });
});

describe('auto-fix reply-only outcomes and mixed-run gating (spec 00008 AC4-AC6)', () => {
  const botTag = 'Agentic Code Reviewer test';
  const draftedReply = 'This request changes the public API; please confirm the intended design first.';
  const tempDirs: string[] = [];
  const warnings: string[] = [];
  const logger = {
    info: () => {},
    error: () => {},
    warn: (msg: string) => { warnings.push(msg); },
    debug: () => {},
    section: () => {},
  } as any;

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    warnings.length = 0;
  });

  function setup(files: Record<string, string>): { root: string; remote: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-reply-only-'));
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-reply-only-remote-'));
    tempDirs.push(root, remote);
    fs.mkdirSync(path.join(root, 'skills'));
    fs.writeFileSync(path.join(root, 'skills', 'AUTO_FIX.md'), 'dummy prompt');
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), content);
    }
    execSync('git init -b master', { cwd: root, stdio: 'ignore' });
    execSync('git init --bare', { cwd: remote, stdio: 'ignore' });
    execSync(`git remote add origin "${remote}"`, { cwd: root, stdio: 'ignore' });
    execSync('git config user.name "test"', { cwd: root, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: root, stdio: 'ignore' });
    execSync('git add . && git commit -m "initial"', { cwd: root, stdio: 'ignore' });
    execSync('git push -u origin master', { cwd: root, stdio: 'ignore' });
    return { root, remote };
  }

  function configFor(root: string, overrides: Record<string, unknown> = {}): any {
    return {
      repoRoot: root,
      runnerRoot: root,
      dryRun: false,
      autoFix: true,
      provider: 'github',
      organization: 'o',
      repositoryName: 'r',
      pullRequestId: 1,
      project: '',
      botTag,
      autoFixBuildCommand: null,
      ...overrides,
    };
  }

  function changedFiles(files: string[]): any {
    return Object.assign([...files], { allChangedFiles: files });
  }

  function thread(overrides: Record<string, unknown> = {}): any {
    return {
      threadId: '1',
      filePath: '/file.txt',
      lineNumber: 1,
      status: 'active',
      summary: 'Missing null guard',
      description: 'Missing null guard on line 1.',
      botCommentId: 100,
      hasResolutionReply: false,
      origin: 'introduced',
      kind: 'important',
      ...overrides,
    };
  }

  function jsonResponse(payload: Record<string, unknown>): string {
    return `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  }

  function providerMock(events: string[]): any {
    return {
      resolvePullRequestReviewThreads: mock.fn(async () => {
        events.push('resolve');
        return 1;
      }),
      postPrComment: mock.fn(async () => {
        events.push('summary');
        return true;
      }),
      replyToThread: mock.fn(async () => {
        events.push('reply');
        return true;
      }),
    };
  }

  function assertTaggedReply(provider: any, threadId: string): void {
    assert.equal(provider.replyToThread.mock.callCount(), 1, 'expected exactly one reply-only post');
    const call = provider.replyToThread.mock.calls[0];
    assert.equal(String(call.arguments[1]?.threadId), String(threadId));
    const sentText = [call.arguments[0], call.arguments[2]]
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    assert.ok(sentText.includes(AUTO_FIX_REPLY_ONLY_MARKER), `reply must carry ${AUTO_FIX_REPLY_ONLY_MARKER}: ${sentText}`);
    assert.ok(sentText.includes(draftedReply), `reply must include the drafted text: ${sentText}`);
  }

  function mixedRunEngine(): any {
    return {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
          outcomes: [
            { threadId: '2', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;
  }

  function mixedRunContext(): any {
    return {
      fileReviewThreads: [
        thread({ threadId: '1', filePath: '/file.txt', lineNumber: 1 }),
        thread({
          threadId: '2',
          filePath: '/file.txt',
          lineNumber: 3,
          summary: 'Redesign the API',
          description: 'Redesign the public API before applying a local fix.',
        }),
      ],
      allThreads: { value: [] },
      pendingThreads: [],
    };
  }

  it('posts the tagged reply after a mixed run succeeds, resolving only fixed threads and leaving the reply-only file untouched', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3', 'design.txt': 'design draft\n' });
    const events: string[] = [];
    const provider = providerMock(events);
    const engine = {
      run: mock.fn(async (_config: any, task: any) => {
        if (task.name.includes('file.txt')) {
          return {
            fullText: jsonResponse({
              replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
              resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
              outcomes: [{ threadId: '1', outcome: 'fixed' }],
            }),
          };
        }
        return {
          fullText: jsonResponse({
            replacements: [],
            resolvedThreads: [],
            outcomes: [
              { threadId: '2', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
            ],
          }),
        };
      }),
    } as any;
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({ threadId: '1', filePath: '/file.txt', lineNumber: 1 }),
          thread({
            threadId: '2',
            filePath: '/design.txt',
            lineNumber: 1,
            summary: 'Redesign the API',
            description: 'Redesign the public API before applying a local fix.',
          }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt', 'design.txt']),
    );

    assertTaggedReply(provider, '2');
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    const resolvedItems = provider.resolvePullRequestReviewThreads.mock.calls[0].arguments[2] as any[];
    assert.deepEqual(resolvedItems.map((item) => String(item.threadId)), ['1']);
    assert.ok(events.indexOf('resolve') < events.indexOf('reply'), 'replies must post only after fix resolution and push');
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'line 1 fixed\nline 2\nline 3');
    assert.equal(fs.readFileSync(path.join(root, 'design.txt'), 'utf8'), 'design draft\n');
    const committedFiles = execSync('git show --name-only --pretty=format: HEAD', { cwd: root, encoding: 'utf8' }).trim();
    assert.deepEqual(committedFiles.split(/\r?\n/), ['file.txt']);
    assert.notEqual(
      execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(),
      remoteHeadBefore,
      'an unresolved reply-only thread must never block pushing verified fixed threads',
    );
    assert.equal(result.outcomes.find((o) => o.threadId === '1')?.outcome, 'fixed');
    assert.equal(result.outcomes.find((o) => o.threadId === '2')?.outcome, 'reply-only');
  });

  it('discards a mixed-file change whose replacements touch a reply-only thread line in the same file', async () => {
    const { root } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock([]);
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [
            { startLine: 1, endLine: 1, replacementContent: 'line 1 MUTATED' },
            { startLine: 3, endLine: 3, replacementContent: 'line 3 fixed' },
          ],
          resolvedThreads: [{ threadId: '2', explanation: 'Fixed the line 3 issue.' }],
          outcomes: [
            { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({
            threadId: '1',
            filePath: '/file.txt',
            lineNumber: 1,
            summary: 'Redesign the API',
            description: 'Redesign the public API before applying a local fix.',
          }),
          thread({ threadId: '2', filePath: '/file.txt', lineNumber: 3 }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'line 1\nline 2\nline 3');
    assert.equal(provider.replyToThread.mock.callCount(), 0, 'touched reply-only claim must not be recorded or posted');
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    // CR-002: the discarded change leaves every thread skipped, so a
    // skipped-only summary (no reply, no resolution) is posted.
    assert.equal(provider.postPrComment.mock.callCount(), 1);
    assert.ok(
      (provider.postPrComment.mock.calls[0].arguments[1] as string).includes('unsafe-fix'),
      'skipped-only summary must list the unsafe-fix reason code',
    );
    assert.equal(result.resolvedCount, 0);
    assert.equal(result.outcomes.find((o) => o.threadId === '1')?.outcome, 'skipped');
    assert.equal(result.outcomes.find((o) => o.threadId === '1')?.reasonCode, 'unsafe-fix');
    assert.equal(result.outcomes.find((o) => o.threadId === '2')?.outcome, 'skipped');
    assert.ok(warnings.some((msg) => msg.includes('non-fixed')), 'discard must be logged');
  });

  it('discards a change touching a pre-filtered thread line in the same file while keeping its pre-filter outcome', async () => {
    const { root } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock([]);
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [
            { startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' },
            { startLine: 3, endLine: 3, replacementContent: 'line 3 MUTATED' },
          ],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
          outcomes: [],
        }),
      })),
    } as any;

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({ threadId: '1', filePath: '/file.txt', lineNumber: 1 }),
          thread({ threadId: '2', filePath: '/file.txt', lineNumber: 3, origin: 'pre-existing', kind: 'important' }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'line 1\nline 2\nline 3');
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(result.outcomes.find((o) => o.threadId === '2')?.outcome, 'skipped');
    assert.equal(result.outcomes.find((o) => o.threadId === '2')?.reasonCode, 'pre-existing');
    assert.equal(result.outcomes.find((o) => o.threadId === '1')?.outcome, 'skipped');
    assert.equal(result.outcomes.find((o) => o.threadId === '1')?.reasonCode, 'unsafe-fix');
  });

  it('posts the tagged drafted reply without modifying files or resolving the thread in a reply-only run', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock([]);
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [
            { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    await runAutoFixFlow(
      configFor(root),
      { fileReviewThreads: [thread()], allThreads: { value: [] }, pendingThreads: [] } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assertTaggedReply(provider, '1');
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'line 1\nline 2\nline 3');
    assert.equal(execSync('git status --porcelain', { cwd: root, encoding: 'utf8' }).trim(), '');
    assert.equal(execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim(), headBefore);
    assert.equal(execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(), remoteHeadBefore);
  });

  it('posts no replies and resolves no threads when the build gate fails in a mixed run', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock([]);
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    await assert.rejects(
      () =>
        runAutoFixFlow(
          configFor(root, {
            pullRequestId: 77,
            autoFixBuildCommand: process.platform === 'win32' ? 'cmd /c exit 1' : 'false',
          }),
          mixedRunContext(),
          provider,
          mixedRunEngine(),
          logger,
          changedFiles(['file.txt']),
        ),
      /build falhou após commit local/,
    );

    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(), remoteHeadBefore);
  });

  it('posts no replies and resolves no threads when push fails in a mixed run', async () => {
    const { root } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    execSync('git remote remove origin', { cwd: root, stdio: 'ignore' });
    const provider = providerMock([]);

    await assert.rejects(
      () =>
        runAutoFixFlow(
          configFor(root, { pullRequestId: 42 }),
          mixedRunContext(),
          provider,
          mixedRunEngine(),
          logger,
          changedFiles(['file.txt']),
        ),
      /push falhou — resolução de threads e replies abortados/,
    );

    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(provider.postPrComment.mock.callCount(), 0);
  });

  it('posts no replies or summary when thread resolution is incomplete after a successful push in a mixed run', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const events: string[] = [];
    const provider = providerMock(events);
    provider.resolvePullRequestReviewThreads = mock.fn(async () => {
      events.push('resolve');
      return 0;
    });
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      mixedRunContext(),
      provider,
      mixedRunEngine(),
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.postPrComment.mock.callCount(), 0);
    assert.equal(result.resolvedCount, 0);
    // CR-001: no reply was posted on this path, so no reply-only outcome may
    // be returned; the pushed code fix keeps its `fixed` outcome.
    assert.ok(
      !result.outcomes.some((o) => o.outcome === 'reply-only'),
      `incomplete resolution must not record a reply-only outcome: ${JSON.stringify(result.outcomes)}`,
    );
    assert.deepEqual(result.outcomes.find((o) => o.threadId === '2'), {
      threadId: '2',
      outcome: 'skipped',
      reasonCode: 'unsafe-fix',
    });
    assert.notEqual(
      execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(),
      remoteHeadBefore,
      'the verified fix is already pushed when resolution fails; threads stay open for manual resolution',
    );
  });

  it('records no fixed or reply-only outcome when the local commit fails in a mixed run (CR-001)', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const hookPath = path.join(root, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n', { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(hookPath, 0o755);
    const provider = providerMock([]);
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      mixedRunContext(),
      provider,
      mixedRunEngine(),
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(result.resolvedCount, 0);
    assert.ok(
      !result.outcomes.some((o) => o.outcome === 'fixed' || o.outcome === 'reply-only'),
      `commit failure must not record fixed or reply-only outcomes: ${JSON.stringify(result.outcomes)}`,
    );
    assert.deepEqual(result.outcomes, [
      { threadId: '1', outcome: 'skipped', reasonCode: 'unsafe-fix' },
      { threadId: '2', outcome: 'skipped', reasonCode: 'unsafe-fix' },
    ]);
    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(provider.postPrComment.mock.callCount(), 0);
    assert.equal(execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(), remoteHeadBefore);
  });

  it('does not fail a completed push when posting a reply-only comment fails', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock([]);
    provider.replyToThread = mock.fn(async () => false);
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      mixedRunContext(),
      provider,
      mixedRunEngine(),
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 1);
    const resolvedItems = provider.resolvePullRequestReviewThreads.mock.calls[0].arguments[2] as any[];
    assert.deepEqual(resolvedItems.map((item) => String(item.threadId)), ['1']);
    assert.notEqual(execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(), remoteHeadBefore);
    assert.ok(
      warnings.some((msg) => /reply|comment/i.test(msg)),
      'reply failure must surface as a warning',
    );
    // CR-001: a reply that returned false was never posted, so the outcome
    // and the posted summary must not claim it under Replied.
    assert.ok(
      !result.outcomes.some((o) => o.outcome === 'reply-only'),
      `failed reply must not record a reply-only outcome: ${JSON.stringify(result.outcomes)}`,
    );
    assert.deepEqual(result.outcomes.find((o) => o.threadId === '2'), {
      threadId: '2',
      outcome: 'skipped',
      reasonCode: 'unsafe-fix',
    });
    assert.equal(provider.postPrComment.mock.callCount(), 1);
    const summary = provider.postPrComment.mock.calls[0].arguments[1] as string;
    const repliedSection = summary.split('### Replied')[1]?.split('### Skipped')[0] ?? '';
    const skippedSection = summary.split('### Skipped')[1] ?? '';
    assert.ok(!repliedSection.includes('`2`'), `failed reply must not appear under Replied: ${repliedSection}`);
    assert.ok(skippedSection.includes('`2`'), `failed reply must appear under Skipped: ${skippedSection}`);
    assert.ok(skippedSection.includes('unsafe-fix'), `skipped entry must carry unsafe-fix: ${skippedSection}`);
  });

  it('GithubProvider.replyToThread posts the tagged reply without resolving the thread', async () => {
    const { root } = setup({ 'file.txt': 'line 1\n' });
    const provider = new GithubProvider();
    await provider.initialize(configFor(root), logger);
    const posts: any[] = [];
    const client = (provider as any).client;
    client.restPost = async (postPath: string, body: unknown) => {
      posts.push({ path: postPath, body });
      return { id: 456 };
    };
    client.graphql = async (query: string, variables?: Record<string, unknown>) => {
      posts.push({ query, variables });
      return {};
    };
    client.request = async (method: string, postPath: string, body?: unknown) => {
      posts.push({ method, path: postPath, body });
      return { id: 456 };
    };

    const ok = await provider.replyToThread(
      botTag,
      thread({ threadId: '2', botCommentId: 200 }),
      draftedReply,
      () => {},
    );

    assert.equal(ok, true);
    assert.equal(posts.length, 1);
    const sent = JSON.stringify(posts[0]);
    assert.ok(sent.includes(AUTO_FIX_REPLY_ONLY_MARKER), `GitHub reply must carry ${AUTO_FIX_REPLY_ONLY_MARKER}: ${sent}`);
    assert.ok(sent.includes(draftedReply));
    assert.ok(sent.includes(botTag));
    assert.ok(!/resolveReviewThread/i.test(sent), 'reply-only must not resolve the thread');
    assert.match(sent, /\b(2|200)\b/, 'reply must target the given thread');
  });

  it('AdoProvider.replyToThread posts the tagged reply without closing the thread', async () => {
    const { root } = setup({ 'file.txt': 'line 1\n' });
    const provider = new AdoProvider();
    await provider.initialize(configFor(root), logger);
    const posts: any[] = [];
    (provider as any).ado.post = async (postPath: string, body: unknown) => {
      posts.push({ path: postPath, body });
      return { id: 789 };
    };
    (provider as any).ado.patch = async (postPath: string, body: unknown) => {
      posts.push({ method: 'PATCH', path: postPath, body });
      return { id: 789 };
    };

    const ok = await provider.replyToThread(botTag, thread({ threadId: '2' }), draftedReply, () => {});

    assert.equal(ok, true);
    const sent = JSON.stringify(posts);
    assert.ok(sent.includes(AUTO_FIX_REPLY_ONLY_MARKER), `ADO reply must carry ${AUTO_FIX_REPLY_ONLY_MARKER}: ${sent}`);
    assert.ok(sent.includes(draftedReply));
    assert.ok(sent.includes(botTag));
    assert.ok(sent.includes('2'));
    assert.ok(!sent.includes('"status":"closed"'), 'reply-only must not close the thread');
    assert.equal(posts.filter((entry) => entry.method === 'PATCH').length, 0);
  });
});

describe('auto-fix summary outcomes and reply-only-without-fixes path (spec 00008 AC7-AC8)', () => {
  const botTag = 'Agentic Code Reviewer test';
  const draftedReply = 'This changes the public API; please confirm the intended design first.';
  const secondReply = 'Renaming the table requires a migration plan before a local fix.';
  const tempDirs: string[] = [];
  const logger = {
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
    section: () => {},
  } as any;

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setup(files: Record<string, string>): { root: string; remote: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-summary-'));
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-summary-remote-'));
    tempDirs.push(root, remote);
    fs.mkdirSync(path.join(root, 'skills'));
    fs.writeFileSync(path.join(root, 'skills', 'AUTO_FIX.md'), 'dummy prompt');
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), content);
    }
    execSync('git init -b master', { cwd: root, stdio: 'ignore' });
    execSync('git init --bare', { cwd: remote, stdio: 'ignore' });
    execSync(`git remote add origin "${remote}"`, { cwd: root, stdio: 'ignore' });
    execSync('git config user.name "test"', { cwd: root, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: root, stdio: 'ignore' });
    execSync('git add . && git commit -m "initial"', { cwd: root, stdio: 'ignore' });
    execSync('git push -u origin master', { cwd: root, stdio: 'ignore' });
    return { root, remote };
  }

  function configFor(root: string, overrides: Record<string, unknown> = {}): any {
    return {
      repoRoot: root,
      runnerRoot: root,
      dryRun: false,
      autoFix: true,
      provider: 'github',
      organization: 'o',
      repositoryName: 'r',
      pullRequestId: 1,
      project: '',
      botTag,
      autoFixBuildCommand: null,
      ...overrides,
    };
  }

  function changedFiles(files: string[]): any {
    return Object.assign([...files], { allChangedFiles: files });
  }

  function thread(overrides: Record<string, unknown> = {}): any {
    return {
      threadId: '1',
      filePath: '/file.txt',
      lineNumber: 1,
      status: 'active',
      summary: 'Missing null guard',
      description: 'Missing null guard on line 1.',
      botCommentId: 100,
      hasResolutionReply: false,
      origin: 'introduced',
      kind: 'important',
      ...overrides,
    };
  }

  function jsonResponse(payload: Record<string, unknown>): string {
    return `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  }

  function providerMock(): any {
    return {
      resolvePullRequestReviewThreads: mock.fn(async () => 1),
      postPrComment: mock.fn(async () => true),
      replyToThread: mock.fn(async () => true),
    };
  }

  function summaryBody(provider: any): string {
    assert.equal(provider.postPrComment.mock.callCount(), 1, 'expected exactly one auto-fix summary post');
    const body = provider.postPrComment.mock.calls[0].arguments[1] as string;
    assert.ok(body.includes(AUTO_FIX_SUMMARY_MARKER), 'summary must carry AUTO_FIX_SUMMARY_MARKER');
    return body;
  }

  function sectionsOf(summary: string): Array<{ heading: string; body: string }> {
    const sections: Array<{ heading: string; body: string }> = [];
    let current: { heading: string; body: string } | undefined;
    for (const line of summary.split(/\r?\n/)) {
      const match = line.match(/^#{2,4}\s+(.+?)\s*$/);
      if (match) {
        current = { heading: match[1], body: '' };
        sections.push(current);
      } else if (current) {
        current.body += `${line}\n`;
      }
    }
    return sections;
  }

  function section(summary: string, heading: RegExp): string {
    const sections = sectionsOf(summary);
    const match = sections.find((entry) => heading.test(entry.heading));
    assert.ok(
      match,
      `expected summary section ${heading}; got [${sections.map((entry) => entry.heading).join(' | ')}]\n${summary}`,
    );
    return match.body;
  }

  function assertNoGitMutation(root: string, remote: string, headBefore: string, remoteHeadBefore: string): void {
    assert.equal(execSync('git status --porcelain', { cwd: root, encoding: 'utf8' }).trim(), '');
    assert.equal(execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim(), headBefore);
    assert.equal(execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(), remoteHeadBefore);
    assert.doesNotMatch(execSync('git log -1 --format=%s', { cwd: root, encoding: 'utf8' }), /auto-fix issues from review threads/);
  }

  it('posts every drafted reply and the auto-fix summary in a reply-only run without creating a commit or pushing', async () => {
    const { root, remote } = setup({
      'file.txt': 'line 1\nline 2\nline 3',
      'design.txt': 'design draft\n',
    });
    const provider = providerMock();
    const engine = {
      run: mock.fn(async (_config: any, task: any) => ({
        fullText: task.name.includes('design.txt')
          ? jsonResponse({
              replacements: [],
              resolvedThreads: [],
              outcomes: [
                { threadId: '2', outcome: 'reply-only', reasonCode: 'design-level', replyBody: secondReply },
              ],
            })
          : jsonResponse({
              replacements: [],
              resolvedThreads: [],
              outcomes: [
                { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
              ],
            }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({ threadId: '1', filePath: '/file.txt', lineNumber: 1, summary: 'Redesign the API' }),
          thread({ threadId: '2', filePath: '/design.txt', lineNumber: 1, summary: 'Rename the table' }),
          thread({ threadId: '3', origin: 'pre-existing', kind: 'important' }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt', 'design.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 2);
    assert.equal(provider.replyToThread.mock.callCount(), 2);
    const sentReplies = provider.replyToThread.mock.calls
      .map((call) => [call.arguments[0], call.arguments[2]].filter((v): v is string => typeof v === 'string').join('\n'))
      .join('\n');
    assert.ok(sentReplies.includes(AUTO_FIX_REPLY_ONLY_MARKER));
    assert.ok(sentReplies.includes(draftedReply));
    assert.ok(sentReplies.includes(secondReply));
    assert.ok(summaryBody(provider).includes(AUTO_FIX_SUMMARY_MARKER));
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(result.resolvedCount, 0);
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);
  });

  it('posts no replies or summary and leaves git untouched in a dry-run reply-only run', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock();
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [
            { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    await runAutoFixFlow(
      configFor(root, { dryRun: true }),
      { fileReviewThreads: [thread()], allThreads: { value: [] }, pendingThreads: [] } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.postPrComment.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);
  });

  it('summary in a mixed run lists Fixed, Replied, and Skipped threads with their reason codes and open reply state', async () => {
    const { root, remote } = setup({
      'file.txt': 'line 1\nline 2\nline 3',
      'design.txt': 'design draft\n',
    });
    const provider = providerMock();
    const engine = {
      run: mock.fn(async (_config: any, task: any) => ({
        fullText: task.name.includes('design.txt')
          ? jsonResponse({
              replacements: [],
              resolvedThreads: [],
              outcomes: [
                { threadId: '2', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
              ],
            })
          : jsonResponse({
              replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
              resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
              outcomes: [{ threadId: '1', outcome: 'fixed' }],
            }),
      })),
    } as any;
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({ threadId: '1', filePath: '/file.txt', lineNumber: 1 }),
          thread({ threadId: '2', filePath: '/design.txt', lineNumber: 1, summary: 'Redesign the API' }),
          thread({ threadId: '3', filePath: '/file.txt', lineNumber: 2, origin: 'pre-existing', kind: 'important' }),
          thread({ threadId: '4', filePath: '/file.txt', lineNumber: 3, origin: 'introduced', kind: 'minor' }),
          thread({ threadId: '5', filePath: '/outside.txt', lineNumber: 1 }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt', 'design.txt']),
    );

    assert.notEqual(
      execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(),
      remoteHeadBefore,
      'an unresolved reply-only thread must not block pushing verified fixed threads',
    );
    const resolvedItems = provider.resolvePullRequestReviewThreads.mock.calls[0].arguments[2] as any[];
    assert.deepEqual(resolvedItems.map((item) => String(item.threadId)), ['1']);

    const summary = summaryBody(provider);
    // CR-002: a pushed mixed run keeps the automatic review-round note.
    assert.ok(summary.includes('A new code review round will be triggered automatically'));
    const fixed = section(summary, /^Fixed\b/i);
    const replied = section(summary, /^Replied\b/i);
    const skipped = section(summary, /^Skipped\b/i);

    assert.match(fixed, /\b1\b/);
    assert.ok(!/\b[2-5]\b/.test(fixed), `fixed section must list only fixed threads: ${fixed}`);
    assert.match(replied, /\b2\b/);
    assert.ok(replied.includes('design-level'), `replied section should include design-level: ${replied}`);
    assert.match(replied, /\b(open|unresolved)\b/i, 'replied section must make the open state explicit');
    for (const [id, reasonCode] of [
      ['3', 'pre-existing'],
      ['4', 'minor'],
      ['5', 'cause-outside-diff'],
    ]) {
      assert.match(skipped, new RegExp(`\\b${id}\\b`), `skipped section must list thread ${id}: ${skipped}`);
      assert.ok(skipped.includes(reasonCode), `skipped section must include ${reasonCode}: ${skipped}`);
    }
  });

  it('summary in a reply-only run without fixes lists Fixed, Replied, and Skipped sections with reason codes', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock();
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [
            { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [
          thread({ threadId: '1', summary: 'Redesign the API' }),
          thread({ threadId: '2', lineNumber: 2, origin: 'pre-existing', kind: 'important' }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(provider.replyToThread.mock.callCount(), 1);
    assert.equal(result.resolvedCount, 0);
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);

    const summary = summaryBody(provider);
    // CR-002: reply-only runs push nothing, so they must not claim a new
    // code review round will be triggered automatically.
    assert.ok(!summary.includes('A new code review round will be triggered automatically'));
    const fixed = section(summary, /^Fixed\b/i);
    const replied = section(summary, /^Replied\b/i);
    const skipped = section(summary, /^Skipped\b/i);
    assert.ok(!/\b1\b/.test(fixed) && !/\b2\b/.test(fixed), 'no thread should be listed as fixed');
    assert.match(replied, /\b1\b/);
    assert.ok(replied.includes('design-level'), `replied section should include design-level: ${replied}`);
    assert.match(replied, /\b(open|unresolved)\b/i);
    assert.ok(!/\b2\b/.test(replied), `replied section must list only replied threads: ${replied}`);
    assert.match(skipped, /\b2\b/);
    assert.ok(skipped.includes('pre-existing'), `skipped section should include pre-existing: ${skipped}`);
  });

  it('AdoProvider reply-only run posts tagged thread replies and the outcome summary without resolving threads or pushing', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = new AdoProvider();
    const config = configFor(root, {
      provider: 'azuredevops',
      project: 'p',
      repositoryName: 'r',
      adoAccessToken: 'token',
    });
    await provider.initialize(config, logger);
    const posts: Array<{ path: string; body: any }> = [];
    const patch = mock.fn(async () => {
      throw new Error('reply-only run must not PATCH thread status');
    });
    (provider as any).ado.post = async (postPath: string, body: unknown) => {
      posts.push({ path: postPath, body });
      return { id: 1 };
    };
    (provider as any).ado.patch = patch;
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [
            { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    await runAutoFixFlow(
      config,
      {
        fileReviewThreads: [
          thread({ threadId: '1', summary: 'Redesign the API', botCommentId: 200 }),
          thread({ threadId: '2', lineNumber: 2, origin: 'pre-existing', kind: 'important' }),
        ],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    const replyPost = posts.find((entry) => /\/threads\/1\/comments\?api-version=7\.1$/.test(entry.path));
    assert.ok(replyPost, `expected a thread comment reply post; got ${posts.map((p) => p.path).join(', ')}`);
    assert.ok(replyPost.body.content.includes(AUTO_FIX_REPLY_ONLY_MARKER));
    assert.ok(replyPost.body.content.includes(draftedReply));
    assert.equal(replyPost.body.parentCommentId, 200);
    const summaryPost = posts.find((entry) => /\/pullRequests\/1\/threads\?api-version=7\.1$/.test(entry.path));
    assert.ok(summaryPost, 'expected a summary post on the PR');
    const summary = summaryPost.body.comments[0].content as string;
    assert.ok(summary.includes(AUTO_FIX_SUMMARY_MARKER));
    const fixed = section(summary, /^Fixed\b/i);
    assert.ok(!/\b1\b/.test(fixed) && !/\b2\b/.test(fixed), 'no thread should be listed as fixed');
    assert.ok(section(summary, /^Replied\b/i).includes('design-level'));
    assert.ok(section(summary, /^Skipped\b/i).includes('pre-existing'));
    assert.equal(patch.mock.callCount(), 0);
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);
  });

  it('posts a skipped-only summary when every thread is deterministically pre-filtered (CR-002)', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock();
    const engine = { run: mock.fn(async () => { throw new Error('engine must not run'); }) } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      {
        fileReviewThreads: [thread({ origin: 'pre-existing', kind: 'important' })],
        allThreads: { value: [] },
        pendingThreads: [],
      } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 0);
    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.deepEqual(result.outcomes, [{ threadId: '1', outcome: 'skipped', reasonCode: 'pre-existing' }]);
    const summary = summaryBody(provider);
    assert.ok(section(summary, /^Skipped\b/i).includes('pre-existing'));
    assert.ok(!summary.includes('A new code review round will be triggered automatically'));
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);
  });

  it('posts a skipped-only summary when the subagent skips every eligible thread (CR-002)', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock();
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [{ threadId: '1', outcome: 'skipped', reasonCode: 'unsafe-fix' }],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      { fileReviewThreads: [thread()], allThreads: { value: [] }, pendingThreads: [] } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(engine.run.mock.callCount(), 1);
    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.deepEqual(result.outcomes, [{ threadId: '1', outcome: 'skipped', reasonCode: 'unsafe-fix' }]);
    const summary = summaryBody(provider);
    assert.ok(section(summary, /^Skipped\b/i).includes('unsafe-fix'));
    assert.ok(!summary.includes('A new code review round will be triggered automatically'));
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);
  });

  it('downgrades a reply-only outcome to skipped when posting the reply throws in a reply-only run (CR-001)', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const provider = providerMock();
    provider.replyToThread = mock.fn(async () => {
      throw new Error('provider unavailable');
    });
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [],
          resolvedThreads: [],
          outcomes: [
            { threadId: '1', outcome: 'reply-only', reasonCode: 'design-level', replyBody: draftedReply },
          ],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      { fileReviewThreads: [thread()], allThreads: { value: [] }, pendingThreads: [] } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(provider.replyToThread.mock.callCount(), 1);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.deepEqual(result.outcomes, [{ threadId: '1', outcome: 'skipped', reasonCode: 'unsafe-fix' }]);
    const summary = summaryBody(provider);
    assert.ok(!section(summary, /^Replied\b/i).includes('`1`'), 'thrown reply must not appear under Replied');
    const skipped = section(summary, /^Skipped\b/i);
    assert.ok(skipped.includes('`1`') && skipped.includes('unsafe-fix'), `skipped section must list thread 1: ${skipped}`);
    assert.ok(!summary.includes('A new code review round will be triggered automatically'));
    assertNoGitMutation(root, remote, headBefore, remoteHeadBefore);
  });

  it('records no fixed outcome when the local commit fails (CR-003)', async () => {
    const { root, remote } = setup({ 'file.txt': 'line 1\nline 2\nline 3' });
    const hookPath = path.join(root, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n', { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(hookPath, 0o755);
    const provider = providerMock();
    const engine = {
      run: mock.fn(async () => ({
        fullText: jsonResponse({
          replacements: [{ startLine: 1, endLine: 1, replacementContent: 'line 1 fixed' }],
          resolvedThreads: [{ threadId: '1', explanation: 'Added the missing null guard.' }],
        }),
      })),
    } as any;
    const headBefore = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
    const remoteHeadBefore = execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim();

    const result = await runAutoFixFlow(
      configFor(root),
      { fileReviewThreads: [thread()], allThreads: { value: [] }, pendingThreads: [] } as any,
      provider,
      engine,
      logger,
      changedFiles(['file.txt']),
    );

    assert.equal(result.resolvedCount, 0);
    assert.ok(
      !result.outcomes.some((o) => o.outcome === 'fixed'),
      `commit failure must not record a fixed outcome: ${JSON.stringify(result.outcomes)}`,
    );
    assert.deepEqual(result.outcomes, [{ threadId: '1', outcome: 'skipped', reasonCode: 'unsafe-fix' }]);
    assert.equal(provider.postPrComment.mock.callCount(), 0);
    assert.equal(provider.replyToThread.mock.callCount(), 0);
    assert.equal(provider.resolvePullRequestReviewThreads.mock.callCount(), 0);
    assert.equal(execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim(), headBefore);
    assert.equal(execSync('git rev-parse HEAD', { cwd: remote, encoding: 'utf8' }).trim(), remoteHeadBefore);
  });
});
