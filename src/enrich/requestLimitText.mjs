// What Pictaria says about a run that may send several AI requests at once.
// Names are the card titles in Settings → AI Providers, so people find the card.
const CARDS = {
  local_lmstudio: 'LM Studio', openai_compatible: 'OpenAI-compatible', local_ollama: 'Ollama', cloud_ollama: 'Ollama Cloud',
  cloud_openai: 'OpenAI', openrouter: 'OpenRouter', venice: 'Venice', cloud_anthropic: 'Claude (Anthropic)',
};
const card = provider => CARDS[provider] ?? provider;

// While the run waits after a rate limit.
export const waitingHint = provider => `If this keeps happening, lower “AI requests at once” for ${card(provider)}.`;

// After the run stepped down to one at a time.
export const steppedDownNotice = (provider, limit) => `${card(provider)} kept refusing requests with ${limit} at once, `
  + `so the rest of this run went one at a time. Lower “AI requests at once” for ${card(provider)} in Settings → AI Providers.`;

// Why the run stopped. `error` is the answer that stopped it.
export const stoppedMessage = (provider, limit, error) => {
  const what = error?.timeout ? 'A request timed out' : error?.status === 429 ? 'Rate limit reached' : 'The AI connection failed';
  return `${what} with ${limit} AI requests at once. If this repeats, lower that number for ${card(provider)} in Settings → AI Providers.`;
};
