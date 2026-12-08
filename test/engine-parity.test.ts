import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createEngine,
  getEngine,
  listSupportedEngineInputs,
  listSupportedEngines,
  parseEngineName,
} from '../src/engine/index.js';
import { UnsupportedModelError } from '../src/engine/types.js';

describe('engine registry (capability-based)', () => {
  it('registers cursor-sdk, opencode and opencode-v2; aliases resolve consistently', () => {
    assert.deepEqual(listSupportedEngines(), ['cursor-sdk', 'opencode', 'opencode-v2']);
    assert.equal(parseEngineName(undefined), 'cursor-sdk');
    assert.equal(parseEngineName('cursor'), 'cursor-sdk');
    assert.equal(parseEngineName('cursor-sdk'), 'cursor-sdk');
    assert.equal(parseEngineName('opencode'), 'opencode');
    assert.equal(parseEngineName('opencode2'), 'opencode-v2');
    assert.equal(parseEngineName('opencode-2'), 'opencode-v2');
    assert.equal(parseEngineName('OPENCODE-V2'), 'opencode-v2');
    for (const input of ['cursor', 'opencode', 'opencode2', 'opencode-2']) {
      assert.ok(listSupportedEngineInputs().includes(input), input);
    }
  });

  it('rejects an unknown engine and lists the three valid engines', () => {
    assert.throws(() => parseEngineName('invalid-engine'), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Engine inválido/);
      assert.match(error.message, /cursor-sdk/);
      assert.match(error.message, /opencode-v2/);
      return true;
    });
  });

  it('getEngine delegates to the registry', () => {
    assert.equal(getEngine({ engine: 'cursor-sdk' } as never).engineName, 'cursor-sdk');
    assert.equal(getEngine({ engine: 'opencode' } as never).engineName, 'opencode');
    assert.equal(getEngine({ engine: 'opencode-v2' } as never).engineName, 'opencode-v2');
  });

  it('selects the v2 adapter for opencode-v2 without changing the v1 adapter', async () => {
    const v2 = getEngine({ engine: 'opencode-v2' } as never);
    assert.equal(v2.engineName, 'opencode-v2');
    assert.equal(typeof v2.run, 'function');

    const v1 = getEngine({ engine: 'opencode' } as never);
    assert.equal(v1.engineName, 'opencode');
    assert.equal(await v1.validateModel('openai/gpt-4.1'), 'openai/gpt-4.1');
    await assert.rejects(v1.validateModel('composer-2.5'), /opencode inválido/);
  });
});

describe('engine model capability parity', () => {
  it('ambos os engines expõem validateModel atrás do contrato comum', () => {
    for (const name of listSupportedEngines()) {
      const engine = createEngine(name);
      assert.equal(typeof engine.validateModel, 'function');
      assert.equal(typeof engine.run, 'function');
    }
  });

  it('opencode valida provider/model sem catálogo Cursor', async () => {
    const engine = createEngine('opencode');
    assert.equal(await engine.validateModel('openai/gpt-4.1'), 'openai/gpt-4.1');
    await assert.rejects(engine.validateModel('composer-2.5'), /opencode inválido/);
  });

  it('cursor-sdk valida contra o catálogo injetado (sem rede)', async () => {
    const { CursorSdkEngine } = await import('../src/engine/cursor-sdk/engine.js');
    const { ModelCatalogError } = await import('../src/engine/types.js');
    const engine = new CursorSdkEngine(async () => [{ id: 'composer-2.5' }, { id: 'gpt-5.6-luna-high' }]);
    assert.equal(await engine.validateModel('gpt-5.6-luna-high'), 'gpt-5.6-luna-high');
    await assert.rejects(engine.validateModel('nope-1'), UnsupportedModelError);
    const failing = new CursorSdkEngine(async () => {
      throw new Error('auth 401');
    });
    await assert.rejects(failing.validateModel('composer-2.5'), ModelCatalogError);
  });

  it('shapes de erro distinguem modelo inválido de falha de catálogo', () => {
    const err = new UnsupportedModelError('cursor-sdk', 'x', ['a']);
    assert.match(err.message, /Modelo inválido/);
    assert.match(err.message, /Modelos disponíveis/);
  });
});
