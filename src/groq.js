/**
 * Lightweight Groq API client (OpenAI-compatible endpoint).
 * Uses Node 24 native fetch — zero external dependencies.
 */
let cachedModel = null;

async function pickAvailableGroqModel(apiKey) {
  if (cachedModel) return cachedModel;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    if (res.ok) {
      const data = await res.json();
      const ids = (data.data || [])
        .map((m) => m.id)
        .filter((id) => !/whisper|guard|orpheus|tts|playai|distil/i.test(id));
      const preferred =
        ids.find((id) => id === 'llama-3.1-8b-instant') ||
        ids.find((id) => id.includes('llama-3.1-8b')) ||
        ids.find((id) => id.includes('llama-3.3')) ||
        ids.find((id) => id.includes('llama')) ||
        ids.find((id) => id.includes('gpt-oss')) ||
        ids[0];
      if (preferred) {
        cachedModel = preferred;
        process.env.GROQ_MODEL = preferred;
        return preferred;
      }
    }
  } catch {}
  return 'llama-3.1-8b-instant';
}

async function callGroqInternal(payloadBody) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured.');
  }

  let model = cachedModel || process.env.GROQ_MODEL || 'llama-3.1-8b-instant';
  let res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({ ...payloadBody, model })
  });

  if (res.status === 404) {
    model = await pickAvailableGroqModel(apiKey);
    res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ ...payloadBody, model })
    });
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Groq returned empty content.');
  }
  return content.trim();
}

async function callGroqJson(systemPrompt, userPrompt) {
  const content = await callGroqInternal({
    temperature: 0.1,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  });
  return JSON.parse(content);
}

async function callGroqText(systemPrompt, userPrompt) {
  return callGroqInternal({
    temperature: 0.3,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  });
}

module.exports = { callGroqJson, callGroqText };

