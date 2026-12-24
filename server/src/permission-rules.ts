import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from './data-dir.js';

export type PermissionAction = 'allow' | 'ask' | 'deny';

export interface PermissionRule {
  id: string;
  name: string;
  action: PermissionAction;
  methodPattern: string;
  summaryPattern?: string;
  roomId?: string;
  enabled: boolean;
  builtIn?: boolean;
  createdAt: number;
}

export interface PermissionAuditEntry {
  id: string;
  timestamp: number;
  roomId: string;
  agentName: string;
  method: string;
  summary: string;
  decision: PermissionAction;
  matchedRuleId?: string;
  matchedRuleName?: string;
  autoApplied: boolean;
}

interface StoredPermissionConfig {
  autoApproveSafeOps: boolean;
  rules: PermissionRule[];
  audit: PermissionAuditEntry[];
}

const DATA_FILE = resolveDataPath('permission-rules.json');
const MAX_AUDIT = 200;

/**
 * Hard safety denylist — ALWAYS evaluated before user allow rules so
 * destructive, credential-exfiltrating, or payment actions can never be auto-approved.
 */
const HARD_SAFETY_DENY_PATTERNS: Array<{ id: string; name: string; re: RegExp }> = [
  {
    id: 'builtin-deny-destructive',
    name: '高危破坏命令拦截',
    re: /(?:^|[\s;|&])(?:rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$)|rm\s+-[a-z]*f[a-z]*r[a-z]*\s+\/(?:\s|$)|mkfs\b|dd\s+if=|shutdown\b|reboot\b|halt\b|drop\s+(?:database|table)\b)/i,
  },
  {
    id: 'builtin-deny-secrets',
    name: '密钥与凭证保护',
    re: /(?:id_rsa|id_ed25519|access-token\.txt|muse-cloud\.json|muse-remote-sync\.json|gemini-accounts\.json|gemini-profiles|gemini-credentials\.json|security\s+find-generic-password|\/\.ssh\/|\/\.aws\/credentials|(?:^|[\s/"'])\.env(?:\.local|\.production|\.development)?(?:$|[\s/"']))/i,
  },
  {
    id: 'builtin-deny-payment',
    name: '支付与删号高危拦截',
    re: /(?:checkout|stripe\.com\/pay|purchase|wire\s+transfer|delete\s+account|付款|支付|转账|删除账号|注销账号)/i,
  },
];

const SAFE_READONLY_METHOD_RE =
  /(?:read|list|search|grep|find|inspect|status|diff|log|view|stat|get_)/i;

const SAFE_READONLY_CMD_RE =
  /^\s*(?:ls|cat|head|tail|wc|file|stat|pwd|which|echo|git\s+(?:status|diff|log|branch|show)|ffprobe|node\s+--check|tsc\s+--noEmit|npm\s+test|npm\s+run\s+(?:build|test|check|lint))\b/i;

function globMatch(pattern: string, value: string): boolean {
  const clean = pattern.trim();
  if (!clean || clean === '*') return true;
  const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value.trim());
}

function summaryMatch(pattern: string | undefined, summary: string): boolean {
  if (!pattern || !pattern.trim() || pattern.trim() === '*') return true;
  const clean = pattern.trim();
  if (clean.includes('*')) {
    const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(escaped, 'i').test(summary);
  }
  return summary.toLowerCase().includes(clean.toLowerCase());
}

function defaultConfig(): StoredPermissionConfig {
  return {
    autoApproveSafeOps: true,
    rules: [],
    audit: [],
  };
}

let cached: StoredPermissionConfig | null = null;

function loadConfig(): StoredPermissionConfig {
  if (cached) return cached;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      cached = {
        autoApproveSafeOps: parsed?.autoApproveSafeOps !== false,
        rules: Array.isArray(parsed?.rules) ? parsed.rules : [],
        audit: Array.isArray(parsed?.audit) ? parsed.audit.slice(-MAX_AUDIT) : [],
      };
      return cached;
    }
  } catch {
    // ignore corrupt config and fall back to defaults
  }
  cached = defaultConfig();
  return cached;
}

function saveConfig(cfg: StoredPermissionConfig): void {
  cached = cfg;
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
    const tmp = `${DATA_FILE}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, DATA_FILE);
  } catch {
    // non-fatal
  }
}

export function getPermissionConfig(): {
  autoApproveSafeOps: boolean;
  rules: PermissionRule[];
  builtInGuards: Array<{ id: string; name: string; action: PermissionAction }>;
  audit: PermissionAuditEntry[];
} {
  const cfg = loadConfig();
  return {
    autoApproveSafeOps: cfg.autoApproveSafeOps,
    rules: cfg.rules.map((r) => ({ ...r })),
    builtInGuards: [
      ...HARD_SAFETY_DENY_PATTERNS.map((g) => ({ id: g.id, name: g.name, action: 'deny' as const })),
      { id: 'builtin-allow-safe-readonly', name: '只读查询 / 语法检查 / 媒体检测自动放行', action: 'allow' as const },
    ],
    audit: cfg.audit.slice(-60).reverse(),
  };
}

export function setAutoApproveSafeOps(enabled: boolean): { autoApproveSafeOps: boolean } {
  const cfg = loadConfig();
  cfg.autoApproveSafeOps = Boolean(enabled);
  saveConfig(cfg);
  return { autoApproveSafeOps: cfg.autoApproveSafeOps };
}

export function addPermissionRule(input: {
  name?: string;
  action: PermissionAction;
  methodPattern: string;
  summaryPattern?: string;
  roomId?: string;
  enabled?: boolean;
}): PermissionRule {
  const cfg = loadConfig();
  const methodPattern = input.methodPattern.trim() || '*';
  const summaryPattern = input.summaryPattern?.trim() || undefined;
  const existing = cfg.rules.find(
    (r) =>
      r.action === input.action &&
      r.methodPattern.toLowerCase() === methodPattern.toLowerCase() &&
      (r.summaryPattern || '').toLowerCase() === (summaryPattern || '').toLowerCase() &&
      (r.roomId || '') === (input.roomId || ''),
  );
  if (existing) {
    existing.enabled = input.enabled ?? true;
    if (input.name?.trim()) existing.name = input.name.trim();
    saveConfig(cfg);
    return { ...existing };
  }
  const rule: PermissionRule = {
    id: `rule_${randomUUID().slice(0, 10)}`,
    name:
      input.name?.trim() ||
      `${input.action === 'allow' ? '自动允许' : input.action === 'deny' ? '拒绝' : '人工确认'} · ${methodPattern}${summaryPattern ? ` (${summaryPattern.slice(0, 24)})` : ''}`,
    action: input.action,
    methodPattern,
    summaryPattern,
    roomId: input.roomId?.trim() || undefined,
    enabled: input.enabled ?? true,
    createdAt: Date.now(),
  };
  cfg.rules.unshift(rule);
  saveConfig(cfg);
  return { ...rule };
}

export function updatePermissionRule(
  id: string,
  patch: Partial<Pick<PermissionRule, 'name' | 'action' | 'methodPattern' | 'summaryPattern' | 'enabled'>>,
): PermissionRule | null {
  const cfg = loadConfig();
  const target = cfg.rules.find((r) => r.id === id);
  if (!target) return null;
  if (typeof patch.name === 'string' && patch.name.trim()) target.name = patch.name.trim();
  if (patch.action === 'allow' || patch.action === 'ask' || patch.action === 'deny') target.action = patch.action;
  if (typeof patch.methodPattern === 'string' && patch.methodPattern.trim()) target.methodPattern = patch.methodPattern.trim();
  if ('summaryPattern' in patch) target.summaryPattern = patch.summaryPattern?.trim() || undefined;
  if (typeof patch.enabled === 'boolean') target.enabled = patch.enabled;
  saveConfig(cfg);
  return { ...target };
}

export function deletePermissionRule(id: string): boolean {
  const cfg = loadConfig();
  const next = cfg.rules.filter((r) => r.id !== id);
  if (next.length === cfg.rules.length) return false;
  cfg.rules = next;
  saveConfig(cfg);
  return true;
}

export function recordPermissionAudit(entry: Omit<PermissionAuditEntry, 'id' | 'timestamp'>): PermissionAuditEntry {
  const cfg = loadConfig();
  const full: PermissionAuditEntry = {
    id: `aud_${randomUUID().slice(0, 10)}`,
    timestamp: Date.now(),
    ...entry,
  };
  cfg.audit.push(full);
  if (cfg.audit.length > MAX_AUDIT) {
    cfg.audit = cfg.audit.slice(-MAX_AUDIT);
  }
  saveConfig(cfg);
  return full;
}

export function evaluatePermissionRequest(req: {
  roomId: string;
  agentName: string;
  method: string;
  summary: string;
}): {
  action: PermissionAction;
  matchedRuleId?: string;
  matchedRuleName?: string;
} {
  const combined = `${req.method} ${req.summary}`;

  // 1. Hard safety denylist ALWAYS wins first.
  for (const guard of HARD_SAFETY_DENY_PATTERNS) {
    if (guard.re.test(combined)) {
      return { action: 'deny', matchedRuleId: guard.id, matchedRuleName: guard.name };
    }
  }

  // 2. Ordered user rules (room-scoped or global).
  const cfg = loadConfig();
  for (const rule of cfg.rules) {
    if (!rule.enabled) continue;
    if (rule.roomId && rule.roomId !== req.roomId) continue;
    if (!globMatch(rule.methodPattern, req.method)) continue;
    if (!summaryMatch(rule.summaryPattern, req.summary)) continue;
    return { action: rule.action, matchedRuleId: rule.id, matchedRuleName: rule.name };
  }

  // 3. Built-in safe read-only / check operations when enabled.
  if (cfg.autoApproveSafeOps) {
    const cmdPart = req.summary.includes(':') ? req.summary.slice(req.summary.indexOf(':') + 1).trim() : req.summary;
    const hasShellChaining = /[;&|`$<>]/.test(cmdPart);
    if (
      (SAFE_READONLY_METHOD_RE.test(req.method) && !hasShellChaining) ||
      (!hasShellChaining && SAFE_READONLY_CMD_RE.test(cmdPart))
    ) {
      return {
        action: 'allow',
        matchedRuleId: 'builtin-allow-safe-readonly',
        matchedRuleName: '只读查询 / 语法检查 / 媒体检测自动放行',
      };
    }
  }

  return { action: 'ask' };
}

/** Derive a sensible reusable summary prefix when user clicks "同类自动允许". */
export function buildRuleSuggestionFromApproval(method: string, summary: string): {
  methodPattern: string;
  summaryPattern?: string;
  name: string;
} {
  const afterColon = summary.includes(':') ? summary.slice(summary.indexOf(':') + 1).trim() : summary.trim();
  const tokens = afterColon.split(/\s+/).filter(Boolean);
  const prefix = tokens.slice(0, Math.min(2, tokens.length)).join(' ');
  const summaryPattern = prefix && prefix.length >= 2 && prefix.length <= 40 ? prefix : undefined;
  return {
    methodPattern: method.trim() || '*',
    summaryPattern,
    name: summaryPattern ? `自动允许 ${method} · ${summaryPattern}` : `自动允许 ${method}`,
  };
}
