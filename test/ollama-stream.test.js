const test = require('node:test');
const assert = require('node:assert/strict');
const { readOllamaResponse } = require('../lib/ollama-stream');

function responseFrom(events) {
  return new Response(events.map(event => JSON.stringify(event)).join('\n') + '\n');
}

test('forwards streamed answer chunks and returns the complete response', async () => {
  const deltas = [];
  const result = await readOllamaResponse(responseFrom([
    { message: { content: 'Hello' } },
    { message: { content: ' there.' }, done: true }
  ]), delta => deltas.push(delta));

  assert.deepEqual(deltas, ['Hello', ' there.']);
  assert.equal(result.message.content, 'Hello there.');
});

test('collects a streamed tool call and its arguments', async () => {
  const deltas = [];
  const result = await readOllamaResponse(responseFrom([
    { message: { content: '', tool_calls: [{ function: { name: 'get_weather', arguments: { location: 'Kampala' } } }] }, done: true }
  ]), delta => deltas.push(delta));

  assert.deepEqual(deltas, []);
  assert.equal(result.message.tool_calls[0].function.name, 'get_weather');
  assert.deepEqual(result.message.tool_calls[0].function.arguments, { location: 'Kampala' });
});
