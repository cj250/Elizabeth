async function readOllamaResponse(response, onDelta) {
  if (!response.body) throw new Error('Ollama returned an empty response stream');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const toolCalls = new Map();
  let content = '';
  let buffer = '';
  let nextCallIndex = 0;

  const consume = line => {
    if (!line.trim()) return;
    const data = JSON.parse(line);
    if (data.error) throw new Error(data.error);

    const message = data.message;
    if (!message) return;
    if (message.content) {
      content += message.content;
      onDelta(message.content);
    }

    for (const call of message.tool_calls || []) {
      const index = Number.isInteger(call.index) ? call.index : nextCallIndex++;
      const existing = toolCalls.get(index) || {
        id: call.id,
        type: call.type || 'function',
        function: { name: '', arguments: {} },
        argumentText: ''
      };
      const fn = call.function || {};
      if (fn.name) existing.function.name = fn.name;
      if (typeof fn.arguments === 'string') {
        existing.argumentText += fn.arguments;
      } else if (fn.arguments && typeof fn.arguments === 'object') {
        Object.assign(existing.function.arguments, fn.arguments);
      }
      toolCalls.set(index, existing);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) consume(line);
  }
  buffer += decoder.decode();
  if (buffer.trim()) consume(buffer);

  const calls = [...toolCalls.values()].map(call => {
    if (call.argumentText) call.function.arguments = JSON.parse(call.argumentText);
    delete call.argumentText;
    return call;
  });
  return {
    message: {
      role: 'assistant',
      content,
      ...(calls.length ? { tool_calls: calls } : {})
    }
  };
}

module.exports = { readOllamaResponse };
