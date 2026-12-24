import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveDataPath } from './data-dir.js';

export interface ProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  needsKey: boolean;
  note: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    needsKey: true,
    note: '性价比极高，适合日常对话、代码与推理',
  },
  {
    id: 'kimi',
    label: 'Kimi (Moonshot)',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0905-preview',
    models: ['kimi-k2-0905-preview', 'moonshot-v1-auto', 'moonshot-v1-128k'],
    needsKey: true,
    note: '超长上下文，擅长文档总结与代码理解',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4.5', 'glm-4-flash'],
    needsKey: true,
    note: '中文综合能力强，glm-4-flash 免费/极低成本',
  },
  {
    id: 'qwen',
    label: '通义千问 Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    models: ['qwen-plus', 'qwen-max', 'qwen3-coder-plus', 'qwen-turbo'],
    needsKey: true,
    note: '阿里云百炼 OpenAI 兼容接口',
  },
  {
    id: 'doubao',
    label: '豆包 / 火山方舟',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    models: ['doubao-1-5-pro-32k-250115', 'doubao-seed-1-6-250615'],
    needsKey: true,
    note: '支持填火山方舟模型 ID 或接入点 ID (ep-...)',
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    baseUrl: 'https://api.minimax.chat/v1',
    defaultModel: 'MiniMax-M1',
    models: ['MiniMax-M1', 'MiniMax-Text-01'],
    needsKey: true,
    note: '长上下文与中文创作表现优秀',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: ['deepseek-ai/DeepSeek-V3', 'deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct'],
    needsKey: true,
    note: '一站式聚合 DeepSeek / Qwen 等开源大模型',
  },
  {
    id: 'ollama',
    label: '本机 Ollama（免 Key）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
    models: ['qwen2.5:14b', 'deepseek-r1:14b', 'llama3.2'],
    needsKey: false,
    note: '纯本地离线运行，零费用无额度限制',
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容',
    baseUrl: '',
    defaultModel: '',
    models: [],
    needsKey: true,
    note: '支持任意 OpenAI 协议中转站或私有部署模型',
  },
];

export interface StoredProvider {
  identityRevision?: string;
  id: string;
  presetId: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  createdAt: number;
}

export interface PublicProvider {
  id: string;
  presetId: string;
  name: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  maskedKey: string;
  createdAt: number;
}

const DATA_FILE = resolveDataPath('providers.json');

function readAll(): StoredProvider[] {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((item) => item && typeof item.id === 'string' && typeof item.baseUrl === 'string');
  } catch {
    return [];
  }
}

function writeAll(list: StoredProvider[]) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${DATA_FILE}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, DATA_FILE);
}

function maskKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function listPublicProviders(): PublicProvider[] {
  return readAll().map((p) => ({
    id: p.id,
    presetId: p.presetId,
    name: p.name,
    baseUrl: p.baseUrl,
    model: p.model,
    hasKey: Boolean(p.apiKey.trim()),
    maskedKey: maskKey(p.apiKey),
    createdAt: p.createdAt,
  }));
}

export function getProviderById(id?: string): StoredProvider | null {
  if (!id) return null;
  return readAll().find((p) => p.id === id) ?? null;
}

export function findDefaultProvider(): StoredProvider | null {
  return readAll()[0] ?? null;
}

export function upsertProvider(input: {
  id?: string;
  presetId: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
}): PublicProvider {
  const list = readAll();
  const cleanUrl = input.baseUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+/.test(cleanUrl)) {
    throw new Error('Base URL 必须以 http:// 或 https:// 开头');
  }
  const cleanName = input.name.trim();
  const cleanModel = input.model.trim();
  if (!cleanName || !cleanModel) throw new Error('请填写名称和模型名');

  const existing = input.id ? list.find((p) => p.id === input.id) : undefined;
  const nextKey = input.apiKey !== undefined ? input.apiKey.trim() : existing?.apiKey ?? '';
  const preset = PROVIDER_PRESETS.find((x) => x.id === input.presetId);
  if (preset?.needsKey !== false && !cleanUrl.startsWith('http://127.0.0.1') && !cleanUrl.startsWith('http://localhost') && !nextKey) {
    throw new Error('请填写 API Key');
  }

  const record: StoredProvider = {
    identityRevision: existing && existing.apiKey === nextKey && existing.baseUrl === cleanUrl
      ? existing.identityRevision : crypto.randomUUID(),
    id: existing?.id ?? `prov-${crypto.randomUUID().slice(0, 10)}`,
    presetId: input.presetId || 'custom',
    name: cleanName,
    baseUrl: cleanUrl,
    apiKey: nextKey,
    model: cleanModel,
    createdAt: existing?.createdAt ?? Date.now(),
  };

  const nextList = existing
    ? list.map((p) => (p.id === existing.id ? record : p))
    : [...list, record];
  writeAll(nextList);

  return {
    id: record.id,
    presetId: record.presetId,
    name: record.name,
    baseUrl: record.baseUrl,
    model: record.model,
    hasKey: Boolean(record.apiKey),
    maskedKey: maskKey(record.apiKey),
    createdAt: record.createdAt,
  };
}

export function deleteProvider(id: string): boolean {
  const list = readAll();
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) return false;
  writeAll(next);
  return true;
}

export async function streamOpenAICompat(
  provider: Pick<StoredProvider, 'baseUrl' | 'apiKey' | 'model'>,
  options: {
    prompt: string;
    system?: string;
    model?: string;
    signal?: AbortSignal;
    onDelta?: (accumulated: string) => void;
    maxTokens?: number;
  },
): Promise<string> {
  const url = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider.apiKey.trim()) headers.Authorization = `Bearer ${provider.apiKey.trim()}`;

  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (options.system) messages.push({ role: 'system', content: options.system });
  messages.push({ role: 'user', content: options.prompt });

  const response = await fetch(url, {
    method: 'POST',
    headers,
    signal: options.signal,
    body: JSON.stringify({
      model: options.model?.trim() || provider.model,
      messages,
      stream: true,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    let detail = errText.slice(0, 260);
    try {
      const parsed = JSON.parse(errText);
      detail = parsed?.error?.message || parsed?.message || detail;
    } catch {}
    throw new Error(`模型接口报错 (${response.status}): ${detail || response.statusText}`);
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = json.choices?.[0]?.message?.content?.trim() ?? '';
    if (text) options.onDelta?.(text);
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let full = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string | null } }>;
        };
        const delta = parsed.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          full += delta;
          options.onDelta?.(full);
        }
      } catch {
        // Ignore partial or non-JSON comment chunks
      }
    }
  }

  return full.trim();
}

export async function testOpenAICompat(input: {
  id?: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
}): Promise<{ ok: true; reply: string; latencyMs: number }> {
  const existing = input.id ? getProviderById(input.id) : null;
  const explicitKey = input.apiKey?.trim() || '';
  const apiKey = explicitKey || existing?.apiKey || '';
  // Never transmit a stored API key to a caller-overridden baseUrl (prevents key exfiltration).
  const targetBaseUrl = !explicitKey && existing ? existing.baseUrl : input.baseUrl;
  const started = Date.now();
  const reply = await streamOpenAICompat(
    { baseUrl: targetBaseUrl, apiKey, model: input.model },
    {
      prompt: '请只回复 OK',
      maxTokens: 16,
      signal: AbortSignal.timeout(20000),
    },
  );
  return {
    ok: true,
    reply: reply.slice(0, 60) || 'OK',
    latencyMs: Date.now() - started,
  };
}
