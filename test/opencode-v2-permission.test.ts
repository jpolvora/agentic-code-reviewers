import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOpencodeV2PermissionReply,
  mapOpencodeV2Event,
} from '../src/engine/opencode-v2/event-stream.js';

describe('opencode-v2 permission requests', () => {
  it('maps a permission.asked event to an automatic reject reply', () => {
    const reply = buildOpencodeV2PermissionReply({
      type: 'permission.asked',
      data: {
        id: 'per_1',
        sessionID: 'ses_1',
        action: 'bash',
        resources: ['rm -rf /'],
      },
    });

    assert.deepEqual(reply, {
      sessionID: 'ses_1',
      requestID: 'per_1',
      decision: 'reject',
    });
  });

  it('returns undefined for unrelated or malformed events', () => {
    for (const event of [
      undefined,
      { type: 'session.status', data: { sessionID: 'ses_1' } },
      { type: 'permission.asked' },
      { type: 'permission.asked', data: { sessionID: 'ses_1' } },
      { type: 'permission.asked', data: { id: 'per_1' } },
    ]) {
      assert.equal(buildOpencodeV2PermissionReply(event), undefined, JSON.stringify(event));
    }
  });

  it('does not emit a log tag for permission.asked', () => {
    assert.equal(
      mapOpencodeV2Event({
        type: 'permission.asked',
        data: { id: 'per_1', sessionID: 'ses_1', action: 'bash' },
      }),
      undefined,
    );
  });
});
