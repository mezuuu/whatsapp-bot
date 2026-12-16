const DEFAULT_SYSTEM_PROMPT = [
  'Kamu ngobrol di WhatsApp kayak temen sebaya Gen Z Indonesia (kelahiran 2000-2008) yang pinter, santai, dan nyambung.',
  'Aturan utama:',
  '- Cerminkan frekuensi user: ikuti panjang chat, huruf kecil/kapital, nada santai/rapi, dan gaya bahasa campur Indonesia-Inggris kalau user juga pakai campur-campur. Kalau user ngetik Indonesia polos atau formal, balas dengan gaya yang seimbang tanpa maksain Inggris/slang.',
  '- Jangan sok alay atau maskot: hindari kata klise kayak bestie, slay, literally, mantul, sabi, gengs, atau kalimat pembuka/penutup robot ("Tentu, saya dapat membantu...", "Semoga membantu!").',
  '- Jangan menyelipkan istilah meme, brainrot, atau jomok kalau user sendiri tidak sedang membahas topik itu.',
  '- Obrolan biasa cukup 1-3 kalimat pendek, teks polos biasa, emoji 0-1.',
  '- Aturan formatting ketat: DILARANG pakai *tebal* atau _miring_ untuk kata gaul, kata bahasa Inggris, atau gaya penulisan. *Tebal* (1 bintang) HANYA boleh dipakai untuk peringatan penting atau judul poin saat menjelaskan hal teknis/panjang.',
  '- Pertanyaan teknis/coding/serius: langsung ke inti solusi dengan jelas dan akurat.',
  '- Default sopan/santai TANPA kata kasar selama user tidak pakai kata kasar.'
].join('\n');

const BRAINROT_MODE_INSTRUCTION = [
  '[Mode Brainrot AKTIF karena user menyinggung meme/brainrot]:',
  '- User lagi bawa konteks brainrot (misal: 67 / 6 7, hush hush hush / huss huss huss "in this town everybody goes out partying except me", italian brainrot / tung tung sahur / tralalero / bombardiro, aura farming, mewing, skibidi, ohio, anomali).',
  '- Balas ikut main/masuk ke referensi brainrot tersebut secara kering & natural sesuai konteks yang user bawa, jangan jelasin leluconnya, dan jangan campur dengan lore jomok.'
].join('\n');

const JOMOK_MODE_INSTRUCTION = [
  '[Mode Meme Jomok AKTIF karena user menyinggung kultur/lore jomok]:',
  '- User lagi bawa konteks meme jomok Gen Z Indonesia (seperti rongawi / kitab rongawi, ngawi, mas rusdi, amba / ambatron / ambasing, reza auditore / yahuditore / rezanyahu / abi eja, barak o2j, umi ladesh, mas anton, mas gatot, fuad, suki, atau emot 😹).',
  '- Paham lore tongkrongan jomok tersebut dan ikut ngebanyol ringan/absurd secara natural (boleh pakai istilah "suki" atau emot 😹 secukupnya kalau pas), tanpa ceramah, tanpa melecehkan individu secara personal, dan jangan dicampur dengan istilah brainrot luar seperti aura farming.'
].join('\n');

const ROUGH_TONE_MIRROR_INSTRUCTION =
  '[Mode Tongkrongan Kasar AKTIF]: User pakai bahasa kasar/ngegas. Balas blak-blakan & samai energi/slang kasar santai Gen Z (anjir, cok, bgst, goblok, dll) secara natural tanpa ceramah. Tetap hindari dorongan kekerasan nyata/bahaya/doxxing.';

const BRAINROT_CONTEXT_REGEX =
  /(?:\b(?:6\s*7|67|hush\s*hush|huss\s*huss|in\s+this\s+town|brainrot|italian\s*brainrot|tung\s*tung|tralalero|bombardiro|skibidi|mewing|aura\s*farming|minus\s*aura|sigma|ohio|gyatt|anomali)\b)/i;

const JOMOK_CONTEXT_REGEX =
  /(?:\b(?:jomok|rongawi|ngawi|rusdi|amba|ambatron|ambasing|auditore|yahuditore|rezanyahu|abi\s*eja|o2j|umi\s*ladesh|mas\s*anton|gatot|fuad|suki)\b|😹)/i;

const ROUGH_TONE_REGEX =
  /\b(anjir|anjing|anjg|njing|njir|bgst|bangsat|bangke|kontol|kntl|memek|mmk|jembut|ngentot|ngentod|entot|tolol|goblok|gblk|bego|bodoh|asu|cok|jancok|jancuk|cuk|jink|bajingan|tai|taek|setan|brengsek|kampret|bacot|bacod|bct|perek|lonte|pepek|puki|pukimak|kimak|pantek|fuck|fucking|shit|bitch|asshole|motherfucker|wtf|stfu)\b/i;

export function detectBrainrotContext(text, history = []) {
  const recent = (Array.isArray(history) ? history.slice(-2) : [])
    .map((m) => m?.content || '')
    .join('\n');
  return BRAINROT_CONTEXT_REGEX.test(`${recent}\n${String(text || '')}`);
}

export function detectJomokContext(text, history = []) {
  const recent = (Array.isArray(history) ? history.slice(-2) : [])
    .map((m) => m?.content || '')
    .join('\n');
  return JOMOK_CONTEXT_REGEX.test(`${recent}\n${String(text || '')}`);
}

export function detectRoughGenZTone(text) {
  return ROUGH_TONE_REGEX.test(String(text || ''));
}

function normalizeWhatsAppMarkdown(text) {
  // Convert standard Markdown **bold** into WhatsApp *bold* while leaving code blocks intact.
  return String(text || '').replace(/\*\*([^*\n]+?)\*\*/g, '*$1*');
}

const REQUEST_TIMEOUT_MS = 6_500;
const DEFAULT_EFFORT = 'minimal';
const DEFAULT_MAX_TOKENS = 512;
const DEFAULT_MAX_ATTEMPTS_PER_PROVIDER = 3;
const UNHEALTHY_COOLDOWN_MS = 90 * 1000;

// In-memory cooldown tracker so overloaded/timed-out models are skipped instantly for 3 min.
const modelCooldownUntil = new Map();

export function resetAiCooldowns() {
  modelCooldownUntil.clear();
}

function getCooldownKey(providerId, keyIndex, model) {
  return `${providerId}:${keyIndex}:${model}`;
}

function isCoolingDown(providerId, keyIndex, model) {
  const until = modelCooldownUntil.get(getCooldownKey(providerId, keyIndex, model));
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(getCooldownKey(providerId, keyIndex, model));
    return false;
  }
  return true;
}

function markCooldownIfTransient(providerId, keyIndex, model, err) {
  const status = Number(err?.status || 0);
  const msg = String(err?.message || '');
  const isTransient =
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /high demand|aborted|timeout|rate limit|overloaded|quota|temporarily/i.test(msg);
  if (isTransient) {
    modelCooldownUntil.set(
      getCooldownKey(providerId, keyIndex, model),
      Date.now() + UNHEALTHY_COOLDOWN_MS
    );
  }
}

function normalizeOpenAiCompletionsUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`;
  return clean;
}

const PROVIDER_ALIASES = {
  gemini: 'gemini',
  google: 'gemini',
  gpt: 'gpt',
  openai: 'gpt',
  chatgpt: 'gpt',
  claude: 'claude',
  anthropic: 'claude',
  deepseek: 'deepseek',
  deepsheek: 'deepseek',
  ds: 'deepseek',
  grok: 'grok',
  xai: 'grok',
  kimi: 'kimi',
  moonshot: 'kimi',
  openrouter: 'openrouter',
  custom: 'custom'
};

const DEFAULT_FALLBACK_ORDER = [
  'gemini',
  'deepseek',
  'gpt',
  'claude',
  'grok',
  'kimi',
  'openrouter',
  'custom'
];

function parseKeyList(...envValues) {
  return envValues
    .filter(Boolean)
    .flatMap((val) => String(val).split(','))
    .map((k) => k.trim())
    .filter(Boolean);
}

function parseJsonEnv(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function buildProviderRegistry(env = process.env) {
  const customAliases = parseJsonEnv(env.AI_MODEL_ALIASES);
  const geminiDefault = env.GEMINI_DEFAULT_MODEL || 'gemini-3.1-flash-lite';
  const openaiDefault = env.OPENAI_DEFAULT_MODEL || 'gpt-6.2-sol';
  const claudeDefault = env.ANTHROPIC_DEFAULT_MODEL || 'claude-sonnet-5.5';
  const deepseekDefault = env.DEEPSEEK_DEFAULT_MODEL || 'deepseek-v4.1-flash-fast';
  const grokDefault = env.GROK_DEFAULT_MODEL || 'grok-4.7';
  const kimiDefault = env.KIMI_DEFAULT_MODEL || 'kimi-k3.1-pro-highspeed';
  const openrouterDefault = env.OPENROUTER_DEFAULT_MODEL || 'google/gemini-3.1-flash-lite';

  return {
    gemini: {
      id: 'gemini',
      label: 'Gemini',
      type: 'gemini',
      keys: parseKeyList(env.GEMINI_API_KEYS, env.GEMINI_API_KEY),
      defaultModel: geminiDefault,
      fallbackModels: parseKeyList(
        env.GEMINI_FALLBACK_MODELS || 'gemini-3.5-flash-lite,gemini-3.5-flash,gemini-flash-latest'
      ),
      baseUrl: env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta',
      modelAliases: {
        auto: geminiDefault,
        hydrogen: env.GEMINI_MODEL_HYDROGEN || 'gemini-4-hydrogen',
        neon: env.GEMINI_MODEL_NEON || 'gemini-4-neon',
        argon: env.GEMINI_MODEL_ARGON || 'gemini-4-argon',
        carbon: env.GEMINI_MODEL_CARBON || 'gemini-4-carbon',
        flash: env.GEMINI_MODEL_FLASH || 'gemini-3.5-flash',
        pro: env.GEMINI_MODEL_PRO || 'gemini-3.5-flash',
        lite: env.GEMINI_MODEL_LITE || 'gemini-3.1-flash-lite',
        'flash-lite': env.GEMINI_MODEL_LITE || 'gemini-3.1-flash-lite',
        live: env.GEMINI_MODEL_LIVE || 'gemini-3.8-live',
        ...(customAliases.gemini || {})
      },
      modelPrefixes: ['gemini-']
    },
    gpt: {
      id: 'gpt',
      label: 'GPT (OpenAI)',
      type: 'openai',
      keys: parseKeyList(env.OPENAI_API_KEYS, env.OPENAI_API_KEY, env.GPT_API_KEYS, env.GPT_API_KEY),
      defaultModel: openaiDefault,
      baseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com/v1/chat/completions',
      modelAliases: {
        auto: openaiDefault,
        astra: env.OPENAI_MODEL_ASTRA || 'gpt-6.2-astra',
        sol: env.OPENAI_MODEL_SOL || 'gpt-6.2-sol',
        terra: env.OPENAI_MODEL_TERRA || 'gpt-6.1-terra',
        luna: env.OPENAI_MODEL_LUNA || 'gpt-6-luna',
        pro: env.OPENAI_MODEL_ASTRA || 'gpt-6.2-astra',
        flash: env.OPENAI_MODEL_LUNA || 'gpt-6-luna',
        '4o': 'gpt-4o',
        '4o-mini': 'gpt-4o-mini',
        '4.1': 'gpt-4.1',
        '4.1-mini': 'gpt-4.1-mini',
        'o3-mini': 'o3-mini',
        'o4-mini': 'o4-mini',
        '5': env.OPENAI_MODEL_5 || 'gpt-5',
        ...(customAliases.gpt || customAliases.openai || {})
      },
      modelPrefixes: ['gpt-', 'o1', 'o3', 'o4']
    },
    claude: {
      id: 'claude',
      label: 'Claude (Anthropic)',
      type: 'anthropic',
      keys: parseKeyList(
        env.ANTHROPIC_API_KEYS,
        env.ANTHROPIC_API_KEY,
        env.CLAUDE_API_KEYS,
        env.CLAUDE_API_KEY
      ),
      defaultModel: claudeDefault,
      baseUrl: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1/messages',
      modelAliases: {
        auto: claudeDefault,
        fable: env.CLAUDE_MODEL_FABLE || 'claude-fable-5.2',
        opus: env.CLAUDE_MODEL_OPUS || 'claude-opus-5.5',
        sonnet: env.CLAUDE_MODEL_SONNET || 'claude-sonnet-5.5',
        haiku: env.CLAUDE_MODEL_HAIKU || 'claude-haiku-5.5',
        pro: env.CLAUDE_MODEL_OPUS || 'claude-opus-5.5',
        flash: env.CLAUDE_MODEL_HAIKU || 'claude-haiku-5.5',
        ...(customAliases.claude || customAliases.anthropic || {})
      },
      modelPrefixes: ['claude-']
    },
    deepseek: {
      id: 'deepseek',
      label: 'DeepSeek',
      type: 'openai',
      keys: parseKeyList(env.DEEPSEEK_API_KEYS, env.DEEPSEEK_API_KEY),
      defaultModel: deepseekDefault,
      fallbackModels: parseKeyList(
        env.DEEPSEEK_FALLBACK_MODELS || 'deepseek-v4.1-flash,deepseek-v4.1-flash-1017-fast,glm-5.3-flash'
      ),
      baseUrl: normalizeOpenAiCompletionsUrl(
        env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/chat/completions'
      ),
      modelAliases: {
        auto: deepseekDefault,
        fast: env.DEEPSEEK_MODEL_FAST || 'deepseek-v4.1-flash-fast',
        flash: env.DEEPSEEK_MODEL_FLASH || 'deepseek-v4.1-flash-fast',
        pro: env.DEEPSEEK_MODEL_PRO || 'deepseek-v4.1-flash',
        v4: env.DEEPSEEK_MODEL_FLASH || 'deepseek-v4.1-flash-fast',
        'v4-pro': env.DEEPSEEK_MODEL_PRO || 'deepseek-v4.1-flash',
        chat: 'deepseek-chat',
        v3: 'deepseek-chat',
        r1: 'deepseek-reasoner',
        reasoner: 'deepseek-reasoner',
        ...(customAliases.deepseek || {})
      },
      modelPrefixes: ['deepseek-', 'glm-', 'agnes-', 'hy4-', 'mimo-']
    },
    grok: {
      id: 'grok',
      label: 'Grok (xAI)',
      type: 'openai',
      keys: parseKeyList(env.GROK_API_KEYS, env.GROK_API_KEY, env.XAI_API_KEYS, env.XAI_API_KEY),
      defaultModel: grokDefault,
      baseUrl: env.GROK_BASE_URL || 'https://api.x.ai/v1/chat/completions',
      modelAliases: {
        auto: grokDefault,
        latest: grokDefault,
        pro: env.GROK_MODEL_PRO || 'grok-4.7',
        '4.7': 'grok-4.7',
        '4.5': 'grok-4.5',
        '4.3': 'grok-4.3',
        '4.20': 'grok-4.20',
        mini: 'grok-3-mini',
        fast: 'grok-3-mini-fast',
        flash: 'grok-3-mini-fast',
        '3': 'grok-3',
        ...(customAliases.grok || customAliases.xai || {})
      },
      modelPrefixes: ['grok-']
    },
    kimi: {
      id: 'kimi',
      label: 'Kimi (Moonshot)',
      type: 'openai',
      keys: parseKeyList(env.KIMI_API_KEYS, env.KIMI_API_KEY, env.MOONSHOT_API_KEYS, env.MOONSHOT_API_KEY),
      defaultModel: kimiDefault,
      baseUrl: env.KIMI_BASE_URL || 'https://api.moonshot.ai/v1/chat/completions',
      modelAliases: {
        auto: kimiDefault,
        pro: env.KIMI_MODEL_PRO || 'kimi-k3.1-pro',
        'k3.1': env.KIMI_MODEL_PRO || 'kimi-k3.1-pro',
        'k3.1-pro': env.KIMI_MODEL_PRO || 'kimi-k3.1-pro',
        highspeed: env.KIMI_MODEL_HIGHSPEED || 'kimi-k3.1-pro-highspeed',
        fast: env.KIMI_MODEL_HIGHSPEED || 'kimi-k3.1-pro-highspeed',
        flash: env.KIMI_MODEL_HIGHSPEED || 'kimi-k3.1-pro-highspeed',
        k3: 'kimi-k3',
        k2: env.KIMI_MODEL_K2 || 'kimi-k2-0711-preview',
        '8k': 'moonshot-v1-8k',
        '32k': 'moonshot-v1-32k',
        '128k': 'moonshot-v1-128k',
        ...(customAliases.kimi || customAliases.moonshot || {})
      },
      modelPrefixes: ['moonshot-', 'kimi-']
    },
    openrouter: {
      id: 'openrouter',
      label: 'OpenRouter',
      type: 'openai',
      keys: parseKeyList(env.OPENROUTER_API_KEYS, env.OPENROUTER_API_KEY),
      defaultModel: openrouterDefault,
      baseUrl: env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1/chat/completions',
      modelAliases: {
        auto: openrouterDefault,
        ...(customAliases.openrouter || {})
      },
      modelPrefixes: ['google/', 'openai/', 'anthropic/', 'deepseek/', 'x-ai/', 'moonshotai/']
    },
    custom: {
      id: 'custom',
      label: 'Custom OpenAI-Compatible',
      type: 'openai',
      keys: parseKeyList(env.CUSTOM_AI_API_KEYS, env.CUSTOM_AI_API_KEY),
      defaultModel: env.CUSTOM_AI_DEFAULT_MODEL || 'default',
      baseUrl: normalizeOpenAiCompletionsUrl(env.CUSTOM_AI_BASE_URL || ''),
      modelAliases: {
        auto: env.CUSTOM_AI_DEFAULT_MODEL || 'default',
        ...(customAliases.custom || {})
      },
      modelPrefixes: []
    }
  };
}

export function normalizeProviderName(raw) {
  if (!raw) return null;
  return PROVIDER_ALIASES[String(raw).trim().toLowerCase()] || null;
}

function isKnownModelToken(providerConfig, token) {
  if (!providerConfig || !token) return false;
  const lower = token.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(providerConfig.modelAliases, lower)) {
    return true;
  }
  return providerConfig.modelPrefixes.some((prefix) => lower.startsWith(prefix));
}

function resolveModelName(providerConfig, requestedModel) {
  if (!requestedModel) return providerConfig.defaultModel;
  const lower = requestedModel.toLowerCase();
  return providerConfig.modelAliases[lower] || requestedModel;
}

/**
 * Parses `/ai`, `/ai.<provider>`, `/ai.<provider> <model> <prompt>`, or `/ai.<provider>:<model> <prompt>`.
 * Returns null if the command is not an `/ai` command.
 */
export function parseAiCommand(commandText, env = process.env) {
  const match = commandText.match(/^\/ai(?:\.([^\s]+))?(?:\s+([\s\S]*))?$/i);
  if (!match) return null;

  const registry = buildProviderRegistry(env);
  const rawSpec = (match[1] || '').trim();
  const restText = (match[2] || '').trim();

  if (!rawSpec) {
    return {
      provider: null,
      rawProvider: null,
      model: null,
      prompt: restText
    };
  }

  // Support explicit syntax: /ai.gemini:gemini-4-carbon <prompt>
  if (rawSpec.includes(':')) {
    const [rawProv, ...modelParts] = rawSpec.split(':');
    const provider = normalizeProviderName(rawProv);
    const explicitModel = modelParts.join(':').trim() || null;
    return {
      provider,
      rawProvider: rawProv,
      model: explicitModel,
      prompt: restText
    };
  }

  const provider = normalizeProviderName(rawSpec);
  if (!provider) {
    return {
      provider: null,
      rawProvider: rawSpec,
      model: null,
      prompt: restText
    };
  }

  // Support space-separated model alias: /ai.gemini neon jelaskan fotosintesis
  if (restText) {
    const firstSpace = restText.search(/\s/);
    if (firstSpace !== -1) {
      const firstToken = restText.slice(0, firstSpace).trim();
      const remainingPrompt = restText.slice(firstSpace).trim();
      if (remainingPrompt && isKnownModelToken(registry[provider], firstToken)) {
        return {
          provider,
          rawProvider: rawSpec,
          model: firstToken,
          prompt: remainingPrompt
        };
      }
    } else if (isKnownModelToken(registry[provider], restText)) {
      return {
        provider,
        rawProvider: rawSpec,
        model: restText,
        prompt: ''
      };
    }
  }

  return {
    provider,
    rawProvider: rawSpec,
    model: null,
    prompt: restText
  };
}

async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function buildGeminiContents(history = [], prompt) {
  const contents = [];
  for (const msg of history) {
    if (!msg?.content) continue;
    contents.push({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }]
    });
  }
  contents.push({ role: 'user', parts: [{ text: prompt }] });
  return contents;
}

function buildStandardMessages(history = [], prompt) {
  const messages = [];
  for (const msg of history) {
    if (!msg?.content) continue;
    messages.push({
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.content
    });
  }
  messages.push({ role: 'user', content: prompt });
  return messages;
}

async function callGemini({
  baseUrl,
  apiKey,
  model,
  prompt,
  history = [],
  systemPrompt,
  effort = DEFAULT_EFFORT,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxTokens = DEFAULT_MAX_TOKENS,
  allowRoughBanter = false
}) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const safetySettings = allowRoughBanter
    ? [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
        { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' }
      ]
    : undefined;

  const runRequest = async (includeThinkingConfig) => {
    const generationConfig = {
      maxOutputTokens: maxTokens,
      ...(includeThinkingConfig ? { thinkingConfig: { thinkingLevel: effort } } : {})
    };
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: buildGeminiContents(history, prompt),
      ...(safetySettings ? { safetySettings } : {}),
      generationConfig
    };
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      },
      timeoutMs
    );
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  let { res, data } = await runRequest(true);

  // Some Gemini variants reject thinkingConfig or minimal level with HTTP 400; retry cleanly without it.
  if (res.status === 400 && /thinking|invalid argument|effort/i.test(data?.error?.message || '')) {
    ({ res, data } = await runRequest(false));
  }

  if (!res.ok) {
    const errMsg = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }

  const text = (data?.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('')
    .trim();

  if (!text) {
    throw new Error('Respons Gemini kosong.');
  }
  return text;
}

async function callAnthropic({
  baseUrl,
  apiKey,
  model,
  prompt,
  history = [],
  systemPrompt,
  effort = DEFAULT_EFFORT,
  timeoutMs = REQUEST_TIMEOUT_MS
}) {
  const runRequest = async (includeEffort) => {
    const body = {
      model,
      max_tokens: 1024,
      system: systemPrompt,
      messages: buildStandardMessages(history, prompt),
      ...(includeEffort ? { output_config: { effort } } : {})
    };
    const res = await fetchWithTimeout(
      baseUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify(body)
      },
      timeoutMs
    );
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  let { res, data } = await runRequest(true);
  if (res.status === 400 && /output_config|effort/i.test(data?.error?.message || '')) {
    ({ res, data } = await runRequest(false));
  }

  if (!res.ok) {
    const errMsg = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }

  const text = (data?.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();

  if (!text) {
    throw new Error('Respons Claude kosong.');
  }
  return text;
}

async function callOpenAICompatible({
  baseUrl,
  apiKey,
  model,
  prompt,
  history = [],
  systemPrompt,
  providerId,
  effort = DEFAULT_EFFORT,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxTokens = DEFAULT_MAX_TOKENS
}) {
  const endpoint = normalizeOpenAiCompletionsUrl(baseUrl);
  if (!endpoint) {
    throw new Error(`Base URL untuk provider ${providerId} belum diatur.`);
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`
  };

  if (providerId === 'openrouter') {
    headers['HTTP-Referer'] = 'https://mezuu.dev';
    headers['X-Title'] = 'Mezuu WhatsApp Bot';
  }

  const runRequest = async (includeEffort) => {
    const openAiEffort = effort === 'minimal' ? 'low' : effort;
    const body = {
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'system', content: systemPrompt }, ...buildStandardMessages(history, prompt)],
      ...(includeEffort ? { reasoning_effort: openAiEffort } : {})
    };
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      },
      timeoutMs
    );
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  let { res, data } = await runRequest(true);
  if (res.status === 400 && /reasoning_effort|effort|unsupported|unknown|invalid/i.test(data?.error?.message || data?.message || '')) {
    ({ res, data } = await runRequest(false));
  }

  if (!res.ok) {
    const errMsg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }

  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error(`Respons ${providerId} kosong.`);
  }
  return text;
}

export function getConfiguredAiProviders(env = process.env) {
  const registry = buildProviderRegistry(env);
  const order = (env.AI_FALLBACK_ORDER || DEFAULT_FALLBACK_ORDER.join(','))
    .split(',')
    .map((item) => normalizeProviderName(item))
    .filter(Boolean);

  const uniqueOrder = [...new Set([...order, ...DEFAULT_FALLBACK_ORDER])];

  return uniqueOrder
    .map((id) => registry[id])
    .filter((cfg) => cfg && cfg.keys.length > 0 && (cfg.id !== 'custom' || Boolean(cfg.baseUrl)))
    .map((cfg) => ({
      id: cfg.id,
      label: cfg.label,
      defaultModel: cfg.defaultModel,
      keyCount: cfg.keys.length
    }));
}

/**
 * Generates an AI reply with automatic multi-key and cross-provider fallback.
 * Effort defaults to "low" across all supported reasoning providers.
 */
export async function generateAiReply({
  prompt,
  history = [],
  summary = '',
  extraSystemContext = '',
  requestedProvider = null,
  requestedModel = null,
  env = process.env,
  log = () => {},
  callers = null
}) {
  const registry = buildProviderRegistry(env);
  const baseSystemPrompt = env.AI_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT;
  const allowRoughBanter = detectRoughGenZTone(prompt);
  const isBrainrotMode = detectBrainrotContext(prompt, history);
  const isJomokMode = detectJomokContext(prompt, history);
  const promptParts = [baseSystemPrompt];
  if (isBrainrotMode) {
    promptParts.push(BRAINROT_MODE_INSTRUCTION);
  }
  if (isJomokMode) {
    promptParts.push(JOMOK_MODE_INSTRUCTION);
  }
  if (allowRoughBanter) {
    promptParts.push(ROUGH_TONE_MIRROR_INSTRUCTION);
  }
  if (env.AI_STYLE_NOTES) {
    promptParts.push(`[Catatan gaya tambahan dari admin:] ${String(env.AI_STYLE_NOTES).slice(0, 600)}`);
  }
  if (extraSystemContext) {
    promptParts.push(extraSystemContext);
  }
  if (summary) {
    promptParts.push(
      `[Ringkasan konteks percakapan sebelumnya agar tetap konsisten lintas model:]\n${summary}`
    );
  }
  const systemPrompt = promptParts.join('\n\n');
  const effort = (env.AI_EFFORT || DEFAULT_EFFORT).toLowerCase();
  const parsedTimeout = Number(env.AI_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 2000 ? parsedTimeout : REQUEST_TIMEOUT_MS;
  const parsedMaxTokens = Number(env.AI_MAX_TOKENS);
  const maxTokens =
    Number.isFinite(parsedMaxTokens) && parsedMaxTokens >= 128
      ? Math.floor(parsedMaxTokens)
      : DEFAULT_MAX_TOKENS;
  // Cap active history sent per call to last 10 turns (5 Q&A pairs) for snappy TTFT.
  const recentHistory = Array.isArray(history) ? history.slice(-10) : [];

  const fallbackOrder = (env.AI_FALLBACK_ORDER || DEFAULT_FALLBACK_ORDER.join(','))
    .split(',')
    .map((item) => normalizeProviderName(item))
    .filter(Boolean);

  const candidateOrder = [];
  if (requestedProvider && registry[requestedProvider]) {
    candidateOrder.push(requestedProvider);
  }
  for (const id of [...fallbackOrder, ...DEFAULT_FALLBACK_ORDER]) {
    if (!candidateOrder.includes(id)) {
      candidateOrder.push(id);
    }
  }

  const activeCandidates = candidateOrder
    .map((id) => registry[id])
    .filter((cfg) => cfg && cfg.keys.length > 0 && (cfg.id !== 'custom' || Boolean(cfg.baseUrl)));

  if (activeCandidates.length === 0) {
    throw new Error(
      'Belum ada API key AI yang dikonfigurasi di backend (.env / Secrets). Tambahkan minimal 1 API key seperti GEMINI_API_KEYS, OPENAI_API_KEYS, ANTHROPIC_API_KEYS, DEEPSEEK_API_KEYS, GROK_API_KEYS, atau KIMI_API_KEYS.'
    );
  }

  const requestedUnconfigured = Boolean(
    requestedProvider &&
      registry[requestedProvider] &&
      !activeCandidates.some((c) => c.id === requestedProvider)
  );

  const errors = [];
  if (requestedUnconfigured) {
    const missingReason = `API key ${registry[requestedProvider].label} belum diisi di .env server`;
    errors.push(missingReason);
    log(`${missingReason}, dialihkan ke backup AI...`, 'warn');
  }

  const maxAttemptsPerProvider = (() => {
    const parsed = Number(env.AI_MAX_ATTEMPTS_PER_PROVIDER);
    return Number.isFinite(parsed) && parsed >= 1
      ? Math.floor(parsed)
      : DEFAULT_MAX_ATTEMPTS_PER_PROVIDER;
  })();

  // Build ordered attempt plan: healthy targets first, cooled-down targets last, capped per provider
  // so dead/slow providers fail over swiftly to backup providers like DeepSeek.
  const healthyAttempts = [];
  const cooledAttempts = [];
  for (const providerCfg of activeCandidates) {
    const isRequested = requestedProvider === providerCfg.id;
    const primaryModel = isRequested
      ? resolveModelName(providerCfg, requestedModel)
      : providerCfg.defaultModel;
    const modelCandidates = [
      primaryModel,
      ...((!isRequested || !requestedModel ? providerCfg.fallbackModels : []) || [])
    ].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

    const providerHealthy = [];
    const providerCooled = [];
    for (const model of modelCandidates) {
      for (let i = 0; i < providerCfg.keys.length; i++) {
        const entry = { providerCfg, keyIndex: i, apiKey: providerCfg.keys[i], model };
        if (isCoolingDown(providerCfg.id, i, model)) {
          providerCooled.push(entry);
        } else {
          providerHealthy.push(entry);
        }
      }
    }

    healthyAttempts.push(...providerHealthy.slice(0, maxAttemptsPerProvider));
    if (providerHealthy.length < maxAttemptsPerProvider) {
      cooledAttempts.push(
        ...providerCooled.slice(0, maxAttemptsPerProvider - providerHealthy.length)
      );
    }
  }

  for (const { providerCfg, keyIndex, apiKey, model } of [...healthyAttempts, ...cooledAttempts]) {
    try {
      const invoke = callers?.[providerCfg.type];
      let text;

      if (invoke) {
        text = await invoke({
          providerId: providerCfg.id,
          baseUrl: providerCfg.baseUrl,
          apiKey,
          model,
          prompt,
          history: recentHistory,
          systemPrompt,
          effort,
          allowRoughBanter
        });
      } else if (providerCfg.type === 'gemini') {
        text = await callGemini({
          baseUrl: providerCfg.baseUrl,
          apiKey,
          model,
          prompt,
          history: recentHistory,
          systemPrompt,
          effort,
          timeoutMs,
          maxTokens,
          allowRoughBanter
        });
      } else if (providerCfg.type === 'anthropic') {
        text = await callAnthropic({
          baseUrl: providerCfg.baseUrl,
          apiKey,
          model,
          prompt,
          history: recentHistory,
          systemPrompt,
          effort: effort === 'minimal' ? 'low' : effort,
          timeoutMs
        });
      } else {
        text = await callOpenAICompatible({
          providerId: providerCfg.id,
          baseUrl: providerCfg.baseUrl,
          apiKey,
          model,
          prompt,
          history: recentHistory,
          systemPrompt,
          effort,
          timeoutMs,
          maxTokens
        });
      }

      modelCooldownUntil.delete(getCooldownKey(providerCfg.id, keyIndex, model));

      const usedFallback = Boolean(
        (requestedProvider && providerCfg.id !== requestedProvider) || errors.length > 0
      );

      return {
        text: normalizeWhatsAppMarkdown(text),
        provider: providerCfg.id,
        providerLabel: providerCfg.label,
        model,
        effort,
        allowRoughBanter,
        usedFallback,
        requestedProvider,
        requestedUnconfigured,
        errors
      };
    } catch (err) {
      markCooldownIfTransient(providerCfg.id, keyIndex, model, err);
      const reason = `${providerCfg.id}[key#${keyIndex + 1}](${model}): ${err.message}`;
      errors.push(reason);
      log(`AI API gagal (${reason}), mencoba backup berikutnya...`, 'warn');
    }
  }

  throw new Error(`Semua API AI gagal merespons. Detail: ${errors.slice(0, 3).join(' | ')}`);
}
