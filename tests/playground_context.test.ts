import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseContextRequest, planPlaygroundContext } from '../core/src/playground-context.js';

const messages = [
  { role: 'system', content: 'Keep this instruction.' },
  { role: 'user', content: 'a'.repeat(240) },
  { role: 'assistant', content: 'b'.repeat(240) },
  { role: 'user', content: 'Keep the newest turn.' },
];

it('omits whole oldest turns only when the estimated token threshold is exceeded', () => {
  const config = parseContextRequest({ action: 'trim' });
  assert.ok(config);
  const plan = planPlaygroundContext(messages, 128, 16, config);
  assert.deepEqual(plan.messages, [messages[0], messages[3]]);
  assert.equal(plan.details.omittedTurns, 1);
  assert.equal(plan.details.omittedMessages, 2);
  assert.equal(plan.details.fits, true);
  assert.equal(messages.length, 4);
  assert.equal(planPlaygroundContext(messages, 1024, 16, config).details.omittedMessages, 0);
});

it('preserves the newest turn and permits explicit trimming without a known context window', () => {
  const config = parseContextRequest({ action: 'preview', omitTurns: 1 });
  assert.ok(config);
  const preview = planPlaygroundContext(messages, null, undefined, config);
  assert.equal(preview.details.estimatedPct, null);
  assert.equal(preview.details.fits, null);
  assert.deepEqual(preview.messages, [messages[0], messages[3]]);
  assert.equal(planPlaygroundContext(messages, 8, 8, config).details.fits, false);
  assert.equal(parseContextRequest({ action: 'trim', triggerPct: 65, targetPct: 85 }), null);
});
