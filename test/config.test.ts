import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUnexpandedPipelineMacro, loadConfig } from '../src/config.js';
import { getDiffBreakdown } from '../src/git/diff.js';
import {
  getCodeReviewPostingPlan,
  getNewReviewsFromPlan,
  parseCodeReviewResponse,
} from '../src/ado/post-comments.js';
import { splitReviewsForEscalation } from '../src/ado/round-state.js';
import { reviewDedupKey } from '../src/ado/utils.js';

/** Evita poluição quando os testes rodam dentro de GitHub Actions (ex.: GITHUB_REF em PR). */
const ISOLATED_CI_ENV: Record<string, undefined> = {
  GITHUB_ACTIONS: undefined,
  GITHUB_REPOSITORY: undefined,
  GITHUB_REF: undefined,
  GITHUB_TOKEN: undefined,
  GH_TOKEN: undefined,
  TF_BUILD: undefined,
  SYSTEM_COLLECTIONURI: undefined,
  SYSTEM_PULLREQUEST_PULLREQUESTID: undefined,
  SYSTEM_ACCESSTOKEN: undefined,
  AZURE_DEVOPS_EXT_PAT: undefined,
  AGENTIC_CODE_REVIEWERS_STACK: undefined,
  AGENTIC_CODE_REVIEWERS_SCORE_MIN: undefined,
  AGENTIC_CODE_REVIEWERS_MODEL: undefined,
  AGENTIC_CODE_REVIEWERS_VARIANT: undefined,
  AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: undefined,
};

function withEnv(env: Record<string, string | undefined>, action: () => void): void {
  const merged = { ...ISOLATED_CI_ENV, ...env };
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(merged)) {
    previous.set(key, process.env[key]);
    if (merged[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = merged[key];
    }
  }

  try {
    action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe('loadConfig', () => {
  it('falha em dry-run com contexto ADO sem token para não ignorar threads pendentes', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        SYSTEM_ACCESSTOKEN: undefined,
        AZURE_DEVOPS_EXT_PAT: undefined,
        GITHUB_ACTIONS: undefined,
        GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_REPOSITORY: undefined,
      },
      () => {
        assert.throws(
          () =>
            loadConfig([
              '--dry-run',
              '--source-branch',
              'refs/heads/feature',
              '--org',
              'org',
              '--project',
              'project',
              '--repo',
              'repo',
              '--pr-id',
              '123',
            ]),
          /Token ADO ausente/,
        );
      },
    );
  });

  it('usa default composer-2.5 quando CURSOR_REVIEWER_MODEL está vazio (pipeline ADO sem variável)', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MODEL: '',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.model, 'composer-2.5');
      },
    );
  });

  it('usa default composer-2.5 quando CURSOR_REVIEWER_MODEL é macro ADO não expandida', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MODEL: '$(CURSOR_REVIEWER_MODEL)',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.model, 'composer-2.5');
      },
    );
  });

  it('usa cursor-sdk como engine default', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: undefined,
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.engine, 'cursor-sdk');
      },
    );
  });

  it('aceita AGENTIC_CODE_REVIEWERS_ENGINE=opencode', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.engine, 'opencode');
        assert.equal(config.model, 'anthropic/claude-sonnet-4-6');
      },
    );
  });

  it('--engine tem precedência sobre AGENTIC_CODE_REVIEWERS_ENGINE', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'cursor-sdk',
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--engine',
          'opencode',
        ]);
        assert.equal(config.engine, 'opencode');
      },
    );
  });

  it('aceita alias --engine=cursor', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--engine=cursor',
        ]);
        assert.equal(config.engine, 'cursor-sdk');
      },
    );
  });

  it('aceita modelo provider/model com engine opencode', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
        AGENTIC_CODE_REVIEWERS_MODEL: 'openai/gpt-4.1',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.model, 'openai/gpt-4.1');
      },
    );
  });

  it('rejeita engine inválido', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'invalid-engine',
      },
      () => {
        assert.throws(
          () => loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']),
          /Engine inválido/,
        );
      },
    );
  });

  it('detecta macro ADO não expandida', () => {
    assert.equal(isUnexpandedPipelineMacro('$(CURSOR_REVIEWER_MODEL)'), true);
    assert.equal(isUnexpandedPipelineMacro('composer-2.5'), false);
    assert.equal(isUnexpandedPipelineMacro(''), false);
  });

  it('prioriza --pr-id sobre SYSTEM_PULLREQUEST_PULLREQUESTID', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        SYSTEM_PULLREQUEST_PULLREQUESTID: '999',
        SYSTEM_ACCESSTOKEN: 'pat_test',
        GITHUB_ACTIONS: undefined,
        GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_REPOSITORY: undefined,
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--org',
          'org',
          '--project',
          'project',
          '--repo',
          'repo',
          '--pr-id',
          '123',
        ]);
        assert.equal(config.pullRequestId, 123);
        assert.equal(config.pullRequestIdSource, '--pr-id');
      },
    );
  });

  it('usa SYSTEM_PULLREQUEST_PULLREQUESTID na pipeline', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        SYSTEM_PULLREQUEST_PULLREQUESTID: '456',
        GITHUB_ACTIONS: undefined,
        GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_REPOSITORY: undefined,
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.pullRequestId, 456);
        assert.equal(config.pullRequestIdSource, 'SYSTEM_PULLREQUEST_PULLREQUESTID');
      },
    );
  });

  it('prioriza --model sobre CURSOR_REVIEWER_MODEL', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MODEL: 'composer-2.5',
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--model',
          'gpt-5.4',
        ]);
        assert.equal(config.model, 'gpt-5.4');
      },
    );
  });

  it('usa maxRounds default 10 e respeita override por env', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: undefined,
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.maxRounds, 10);
      },
    );

    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: '7',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.maxRounds, 7);
      },
    );

    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: '0',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.maxRounds, 0);
      },
    );

    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: '$(CURSOR_REVIEWER_MAX_ROUNDS)',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.maxRounds, 10);
      },
    );
  });

  it('difere a validação do catálogo: modelo desconhecido passa no parse (rejeição é no runtime)', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_MODEL: 'gpt-5.4-medium',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.model, 'gpt-5.4-medium');
      },
    );
  });

  it('aceita GITHUB_TOKEN nativo como token GitHub (--gh)', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_GITHUB_TOKEN: undefined,
        GITHUB_TOKEN: 'ghp_native',
        GH_TOKEN: undefined,
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--gh',
          '--org',
          'owner',
          '--repo',
          'repo',
          '--pr-id',
          '42',
        ]);
        assert.equal(config.adoAccessToken, 'ghp_native');
      },
    );
  });

  it('detecta provider com flags --gh e --ado', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
      },
      () => {
        const configGh = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--gh']);
        assert.equal(configGh.provider, 'github');

        const configAdo = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--ado']);
        assert.equal(configAdo.provider, 'azuredevops');
      },
    );
  });

  it('auto-detecta provider github baseado em envs', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        GITHUB_ACTIONS: 'true',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.provider, 'github');
      },
    );
  });

  it('auto-detecta provider azuredevops baseado em envs', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        TF_BUILD: 'true',
        GITHUB_ACTIONS: undefined,
        GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_REPOSITORY: undefined,
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.provider, 'azuredevops');
      },
    );
  });

  it('sucedes para github com contexto incompleto e sem dry-run', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
      },
      () => {
        const config = loadConfig(['--source-branch', 'refs/heads/feature', '--gh']);
        assert.equal(config.provider, 'github');
      },
    );
  });

  describe('stack selection', () => {
    it('inicia com a stack padrão ABP/Angular se nenhuma for informada e o projeto for vazio/desconhecido', () => {
      const dir = 'test-temp-default-abp';
      mkdirSync(dir, { recursive: true });
      try {
        withEnv(
          {
            CURSOR_API_KEY: 'cursor_test',
          },
          () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'ABP/Angular');
            assert.ok(config.includePatterns.includes('**/*.cs'));
          },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('permite selecionar stack via variável de ambiente', () => {
      withEnv(
        {
          CURSOR_API_KEY: 'cursor_test',
          AGENTIC_CODE_REVIEWERS_STACK: 'PHP/Laravel',
        },
        () => {
          const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
          assert.equal(config.stack, 'PHP/Laravel');
          assert.ok(config.includePatterns.includes('**/*.php'));
        },
      );
    });

    it('permite selecionar stack via argumento CLI --stack <nome>', () => {
      withEnv(
        {
          CURSOR_API_KEY: 'cursor_test',
        },
        () => {
          const config = loadConfig([
            '--dry-run',
            '--source-branch',
            'refs/heads/feature',
            '--stack',
            'Next.js/React',
          ]);
          assert.equal(config.stack, 'Next.js/React');
          assert.ok(config.includePatterns.includes('**/*.tsx'));
        },
      );
    });

    it('permite selecionar stack via argumento CLI --stack=<nome>', () => {
      withEnv(
        {
          CURSOR_API_KEY: 'cursor_test',
        },
        () => {
          const config = loadConfig([
            '--dry-run',
            '--source-branch',
            'refs/heads/feature',
            '--stack=PHP/Laravel',
          ]);
          assert.equal(config.stack, 'PHP/Laravel');
          assert.ok(config.includePatterns.includes('**/*.php'));
        },
      );
    });

    it('cai para o fallback se uma stack inválida for passada', () => {
      withEnv(
        {
          CURSOR_API_KEY: 'cursor_test',
        },
        () => {
          const config = loadConfig([
            '--dry-run',
            '--source-branch',
            'refs/heads/feature',
            '--stack',
            'invalid-tech-stack',
          ]);
          assert.equal(config.stack, 'TypeScript');
        },
      );
    });

    it('usa default ABP/Angular quando CURSOR_REVIEWER_STACK é macro ADO não expandida e o projeto for vazio/desconhecido', () => {
      const dir = 'test-temp-macro-abp';
      mkdirSync(dir, { recursive: true });
      try {
        withEnv(
          {
            CURSOR_API_KEY: 'cursor_test',
            AGENTIC_CODE_REVIEWERS_STACK: '$(CURSOR_REVIEWER_STACK)',
          },
          () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'ABP/Angular');
            assert.ok(config.includePatterns.includes('**/*.cs'));
          },
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    describe('autodetect stack', () => {
      it('detecta PHP/Laravel se artisan ou composer.json estiver presente', () => {
        const dir = 'test-temp-autodetect-laravel';
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/artisan`, '');
        try {
          withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'PHP/Laravel');
            assert.equal(config.stackSource, 'detected');
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('detecta Next.js/React se next.config.js estiver presente', () => {
        const dir = 'test-temp-autodetect-next';
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/next.config.js`, '');
        try {
          withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'Next.js/React');
            assert.equal(config.stackSource, 'detected');
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('detecta TypeScript se tsconfig.json estiver presente', () => {
        const dir = 'test-temp-autodetect-ts';
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/tsconfig.json`, '{}');
        try {
          withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'TypeScript');
            assert.equal(config.stackSource, 'detected');
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('detecta ABP/Angular se arquivos .sln ou .csproj estiverem presentes', () => {
        const dir = 'test-temp-autodetect-abp';
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/Foo.sln`, '');
        try {
          withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'ABP/Angular');
            assert.equal(config.stackSource, 'detected');
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('cai no fallback padrão ABP/Angular se nada for detectado', () => {
        const dir = 'test-temp-autodetect-empty';
        mkdirSync(dir, { recursive: true });
        try {
          withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
            const config = loadConfig([
              '--dry-run',
              '--repo-root',
              dir,
              '--source-branch',
              'refs/heads/feature',
            ]);
            assert.equal(config.stack, 'ABP/Angular');
            assert.equal(config.stackSource, 'fallback');
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });

  it('usa SCORE_MIN=6 por padrão', () => {
    withEnv({ CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_SCORE_MIN: undefined }, () => {
      const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
      assert.equal(config.scoreMin, 6);
    });
  });

  it('aceita --score-min e SCORE_MIN', () => {
    withEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
      const fromCli = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--score-min', '4']);
      assert.equal(fromCli.scoreMin, 4);

      withEnv({ AGENTIC_CODE_REVIEWERS_SCORE_MIN: '5' }, () => {
        const fromEnv = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(fromEnv.scoreMin, 5);
      });
    });
  });

  it('CLI --score-min tem precedência sobre SCORE_MIN', () => {
    withEnv({ CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_SCORE_MIN: '8' }, () => {
      const config = loadConfig([
        '--dry-run',
        '--source-branch',
        'refs/heads/feature',
        '--score-min',
        '4',
      ]);
      assert.equal(config.scoreMin, 4);
    });
  });

  it('ignora AGENTIC_CODE_REVIEWERS_SCORE_MIN inválido e usa default 6', () => {
    withEnv({ CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_SCORE_MIN: 'invalid' }, () => {
      const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
      assert.equal(config.scoreMin, 6);
    });
  });

  it('mensagem de erro de API key cita nome canônico (cursor-sdk)', () => {
    withEnv(
      {
        CURSOR_API_KEY: undefined,
      },
      () => {
        assert.throws(
          () => loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'cursor-sdk']),
          /CURSOR_API_KEY é obrigatório/,
        );
      },
    );
  });

  it('opencode não exige CURSOR_API_KEY', () => {
    withEnv(
      {
        CURSOR_API_KEY: undefined,
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode']);
        assert.equal(config.engine, 'opencode');
        assert.equal(config.cursorApiKey, '');
      },
    );
  });

  it('REVIEW_SELF=true mescla yml/yaml/sh nos includePatterns da stack', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_REVIEW_SELF: 'true',
        AGENTIC_CODE_REVIEWERS_STACK: 'TypeScript',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.ok(config.includePatterns.includes('**/*.ts'));
        assert.ok(config.includePatterns.includes('**/*.yml'));
        assert.ok(config.includePatterns.includes('**/*.yaml'));
        assert.ok(config.includePatterns.includes('**/*.sh'));
      },
    );
  });

  it('REVIEW_SELF=true não altera INCLUDE_PATTERNS explícito', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_REVIEW_SELF: 'true',
        AGENTIC_CODE_REVIEWERS_INCLUDE_PATTERNS: '**/*.py',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.deepEqual(config.includePatterns, ['**/*.py']);
      },
    );
  });

  it('lê --variant via flag CLI', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--engine',
          'opencode',
          '--variant',
          'high',
        ]);
        assert.equal(config.variant, 'high');

        const configEq = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--engine',
          'opencode',
          '--variant=max',
        ]);
        assert.equal(configEq.variant, 'max');
      },
    );
  });

  it('lê variant via AGENTIC_CODE_REVIEWERS_VARIANT', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
        AGENTIC_CODE_REVIEWERS_VARIANT: 'medium',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature', '--engine', 'opencode']);
        assert.equal(config.variant, 'medium');
      },
    );
  });

  it('CLI --variant tem precedência sobre AGENTIC_CODE_REVIEWERS_VARIANT', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
        AGENTIC_CODE_REVIEWERS_VARIANT: 'medium',
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--engine',
          'opencode',
          '--variant',
          'low',
        ]);
        assert.equal(config.variant, 'low');
      },
    );
  });

  it('usa diffMaxBytes default 100000 quando não informado', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: undefined,
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.diffMaxBytes, 100_000);
      },
    );
  });

  it('aceita --diff-max-bytes e --diff-max-bytes=', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
      },
      () => {
        const configSpace = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--diff-max-bytes',
          '50000',
        ]);
        assert.equal(configSpace.diffMaxBytes, 50_000);

        const configEq = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--diff-max-bytes=250000',
        ]);
        assert.equal(configEq.diffMaxBytes, 250_000);
      },
    );
  });

  it('lê diffMaxBytes via AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '80000',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.diffMaxBytes, 80_000);
      },
    );
  });

  it('CLI --diff-max-bytes tem precedência sobre AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '80000',
      },
      () => {
        const config = loadConfig([
          '--dry-run',
          '--source-branch',
          'refs/heads/feature',
          '--diff-max-bytes',
          '120000',
        ]);
        assert.equal(config.diffMaxBytes, 120_000);
      },
    );
  });

  it('ignora macro ADO e valores inválidos em AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES e usa default', () => {
    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '$(AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES)',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.diffMaxBytes, 100_000);
      },
    );

    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '-50',
      },
      () => {
        const config = loadConfig(['--dry-run', '--source-branch', 'refs/heads/feature']);
        assert.equal(config.diffMaxBytes, 100_000);
      },
    );
  });
});

describe('review level presets', () => {
  const BASE_ARGS = ['--dry-run', '--source-branch', 'refs/heads/feature'];

  const PRESET_KNOBS = {
    quick: { scoreMin: 7, timeoutMs: 300_000, maxRounds: 5, diffMaxBytes: 50_000 },
    standard: { scoreMin: 6, timeoutMs: 600_000, maxRounds: 10, diffMaxBytes: 100_000 },
    deep: { scoreMin: 6, timeoutMs: 1_200_000, maxRounds: 10, diffMaxBytes: 200_000 },
  } as const;

  type ReviewLevel = keyof typeof PRESET_KNOBS;
  type ResolvedKnobs = {
    reviewLevel?: string;
    scoreMin: number;
    timeoutMs?: number;
    maxRounds: number;
    diffMaxBytes: number;
    maxTokensPerRun?: number;
  };

  const REVIEW_ENV_KEYS = [
    'AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL',
    'AGENTIC_CODE_REVIEWERS_TIMEOUT_MS',
    'AGENTIC_CODE_REVIEWERS_MAX_ROUNDS',
    'AGENTIC_CODE_REVIEWERS_MAX_TOKENS_PER_RUN',
    'AGENTIC_CODE_REVIEWERS_SCORE_MIN',
    'AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES',
  ] as const;

  function withReviewEnv(env: Record<string, string | undefined>, action: () => void): void {
    const isolated: Record<string, string | undefined> = { ...ISOLATED_CI_ENV };
    for (const key of REVIEW_ENV_KEYS) {
      isolated[key] = undefined;
    }
    withEnv({ ...isolated, ...env }, action);
  }

  function loadResolved(argv: string[] = BASE_ARGS): ResolvedKnobs {
    return loadConfig(argv) as unknown as ResolvedKnobs;
  }

  function assertKnobs(config: ResolvedKnobs, expected: (typeof PRESET_KNOBS)[ReviewLevel]): void {
    assert.equal(config.scoreMin, expected.scoreMin);
    assert.equal(config.timeoutMs, expected.timeoutMs);
    assert.equal(config.maxRounds, expected.maxRounds);
    assert.equal(config.diffMaxBytes, expected.diffMaxBytes);
  }

  it('accepts quick, standard and deep via --review-level', () => {
    for (const level of ['quick', 'standard', 'deep'] as const) {
      withReviewEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
        const config = loadResolved([...BASE_ARGS, '--review-level', level]);
        assert.equal(config.reviewLevel, level);
        assertKnobs(config, PRESET_KNOBS[level]);
      });
    }

    withReviewEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
      assert.equal(loadResolved([...BASE_ARGS, '--review-level=quick']).reviewLevel, 'quick');
    });
  });

  it('accepts quick, standard and deep via AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL', () => {
    for (const level of ['quick', 'standard', 'deep'] as const) {
      withReviewEnv(
        { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: level },
        () => {
          const config = loadResolved();
          assert.equal(config.reviewLevel, level);
          assertKnobs(config, PRESET_KNOBS[level]);
        },
      );
    }
  });

  it('rejects an unknown review level fail-fast naming quick, standard, deep', () => {
    const cases: Array<{ label: string; argv: string[]; env: Record<string, string> }> = [
      {
        label: 'CLI --review-level turbo',
        argv: ['--review-level', 'turbo', '--repo-root', 'test-temp-missing-review-level'],
        env: {},
      },
      {
        label: 'CLI --review-level=turbo',
        argv: [...BASE_ARGS, '--review-level=turbo'],
        env: {},
      },
      {
        label: 'AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL=turbo',
        argv: BASE_ARGS,
        env: { AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: 'turbo' },
      },
    ];

    for (const { label, argv, env } of cases) {
      withReviewEnv({ CURSOR_API_KEY: 'cursor_test', ...env }, () => {
        assert.throws(
          () => loadConfig(argv),
          (error: unknown) => {
            assert.ok(error instanceof Error, label);
            assert.match(error.message, /Invalid review level "turbo"/, label);
            for (const level of ['quick', 'standard', 'deep']) {
              assert.ok(error.message.includes(level), `${label}: missing valid level ${level}`);
            }
            return true;
          },
        );
      });
    }
  });

  it('prefers CLI --review-level over AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL', () => {
    withReviewEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: 'deep' },
      () => {
        const config = loadResolved([...BASE_ARGS, '--review-level', 'quick']);
        assert.equal(config.reviewLevel, 'quick');
        assertKnobs(config, PRESET_KNOBS.quick);
      },
    );
  });

  it('treats an empty --review-level= value as absent and falls through to the env preset', () => {
    withReviewEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: 'deep' },
      () => {
        const config = loadResolved([...BASE_ARGS, '--review-level=']);
        assert.equal(config.reviewLevel, 'deep');
        assertKnobs(config, PRESET_KNOBS.deep);
      },
    );

    // Whitespace-only and dangling forms are likewise absent, not a silent override.
    withReviewEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: 'quick' },
      () => {
        assert.equal(loadResolved([...BASE_ARGS, '--review-level=   ']).reviewLevel, 'quick');
        assert.equal(loadResolved([...BASE_ARGS, '--review-level']).reviewLevel, 'quick');
      },
    );

    // With no env level either, an empty CLI value leaves the level unset (standard defaults).
    withReviewEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
      const config = loadResolved([...BASE_ARGS, '--review-level=']);
      assert.equal(config.reviewLevel, undefined);
      assertKnobs(config, PRESET_KNOBS.standard);
    });

    // A non-empty invalid CLI value still fails fast instead of falling through to env.
    withReviewEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: 'deep' },
      () => {
        assert.throws(
          () => loadConfig([...BASE_ARGS, '--review-level=turbo']),
          /Invalid review level "turbo"/,
        );
      },
    );
  });

  it('prefers explicit env knobs over preset while keeping unrelated preset knobs', () => {
    const cases: Array<{
      label: string;
      level: ReviewLevel;
      env: Record<string, string>;
      overrides: Partial<(typeof PRESET_KNOBS)[ReviewLevel]>;
    }> = [
      {
        label: 'SCORE_MIN beats --review-level quick',
        level: 'quick',
        env: { AGENTIC_CODE_REVIEWERS_SCORE_MIN: '6' },
        overrides: { scoreMin: 6 },
      },
      {
        label: 'TIMEOUT_MS beats --review-level quick',
        level: 'quick',
        env: { AGENTIC_CODE_REVIEWERS_TIMEOUT_MS: '450000' },
        overrides: { timeoutMs: 450_000 },
      },
      {
        label: 'MAX_ROUNDS beats --review-level quick',
        level: 'quick',
        env: { AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: '12' },
        overrides: { maxRounds: 12 },
      },
      {
        label: 'DIFF_MAX_BYTES beats --review-level quick',
        level: 'quick',
        env: { AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '90000' },
        overrides: { diffMaxBytes: 90_000 },
      },
      {
        label: 'SCORE_MIN beats --review-level deep',
        level: 'deep',
        env: { AGENTIC_CODE_REVIEWERS_SCORE_MIN: '9' },
        overrides: { scoreMin: 9 },
      },
    ];

    for (const { label, level, env, overrides } of cases) {
      withReviewEnv(
        {
          CURSOR_API_KEY: 'cursor_test',
          AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: level,
          ...env,
        },
        () => {
          const config = loadResolved();
          assertKnobs(config, { ...PRESET_KNOBS[level], ...overrides });
        },
      );
    }
  });

  it('prefers explicit CLI knobs over env knobs and preset', () => {
    withReviewEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
      const config = loadResolved([...BASE_ARGS, '--review-level', 'quick', '--score-min', '8']);
      assertKnobs(config, { ...PRESET_KNOBS.quick, scoreMin: 8 });
    });

    withReviewEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_REVIEW_LEVEL: 'quick',
        AGENTIC_CODE_REVIEWERS_SCORE_MIN: '4',
        AGENTIC_CODE_REVIEWERS_TIMEOUT_MS: '450000',
        AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: '2',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '250000',
      },
      () => {
        const config = loadResolved([
          ...BASE_ARGS,
          '--review-level',
          'deep',
          '--score-min',
          '8',
          '--diff-max-bytes',
          '90000',
        ]);
        assert.equal(config.reviewLevel, 'deep');
        assertKnobs(config, {
          scoreMin: 8,
          timeoutMs: 450_000,
          maxRounds: 2,
          diffMaxBytes: 90_000,
        });
      },
    );
  });

  it('reproduces current defaults and config.timeoutMs when no review level is configured', () => {
    withReviewEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
      const config = loadResolved();
      assertKnobs(config, PRESET_KNOBS.standard);
      assert.equal(config.maxTokensPerRun, 0);
    });
  });

  it('preserves explicit legacy env knobs when no review level is configured', () => {
    withReviewEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_SCORE_MIN: '5',
        AGENTIC_CODE_REVIEWERS_TIMEOUT_MS: '450000',
        AGENTIC_CODE_REVIEWERS_MAX_ROUNDS: '7',
        AGENTIC_CODE_REVIEWERS_DIFF_MAX_BYTES: '80000',
      },
      () => {
        const config = loadResolved();
        assert.equal(config.scoreMin, 5);
        assert.equal(config.timeoutMs, 450_000);
        assert.equal(config.maxRounds, 7);
        assert.equal(config.diffMaxBytes, 80_000);
      },
    );
  });

  it('propagates the resolved preset scoreMin to the agent prompt', async () => {
    const { buildAgentPrompt } = await import('../src/agent/prompt.js');

    const promptContext = {
      workItemContext: '',
      prDescriptionContext: '',
      existingReviewContext: '',
      rulesContext: '',
      diffSection: { mode: 'empty' as const, content: '', totalBytes: 0, includedFiles: 0, omittedFiles: 0 },
      diffStats: { fileCount: 1, files: ['src/Foo.cs'] },
      gitContext: {
        sourceBranch: 'refs/heads/feature',
        targetBranch: 'refs/heads/master',
        diffRange: 'origin/master...origin/feature',
        includeUncommitted: false,
      },
    };

    withReviewEnv({ CURSOR_API_KEY: 'cursor_test' }, () => {
      const config = loadConfig([...BASE_ARGS, '--review-level', 'quick']);
      const prompt = buildAgentPrompt(config, promptContext);
      const scoreLine = prompt.split('\n').find((line) => line.includes('Minimum score for threads'));
      assert.equal(scoreLine?.includes('**7**'), true, 'quick preset scoreMin must reach the prompt');
      assert.equal(
        scoreLine?.includes('**6**'),
        false,
        'default scoreMin must not leak into a quick preset prompt',
      );
    });
  });
});

describe('base-ref review policy (AC1, AC2, AC3, INV1, INV2)', () => {
  const RUNNER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const BASE_REVIEW_SENTINEL = 'BASE_REVIEW_POLICY_TRUSTED';
  const HEAD_REVIEW_SENTINEL = 'PR_HEAD_UNTRUSTED_REVIEW_POLICY';
  const BASE_CUSTOM_SENTINEL = 'BASE_CUSTOM_PROMPT_TRUSTED';
  const HEAD_CUSTOM_SENTINEL = 'PR_HEAD_UNTRUSTED_CUSTOM_PROMPT';
  const POLICY_FILES: Record<string, string> = {
    'REVIEW.md': BASE_REVIEW_SENTINEL,
    'AGENTS.md': 'BASE_AGENTS_POLICY_TRUSTED',
    '.github/agentic-code-reviewers-prompt.md': BASE_CUSTOM_SENTINEL,
    '.cursor/rules/custom.mdc': 'BASE_CURSOR_RULE_TRUSTED',
  };

  function gitIn(cwd: string, args: string[]): void {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? ''}`);
    }
  }

  function createPolicyRepo(editedPath: string): {
    repoRoot: string;
    cleanup: () => void;
    git: (args: string[]) => void;
  } {
    const repoRoot = mkdtempSync(join(tmpdir(), 'acr-base-policy-'));
    const git = (args: string[]) => gitIn(repoRoot, args);
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    for (const [relativePath, content] of Object.entries(POLICY_FILES)) {
      const full = join(repoRoot, relativePath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `${content}\n`, 'utf8');
    }
    git(['add', '.']);
    git(['commit', '-m', 'base policy']);

    git(['checkout', '-b', 'feature']);
    const headSentinel =
      editedPath === 'REVIEW.md'
        ? HEAD_REVIEW_SENTINEL
        : editedPath === '.github/agentic-code-reviewers-prompt.md'
          ? HEAD_CUSTOM_SENTINEL
          : `PR_HEAD_UNTRUSTED_${editedPath.replace(/[^A-Za-z0-9]/g, '_')}`;
    const headFull = join(repoRoot, editedPath);
    mkdirSync(dirname(headFull), { recursive: true });
    writeFileSync(headFull, `${headSentinel}\n`, 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'pr edits policy']);

    return { repoRoot, cleanup: () => rmSync(repoRoot, { recursive: true, force: true }), git };
  }

  function runReviewerCli(repoRoot: string, extraArgs: string[] = []): string {
    const isolated: Record<string, string | undefined> = {
      ...process.env,
      ...ISOLATED_CI_ENV,
      NODE_TEST_CONTEXT: undefined,
      CURSOR_API_KEY: undefined,
      AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF: 'base',
      AGENTIC_CODE_REVIEWERS_CUSTOM_PROMPT: undefined,
      SYSTEM_PULLREQUEST_SOURCEBRANCH: undefined,
      SYSTEM_PULLREQUEST_TARGETBRANCH: undefined,
    };
    const env = Object.fromEntries(
      Object.entries(isolated).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        join(RUNNER_ROOT, 'src/index.ts'),
        '--dry-run',
        '--repo-root',
        repoRoot,
        '--source-branch',
        'refs/heads/feature',
        '--target-branch',
        'refs/heads/main',
        ...extraArgs,
      ],
      { cwd: RUNNER_ROOT, env, encoding: 'utf8', timeout: 60_000 },
    );
    return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  }

  it('AC1: --review-policy-ref defaults to base, CLI wins over env, and invalid modes fail fast', () => {
    const BASE_ARGS = ['--dry-run', '--source-branch', 'refs/heads/feature'];
    withEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF: undefined },
      () => {
        assert.equal((loadConfig(BASE_ARGS) as any).reviewPolicyRef, 'base');
      },
    );
    withEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF: 'head' },
      () => {
        assert.equal((loadConfig(BASE_ARGS) as any).reviewPolicyRef, 'head');
        assert.equal(
          (loadConfig([...BASE_ARGS, '--review-policy-ref', 'none']) as any).reviewPolicyRef,
          'none',
        );
        assert.equal(
          (loadConfig([...BASE_ARGS, '--review-policy-ref=base']) as any).reviewPolicyRef,
          'base',
        );
        assert.throws(
          () => loadConfig([...BASE_ARGS, '--review-policy-ref=turbo']),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            for (const mode of ['base', 'head', 'none']) {
              assert.ok(error.message.includes(mode), `missing valid mode ${mode}`);
            }
            return true;
          },
        );
      },
    );
  });

  it('AC1 + INV2: base mode loads REVIEW.md and repo-local --custom-prompt from targetRef with repo-root containment', async () => {
    const { repoRoot, cleanup } = createPolicyRepo('REVIEW.md');
    const outsidePath = join(tmpdir(), `acr-outside-policy-${Date.now()}.md`);
    writeFileSync(outsidePath, 'OUTSIDE_SECRET_MUST_NOT_BE_READ', 'utf8');
    try {
      const { loadReviewPolicy, loadBaseRefFile } = (await import(
        '../src/project/review-policy.js'
      )) as any;

      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/main', 'base');
      assert.equal(policy.present, true);
      assert.ok(policy.content.includes(BASE_REVIEW_SENTINEL));
      assert.ok(!policy.content.includes(HEAD_REVIEW_SENTINEL), 'PR-head REVIEW.md must not be read');
      assert.ok(String(policy.sourceRef).includes('main'));
      assert.equal(policy.truncated, false);
      assert.match(policy.sha256, /^[a-f0-9]{8,64}$/);

      // External consumer path: jpolvora/spec-driven-workflow .github/agentic-code-reviewers-prompt.md
      const custom = await loadBaseRefFile(
        repoRoot,
        'refs/heads/main',
        '.github/agentic-code-reviewers-prompt.md',
        'base',
        20_000,
      );
      assert.equal(custom.present, true);
      assert.ok(custom.content.includes(BASE_CUSTOM_SENTINEL));
      assert.ok(!custom.content.includes(HEAD_CUSTOM_SENTINEL));

      await assert.rejects(
        () => loadBaseRefFile(repoRoot, 'refs/heads/main', '../outside-policy.md', 'base', 20_000),
        'path traversal must be blocked before git show',
      );
    } finally {
      rmSync(outsidePath, { force: true });
      cleanup();
    }
  });

  it('AC1: oversized base REVIEW.md is capped at 20000 characters with a visible truncation note', async () => {
    const { repoRoot, cleanup, git } = createPolicyRepo('REVIEW.md');
    try {
      git(['checkout', 'main']);
      writeFileSync(
        join(repoRoot, 'REVIEW.md'),
        `${BASE_REVIEW_SENTINEL}\n${'x'.repeat(25_000)}\nOVERFLOW_SENTINEL_TRUNCATED`,
        'utf8',
      );
      git(['add', 'REVIEW.md']);
      git(['commit', '-m', 'oversized base policy']);
      git(['checkout', 'feature']);

      const { loadReviewPolicy } = (await import('../src/project/review-policy.js')) as any;
      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/main', 'base');
      assert.equal(policy.present, true);
      assert.equal(policy.truncated, true);
      assert.ok(policy.content.includes(BASE_REVIEW_SENTINEL));
      assert.match(policy.content, /truncat/i);
      assert.ok(policy.content.length <= 20_200, `policy content not capped: ${policy.content.length}`);
      assert.ok(!policy.content.includes('OVERFLOW_SENTINEL_TRUNCATED'));
    } finally {
      cleanup();
    }
  });

  it('AC3: unresolvable base ref in base mode yields exact empty fallback, warns, and never reads PR-head copy', async () => {
    const { repoRoot, cleanup } = createPolicyRepo('REVIEW.md');
    const warnings: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    console.error = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      const { loadReviewPolicy } = (await import('../src/project/review-policy.js')) as any;
      const policy = await loadReviewPolicy(repoRoot, 'refs/heads/nonexistent-base-ref', 'base');
      assert.equal(policy.present, false);
      assert.equal(policy.content, '');
      assert.ok(!JSON.stringify(policy).includes(HEAD_REVIEW_SENTINEL));
      const warningText = `${warnings.join('\n')}\n${String(policy.warning ?? '')}`;
      assert.match(warningText, /warn|⚠|cannot|could not|failed|unresolvable/i);
      assert.ok(warningText.includes('nonexistent-base-ref'));
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
      cleanup();
    }
  });

  it('AC2 + INV1: pre-filter diffStats.allChangedFiles detects policy/harness edits hidden by BASE_EXCLUDE and warns', () => {
    const cases = [
      { path: 'REVIEW.md', cliArgs: [] as string[] },
      {
        path: '.github/agentic-code-reviewers-prompt.md',
        cliArgs: ['--stack', 'custom', '--custom-prompt', '.github/agentic-code-reviewers-prompt.md'],
      },
      { path: 'AGENTS.md', cliArgs: [] as string[] },
      { path: '.cursor/rules/custom.mdc', cliArgs: [] as string[] },
    ];

    for (const { path, cliArgs } of cases) {
      const { repoRoot, cleanup } = createPolicyRepo(path);
      try {
        const breakdown = getDiffBreakdown(
          repoRoot,
          'refs/heads/main...refs/heads/feature',
          ['**/*.cs', '**/*.ts'],
          ['*.md'],
        );
        assert.ok(breakdown.allChangedFiles.includes(path), `${path} missing from allChangedFiles`);
        assert.ok(!breakdown.filteredFiles.includes(path), `${path} must be excluded from filteredFiles`);

        const output = runReviewerCli(repoRoot, cliArgs);
        const warnLines = output
          .split('\n')
          .filter((line) => /\[WARN\]|⚠|WARNING/i.test(line));
        assert.ok(warnLines.length > 0, `expected a prominent warning for ${path}`);
        assert.ok(
          warnLines.some(
            (line) =>
              /policy|review|agents|rules|prompt|harness/i.test(line) &&
              (line.includes(path) || (path === '.cursor/rules/custom.mdc' && line.includes('.cursor/rules/'))),
          ),
          `policy-change warning must identify ${path}: ${warnLines.join(' | ')}`,
        );
        assert.ok(!output.includes(HEAD_REVIEW_SENTINEL), 'PR-head policy must never enter the run');
      } finally {
        cleanup();
      }
    }
  });
});

describe('base-ref review policy workflows (AC4, AC5)', () => {
  const RUNNER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const BASE_REVIEW = 'BASE_REVIEW_POLICY_TRUSTED\n';
  const HEAD_REVIEW = 'PR_HEAD_UNTRUSTED_REVIEW_POLICY\n';
  const CUSTOM_PROMPT_PATH = '.github/agentic-code-reviewers-prompt.md';
  const BASE_CUSTOM = 'BASE_CUSTOM_PROMPT_TRUSTED\n';

  function createPolicyRepo(withRootReview: boolean, withCustomPrompt: boolean): {
    repoRoot: string;
    cleanup: () => void;
  } {
    const repoRoot = mkdtempSync(join(tmpdir(), 'acr-policy-workflow-'));
    const git = (args: string[]) => {
      const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
      if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? ''}`);
      }
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    if (withRootReview) writeFileSync(join(repoRoot, 'REVIEW.md'), BASE_REVIEW, 'utf8');
    if (withCustomPrompt) {
      const full = join(repoRoot, CUSTOM_PROMPT_PATH);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, BASE_CUSTOM, 'utf8');
    }
    git(['add', '.']);
    git(['commit', '-m', 'base policy']);
    git(['checkout', '-b', 'feature']);
    if (withRootReview) writeFileSync(join(repoRoot, 'REVIEW.md'), HEAD_REVIEW, 'utf8');
    if (withCustomPrompt) writeFileSync(join(repoRoot, CUSTOM_PROMPT_PATH), 'PR_HEAD_UNTRUSTED_CUSTOM\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'pr edits policy']);
    return { repoRoot, cleanup: () => rmSync(repoRoot, { recursive: true, force: true }) };
  }

  function runReviewerCli(repoRoot: string, extraArgs: string[] = []): string {
    const isolated: Record<string, string | undefined> = {
      ...process.env,
      ...ISOLATED_CI_ENV,
      NODE_TEST_CONTEXT: undefined,
      CURSOR_API_KEY: undefined,
      AGENTIC_CODE_REVIEWERS_ENGINE: 'opencode',
      AGENTIC_CODE_REVIEWERS_STACK: undefined,
      AGENTIC_CODE_REVIEWERS_CUSTOM_PROMPT: undefined,
      AGENTIC_CODE_REVIEWERS_REVIEW_POLICY_REF: undefined,
      SYSTEM_PULLREQUEST_SOURCEBRANCH: undefined,
      SYSTEM_PULLREQUEST_TARGETBRANCH: undefined,
    };
    const env = Object.fromEntries(
      Object.entries(isolated).filter(([, value]) => value !== undefined),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        join(RUNNER_ROOT, 'src/index.ts'),
        '--dry-run',
        '--repo-root',
        repoRoot,
        '--source-branch',
        'refs/heads/feature',
        '--target-branch',
        'refs/heads/main',
        ...extraArgs,
      ],
      { cwd: RUNNER_ROOT, env, encoding: 'utf8', timeout: 60_000 },
    );
    return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  }

  function assertPolicyLogLine(output: string, expectedContent: string, label: string): void {
    const expectedHashes = [expectedContent, expectedContent.trimEnd()].map((content) =>
      createHash('sha256').update(content, 'utf8').digest('hex'),
    );
    const line = output
      .split('\n')
      .find((l) => /sha256:[a-f0-9]{8,12}\b/i.test(l) && new RegExp(label, 'i').test(l));
    assert.ok(line, `expected source ref and short SHA-256 log for ${label}:\n${output}`);
    assert.match(line, /main/, `policy log must report the source ref: ${line}`);
    const hash = line.match(/sha256:([a-f0-9]{8,12})\b/i)![1];
    assert.ok(
      expectedHashes.some((expected) => expected.startsWith(hash)),
      `policy log hash mismatch: ${hash} vs ${expectedHashes.join(', ')}`,
    );
  }

  it('AC4: run log reports policy source ref and short SHA-256 hash consistently across repeated runs', () => {
    const { repoRoot, cleanup } = createPolicyRepo(true, false);
    try {
      const first = runReviewerCli(repoRoot);
      assertPolicyLogLine(first, BASE_REVIEW, 'REVIEW\\.md');
      const second = runReviewerCli(repoRoot);
      assertPolicyLogLine(second, BASE_REVIEW, 'REVIEW\\.md');
      assert.equal(
        first.match(/sha256:([a-f0-9]{8,12})\b/i)![1],
        second.match(/sha256:([a-f0-9]{8,12})\b/i)![1],
      );
    } finally {
      cleanup();
    }
  });

  it('AC4: run log reports source ref and short SHA-256 hash for a loaded repo-local --custom-prompt policy', () => {
    const { repoRoot, cleanup } = createPolicyRepo(false, true);
    try {
      const output = runReviewerCli(repoRoot, [
        '--stack',
        'custom',
        '--custom-prompt',
        CUSTOM_PROMPT_PATH,
      ]);
      assertPolicyLogLine(output, BASE_CUSTOM, 'agentic-code-reviewers-prompt\\.md|custom');
    } finally {
      cleanup();
    }
  });

  it('AC5: --stack none selects a generic stack with **/* include and no built-in stack prompt', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'acr-stack-none-'));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      withEnv(
        { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_STACK: undefined },
        () => {
          const config = loadConfig([
            '--dry-run',
            '--repo-root',
            repoRoot,
            '--source-branch',
            'refs/heads/feature',
            '--stack',
            'none',
          ]);
          assert.equal(config.stackSource, 'cli');
          assert.ok(!/ABP\/Angular/i.test(config.stack), `unexpected stack fallback: ${config.stack}`);
          assert.equal(config.stackPromptPath, null);
          assert.ok(config.includePatterns.includes('**/*'), `expected generic include, got ${config.includePatterns}`);
          assert.ok(!warnings.join('\n').includes('Fallback ativado'), 'none stack must not trigger fallback');
        },
      );
    } finally {
      console.warn = originalWarn;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('AC5: --stack none and Custom with base REVIEW.md avoid ABP/Angular fallback without --custom-prompt', () => {
    const { repoRoot, cleanup } = createPolicyRepo(true, false);
    try {
      for (const stack of ['none', 'custom']) {
        const output = runReviewerCli(repoRoot, ['--stack', stack]);
        assert.ok(
          !/Fallback ativado|AVISO DE CONFIGURAÇÃO DE STACK/i.test(output),
          `--stack ${stack} triggered stack fallback:\n${output}`,
        );
        assert.ok(
          !/requer a definição do parâmetro --custom-prompt|requer prompt customizado/i.test(output),
          `--stack ${stack} must not require --custom-prompt when base REVIEW.md exists:\n${output}`,
        );
        assertPolicyLogLine(output, BASE_REVIEW, 'REVIEW\\.md');
      }
    } finally {
      cleanup();
    }
  });
});

describe('verify-findings configuration (AC1, AC2, INV2)', () => {
  const BASE_ARGS = ['--dry-run', '--source-branch', 'refs/heads/feature'];

  function verifyEnabled(config: unknown): boolean | undefined {
    const c = config as Record<string, unknown>;
    return (c.verifyFindings ?? c.verify) as boolean | undefined;
  }

  it('AC2 + INV2: verification is opt-in with default false and AGENTIC_CODE_REVIEWERS_VERIFY=true enables it', async () => {
    const { ENV, readEnv } = await import('../src/env.js');
    assert.equal((ENV as Record<string, unknown>).VERIFY, 'AGENTIC_CODE_REVIEWERS_VERIFY');

    withEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_VERIFY: undefined },
      () => {
        assert.equal(verifyEnabled(loadConfig(BASE_ARGS)), false);
      },
    );

    withEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_VERIFY: 'true' },
      () => {
        assert.equal(readEnv('VERIFY'), 'true');
        assert.equal(verifyEnabled(loadConfig(BASE_ARGS)), true);
      },
    );
  });

  it('AC1 + INV2: --verify-findings CLI flag overrides AGENTIC_CODE_REVIEWERS_VERIFY=false', () => {
    withEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_VERIFY: 'false' },
      () => {
        assert.equal(verifyEnabled(loadConfig(BASE_ARGS)), false);
        assert.equal(verifyEnabled(loadConfig([...BASE_ARGS, '--verify-findings'])), true);
      },
    );
  });

  it('INV2: retired meta-reviewer config and env are removed', async () => {
    const { ENV } = await import('../src/env.js');
    assert.equal('META_REVIEWER' in ENV, false);
    assert.equal((ENV as Record<string, unknown>).META_REVIEWER, undefined);

    withEnv(
      {
        CURSOR_API_KEY: 'cursor_test',
        AGENTIC_CODE_REVIEWERS_VERIFY: undefined,
      },
      () => {
        assert.equal('metaReviewer' in loadConfig(BASE_ARGS), false);
      },
    );
  });

  it('AC6 + INV2: verification disabled by default publishes the exact deterministic gate findings with zero verifier calls', () => {
    withEnv(
      { CURSOR_API_KEY: 'cursor_test', AGENTIC_CODE_REVIEWERS_VERIFY: undefined },
      () => {
        const config = loadConfig(BASE_ARGS);
        assert.equal(verifyEnabled(config), false, 'verification stays opt-in by default');

        const item = (fileName: string, lineNumber: number, severity: 'critical' | 'warning', score: number) => ({
          fileName,
          lineNumber,
          severity,
          score,
          comment: `${fileName}:${lineNumber} ${severity}`,
          developerAction: 'fix-code' as const,
          analysis: '1. Evidence: read. 2. Scenario: fails. 3. Protection: none. 4. Discards: none.',
          impactPaths: [fileName],
        });
        const parsed = parseCodeReviewResponse(
          {
            reviews: [
              item('src/a.ts', 1, 'warning', 5), // below scoreMin
              item('src/b.ts', 2, 'warning', 7), // duplicate of an already posted thread
              item('src/c.ts', 3, 'critical', 9),
              item('src/d.ts', 4, 'warning', 7),
            ],
            resolvedThreads: [],
            reviewSummary: '',
          },
          6,
        );
        assert.deepEqual(
          parsed.reviews.map((r) => r.comment),
          ['src/b.ts:2 warning', 'src/c.ts:3 critical', 'src/d.ts:4 warning'],
        );

        const existingKeys = new Map<string, boolean>([[reviewDedupKey('src/b.ts', 2), true]]);
        const deterministic = getNewReviewsFromPlan(
          getCodeReviewPostingPlan(parsed).reviewsJson,
          existingKeys,
          config.scoreMin,
        );
        assert.deepEqual(deterministic.map((r) => r.comment), ['src/c.ts:3 critical', 'src/d.ts:4 warning']);
        const escalated = splitReviewsForEscalation(parsed.reviews);
        const escalatedNew = getNewReviewsFromPlan(
          JSON.stringify({ reviews: escalated.kept }),
          existingKeys,
          config.scoreMin,
        );
        assert.deepEqual(escalatedNew.map((r) => r.comment), ['src/c.ts:3 critical']);

        const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
        const indexSource = readFileSync(join(repoRoot, 'src/index.ts'), 'utf8');
        assert.equal(indexSource.match(/verifyReviews\s*\(/g)?.length, 1, 'single verification call site');
        assert.match(
          indexSource,
          /if\s*\(\s*config\.verifyFindings\s*&&\s*wouldPostReviews\.length\s*>\s*0\s*\)/,
          'disabled verification must not invoke an engine session',
        );
      },
    );
  });
});
