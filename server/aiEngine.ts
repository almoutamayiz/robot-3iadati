import type { IncomingMessage, ServerResponse } from 'http';
import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

export type OperationMode = 'auto' | 'environment' | 'secrets_pool';
export type AiProvider = 'gemini' | 'openai' | 'anthropic' | 'groq' | 'openrouter';

export interface AiKeySlot {
  id: string;
  varName: string;
  provider: AiProvider;
  source: 'environment' | 'pool' | 'clinic_dedicated';
  key: string;
  cooldownUntil: number;
}

export interface ProviderCounts {
  geminiCount: number;
  openaiCount: number;
  anthropicCount: number;
  groqCount: number;
  openrouterCount: number;
}

export interface VerifiedCallerContext {
  authenticated: boolean;
  accessGranted: boolean;
  requiresAuthorization: boolean;
  isSuperAdmin: boolean;
  role: string | null;
  email: string | null;
  clinicId: string | null;
  aiEnvAccess: boolean;
  aiEnvPrefix: string | null;
  hasDedicatedPrefix: boolean;
  errorCode: string | null;
  httpStatus: number;
}

export interface AiStatusPayload {
  hasServerKey: boolean;
  accessGranted: boolean;
  authenticated: boolean;
  requiresAuthorization: boolean;
  hasDedicatedPrefix: boolean;
  envKeyActive: boolean;
  secretsPoolCount: number;
  poolSize: number;
  availableKeysCount: number;
  providers: ProviderCounts;
  defaultModel: string;
  supportedModels: string[];
  // Backward-compatible aliases
  ready: boolean;
  hasEnvironmentKey: boolean;
  totalKeys: number;
  activeCooldowns: number;
  runtime: 'vercel' | 'node';
  fallbackToLocal: boolean;
  errorCode?: string | null;
}

export type VercelLikeRequest = IncomingMessage & {
  body?: unknown;
  url?: string;
};

export type VercelLikeResponse = ServerResponse & {
  status?: (code: number) => VercelLikeResponse;
  json?: (body: unknown) => void;
};

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  'https://bjrnyvyxldwxytbureyp.supabase.co';

const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  'sb_publishable_4qIti3E8QklNBmOX85B2RA_WG9JHmIM';

const SUPER_ADMIN_EMAIL = 'ghouila681@gmail.com';
const COOLDOWN_MS = 60_000;
const keyCooldowns = new Map<string, number>();

const PLACEHOLDER_KEYS = new Set([
  'MY_GEMINI_API_KEY',
  'KEY_1',
  'KEY_2',
  'KEY_3',
  'YOUR_GEMINI_API_KEY',
  'YOUR_API_KEY',
  'MY_BACKUP_KEY_1',
  'MY_BACKUP_KEY_2',
  'PLACEHOLDER',
]);

const BASE_SINGLE_VARS = [
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'AI_API_KEY',
] as const;

const BASE_PLURAL_VARS = [
  'GEMINI_API_KEYS',
  'GOOGLE_API_KEYS',
  'OPENAI_API_KEYS',
  'ANTHROPIC_API_KEYS',
  'CLAUDE_API_KEYS',
  'GROQ_API_KEYS',
  'OPENROUTER_API_KEYS',
  'AI_API_KEYS',
] as const;

const SUPPORTED_GEMINI_MODELS = ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'];

// =========================================================================
// 1. Case-Insensitive Environment Normalization & Provider Auto-Detection
// =========================================================================

export function getUpperEnvMap(): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(process.env);
  // First pass: non-uppercase keys
  for (const [k, v] of entries) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (upper && k !== upper && v.trim()) {
      out[upper] = v;
    }
  }
  // Second pass: exact uppercase keys win if both exist
  for (const [k, v] of entries) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (upper && k === upper && v.trim()) {
      out[upper] = v;
    }
  }
  return out;
}

export function sanitizeEnvId(id?: string | null): string {
  if (!id) return '';
  return id.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
}

function cleanKeyValue(raw: string): string {
  return raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

function isValidKeyCandidate(value: string | undefined): value is string {
  if (!value) return false;
  const cleaned = cleanKeyValue(value);
  return cleaned.length >= 10 && !PLACEHOLDER_KEYS.has(cleaned.toUpperCase());
}

function splitKeyValues(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\n\r]+/)
    .map((s) => cleanKeyValue(s))
    .filter((s) => isValidKeyCandidate(s));
}

export function detectProviderFromKey(apiKey: string, varName = ''): AiProvider {
  const k = apiKey.trim();
  if (k.startsWith('AIza')) return 'gemini';
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.startsWith('sk-')) return 'openai';

  const v = varName.toUpperCase();
  if (v.includes('ANTHROPIC') || v.includes('CLAUDE')) return 'anthropic';
  if (v.includes('GROQ')) return 'groq';
  if (v.includes('OPENROUTER')) return 'openrouter';
  if (v.includes('OPENAI')) return 'openai';
  return 'gemini';
}

function isClinicScopedEnvVarName(upperVarName: string): boolean {
  if (upperVarName.includes('__')) return true;
  if (/^CLINIC_[A-Z0-9_]*_API_KEYS?(?:_\d+)?$/.test(upperVarName)) return true;
  if (/^CLINIC_[A-Z0-9_]*_(?:GEMINI|GOOGLE|OPENAI|ANTHROPIC|CLAUDE|GROQ|OPENROUTER|AI)_API_KEYS?(?:_\d+)?$/.test(upperVarName)) {
    return true;
  }
  return false;
}

// =========================================================================
// 2. Strict Clinic-Isolated vs Global Vercel Key Collection
// =========================================================================

export function hasClinicDedicatedEnvVars(
  clinicId: string | null | undefined,
  aiEnvPrefix: string | null | undefined,
  upperEnv: Record<string, string> = getUpperEnvMap()
): boolean {
  const safePrefix = sanitizeEnvId(aiEnvPrefix);
  if (safePrefix) return true;

  const safeCid = sanitizeEnvId(clinicId);
  if (!safeCid) return false;

  const candidateVarNames = new Set<string>([
    `${safeCid}_API_KEY`,
    `${safeCid}_API_KEYS`,
    `${safeCid}_KEYS`,
    `${safeCid}_GEMINI_API_KEY`,
    `${safeCid}_OPENAI_API_KEY`,
    `${safeCid}_ANTHROPIC_API_KEY`,
    `${safeCid}_CLAUDE_API_KEY`,
    `${safeCid}_GROQ_API_KEY`,
    `${safeCid}_OPENROUTER_API_KEY`,
    `${safeCid}_AI_API_KEY`,
  ]);

  for (const base of [...BASE_SINGLE_VARS, ...BASE_PLURAL_VARS]) {
    candidateVarNames.add(`${base}__${safeCid}`);
  }

  for (const envKey of Object.keys(upperEnv)) {
    if (candidateVarNames.has(envKey)) return true;
    if (envKey.endsWith(`__${safeCid}`)) return true;
    if (envKey.startsWith(`${safeCid}_`) && envKey.includes('API_KEY')) return true;
  }

  return false;
}

export function collectClinicDedicatedKeys(
  clinicId: string | null | undefined,
  aiEnvPrefix: string | null | undefined,
  upperEnv: Record<string, string> = getUpperEnvMap()
): AiKeySlot[] {
  const slots: AiKeySlot[] = [];
  const seen = new Set<string>();

  const safePrefix = sanitizeEnvId(aiEnvPrefix);
  const safeCid = sanitizeEnvId(clinicId);
  const prefixes = Array.from(new Set([safePrefix, safeCid].filter(Boolean)));
  if (prefixes.length === 0) return slots;

  const addFromVar = (varName: string, rawVal: string | undefined) => {
    const keys = splitKeyValues(rawVal);
    keys.forEach((k, idx) => {
      if (seen.has(k)) return;
      seen.add(k);
      slots.push({
        id: `clinic_${varName}_${idx + 1}`,
        varName,
        provider: detectProviderFromKey(k, varName),
        source: 'clinic_dedicated',
        key: k,
        cooldownUntil: keyCooldowns.get(k) || 0,
      });
    });
  };

  for (const p of prefixes) {
    // 1) Direct prefix variable (when ai_env_prefix itself is set)
    if (safePrefix && p === safePrefix && upperEnv[p]) {
      addFromVar(p, upperEnv[p]);
    }
    addFromVar(`${p}_API_KEY`, upperEnv[`${p}_API_KEY`]);
    addFromVar(`${p}_API_KEYS`, upperEnv[`${p}_API_KEYS`]);
    addFromVar(`${p}_KEYS`, upperEnv[`${p}_KEYS`]);

    // 2) Provider-prefixed vars (<SAFE_PREFIX>_GEMINI_API_KEY, ...)
    const providerVars = [
      `${p}_GEMINI_API_KEY`,
      `${p}_GEMINI_API_KEYS`,
      `${p}_GOOGLE_API_KEY`,
      `${p}_OPENAI_API_KEY`,
      `${p}_OPENAI_API_KEYS`,
      `${p}_ANTHROPIC_API_KEY`,
      `${p}_ANTHROPIC_API_KEYS`,
      `${p}_CLAUDE_API_KEY`,
      `${p}_CLAUDE_API_KEYS`,
      `${p}_GROQ_API_KEY`,
      `${p}_GROQ_API_KEYS`,
      `${p}_OPENROUTER_API_KEY`,
      `${p}_OPENROUTER_API_KEYS`,
      `${p}_AI_API_KEY`,
      `${p}_AI_API_KEYS`,
    ];
    for (const v of providerVars) {
      addFromVar(v, upperEnv[v]);
    }

    // Numbered clinic-dedicated keys (1..10)
    for (let i = 1; i <= 10; i++) {
      addFromVar(`${p}_API_KEY_${i}`, upperEnv[`${p}_API_KEY_${i}`]);
      addFromVar(`${p}_GEMINI_API_KEY_${i}`, upperEnv[`${p}_GEMINI_API_KEY_${i}`]);
      addFromVar(`${p}_AI_API_KEY_${i}`, upperEnv[`${p}_AI_API_KEY_${i}`]);
    }

    // 3) Suffixed base vars (<BASE_VAR>__<SAFE_CID>)
    for (const base of [...BASE_SINGLE_VARS, ...BASE_PLURAL_VARS]) {
      const suffixed = `${base}__${p}`;
      addFromVar(suffixed, upperEnv[suffixed]);
    }

    // 4) Any remaining env vars scoped specifically to this prefix/id
    for (const [envKey, envVal] of Object.entries(upperEnv)) {
      if (envKey.endsWith(`__${p}`) || (envKey.startsWith(`${p}_`) && envKey.includes('API_KEY'))) {
        addFromVar(envKey, envVal);
      }
    }
  }

  return slots;
}

export function collectGlobalVercelKeys(
  upperEnv: Record<string, string> = getUpperEnvMap()
): AiKeySlot[] {
  const slots: AiKeySlot[] = [];
  const seen = new Set<string>();

  const addFromVar = (
    varName: string,
    rawVal: string | undefined,
    source: 'environment' | 'pool'
  ) => {
    if (isClinicScopedEnvVarName(varName)) return;
    const keys = splitKeyValues(rawVal);
    keys.forEach((k, idx) => {
      if (seen.has(k)) return;
      seen.add(k);
      slots.push({
        id: `${source}_${varName}_${idx + 1}`,
        varName,
        provider: detectProviderFromKey(k, varName),
        source,
        key: k,
        cooldownUntil: keyCooldowns.get(k) || 0,
      });
    });
  };

  for (const varName of BASE_SINGLE_VARS) {
    addFromVar(varName, upperEnv[varName], 'environment');
  }

  for (const varName of BASE_PLURAL_VARS) {
    addFromVar(varName, upperEnv[varName], 'pool');
  }

  for (const baseVar of BASE_SINGLE_VARS) {
    for (let i = 1; i <= 20; i++) {
      const numberedVar = `${baseVar}_${i}`;
      addFromVar(numberedVar, upperEnv[numberedVar], 'pool');
    }
  }

  return slots;
}

function resolveAuthorizedKeyPool(
  caller: VerifiedCallerContext,
  mode: OperationMode,
  upperEnv: Record<string, string> = getUpperEnvMap()
): { slots: AiKeySlot[]; isolated: boolean } {
  if (!caller.accessGranted) {
    return { slots: [], isolated: caller.hasDedicatedPrefix };
  }

  // Crucial Isolation Rule:
  // If clinic has ai_env_prefix in DB OR any <CLINIC_ID>_API_KEY / __<CLINIC_ID> var in Vercel,
  // strictly limit it to its own dedicated keys — NEVER fall back to global Vercel keys.
  const isolated =
    Boolean(sanitizeEnvId(caller.aiEnvPrefix)) ||
    hasClinicDedicatedEnvVars(caller.clinicId, caller.aiEnvPrefix, upperEnv);

  const rawSlots = isolated
    ? collectClinicDedicatedKeys(caller.clinicId, caller.aiEnvPrefix, upperEnv)
    : collectGlobalVercelKeys(upperEnv);

  const now = Date.now();
  const envSlots = rawSlots.filter((s) => s.source === 'environment');
  const poolSlots = rawSlots.filter((s) => s.source !== 'environment');
  const ordered =
    mode === 'secrets_pool' ? [...poolSlots, ...envSlots] : [...envSlots, ...poolSlots];

  const ready = ordered.filter((s) => s.cooldownUntil <= now);
  const cooling = ordered.filter((s) => s.cooldownUntil > now);
  return { slots: [...ready, ...cooling], isolated };
}

function summarizeProviders(slots: AiKeySlot[]): ProviderCounts {
  return {
    geminiCount: slots.filter((s) => s.provider === 'gemini').length,
    openaiCount: slots.filter((s) => s.provider === 'openai').length,
    anthropicCount: slots.filter((s) => s.provider === 'anthropic').length,
    groqCount: slots.filter((s) => s.provider === 'groq').length,
    openrouterCount: slots.filter((s) => s.provider === 'openrouter').length,
  };
}

// =========================================================================
// 3. Per-Request Supabase Caller Verification & Allowlist Enforcement
// =========================================================================

function getHeaderValue(req: VercelLikeRequest, name: string): string {
  const target = name.toLowerCase();
  const headers = req.headers || {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return String(v[0] || '').trim();
      return String(v || '').trim();
    }
  }
  return '';
}

function extractBearerToken(req: VercelLikeRequest): string {
  const auth = getHeaderValue(req, 'authorization');
  if (!auth) return '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match && match[1] ? match[1].trim() : '';
}

function parseAllowlistSet(raw: string | undefined, lowerCase = true): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[,;\n\r]+/)
      .map((item) => {
        const t = item.trim();
        return lowerCase ? t.toLowerCase() : t;
      })
      .filter(Boolean)
  );
}

function isInAllowlist(
  email: string | null,
  clinicId: string | null,
  upperEnv: Record<string, string>
): boolean {
  const allowedEmails = parseAllowlistSet(upperEnv.AI_ALLOWED_EMAILS, true);
  if (email && allowedEmails.has(email.trim().toLowerCase())) {
    return true;
  }
  const allowedClinicIds = parseAllowlistSet(upperEnv.AI_ALLOWED_CLINIC_IDS, false);
  if (clinicId && allowedClinicIds.has(clinicId.trim())) {
    return true;
  }
  return false;
}

export async function verifyCallerAccess(
  req: VercelLikeRequest,
  bodyClinicId?: string | null
): Promise<VerifiedCallerContext> {
  const upperEnv = getUpperEnvMap();
  const bearerToken = extractBearerToken(req);
  const clinicSessionToken = getHeaderValue(req, 'x-clinic-session');
  const headerClinicId = getHeaderValue(req, 'x-clinic-id');
  const requestedClinicId = (headerClinicId || bodyClinicId || '').trim() || null;

  // Fail closed immediately if no caller identity token is provided
  if (!bearerToken && !clinicSessionToken) {
    return {
      authenticated: false,
      accessGranted: false,
      requiresAuthorization: true,
      isSuperAdmin: false,
      role: null,
      email: null,
      clinicId: requestedClinicId,
      aiEnvAccess: false,
      aiEnvPrefix: null,
      hasDedicatedPrefix: false,
      errorCode: 'UNAUTHENTICATED',
      httpStatus: 401,
    };
  }

  try {
    const reqSupabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: bearerToken
        ? {
            headers: {
              Authorization: `Bearer ${bearerToken}`,
            },
          }
        : undefined,
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data, error } = await reqSupabase.rpc('verify_ai_caller_access', {
      p_session_token: clinicSessionToken || '',
      p_clinic_id: requestedClinicId,
    });

    if (error || !data || typeof data !== 'object') {
      return {
        authenticated: false,
        accessGranted: false,
        requiresAuthorization: true,
        isSuperAdmin: false,
        role: null,
        email: null,
        clinicId: requestedClinicId,
        aiEnvAccess: false,
        aiEnvPrefix: null,
        hasDedicatedPrefix: false,
        errorCode: 'UNAUTHENTICATED',
        httpStatus: 401,
      };
    }

    const payload = data as {
      authenticated?: boolean;
      role?: string | null;
      is_super_admin?: boolean;
      email?: string | null;
      clinic_id?: string | null;
      ai_env_access?: boolean;
      ai_env_prefix?: string | null;
      error?: string | null;
    };

    if (payload.authenticated !== true) {
      const errStr = String(payload.error || 'unauthenticated');
      const isForbiddenRole = errStr === 'forbidden_role';
      return {
        authenticated: false,
        accessGranted: false,
        requiresAuthorization: true,
        isSuperAdmin: false,
        role: payload.role || null,
        email: payload.email || null,
        clinicId: payload.clinic_id || requestedClinicId,
        aiEnvAccess: false,
        aiEnvPrefix: null,
        hasDedicatedPrefix: false,
        errorCode: isForbiddenRole ? 'FORBIDDEN_ROLE' : 'UNAUTHENTICATED',
        httpStatus: isForbiddenRole ? 403 : 401,
      };
    }

    const email = payload.email ? payload.email.trim().toLowerCase() : null;
    const role = payload.role ? String(payload.role).trim().toLowerCase() : 'doctor';
    const clinicId = payload.clinic_id || requestedClinicId || null;
    const isSuperAdmin =
      Boolean(payload.is_super_admin) ||
      role === 'super_admin' ||
      email === SUPER_ADMIN_EMAIL;

    if (role === 'receptionist' || role === 'nurse') {
      return {
        authenticated: false,
        accessGranted: false,
        requiresAuthorization: true,
        isSuperAdmin: false,
        role,
        email,
        clinicId,
        aiEnvAccess: false,
        aiEnvPrefix: null,
        hasDedicatedPrefix: false,
        errorCode: 'FORBIDDEN_ROLE',
        httpStatus: 403,
      };
    }

    const aiEnvPrefix = payload.ai_env_prefix ? String(payload.ai_env_prefix).trim() : null;
    const hasDedicatedPrefix =
      Boolean(sanitizeEnvId(aiEnvPrefix)) ||
      hasClinicDedicatedEnvVars(clinicId, aiEnvPrefix, upperEnv);
    const isSuspended = payload.error === 'clinic_suspended';
    const allowlisted = isInAllowlist(email, clinicId, upperEnv);
    const aiEnvAccess = Boolean(payload.ai_env_access);
    const accessGranted = !isSuspended && (isSuperAdmin || aiEnvAccess || allowlisted);

    return {
      authenticated: true,
      accessGranted,
      requiresAuthorization: !accessGranted,
      isSuperAdmin,
      role,
      email,
      clinicId,
      aiEnvAccess,
      aiEnvPrefix,
      hasDedicatedPrefix,
      errorCode: accessGranted
        ? null
        : isSuspended
          ? 'CLINIC_SUSPENDED'
          : 'AI_ACCESS_RESTRICTED',
      httpStatus: accessGranted ? 200 : 403,
    };
  } catch {
    return {
      authenticated: false,
      accessGranted: false,
      requiresAuthorization: true,
      isSuperAdmin: false,
      role: null,
      email: null,
      clinicId: requestedClinicId,
      aiEnvAccess: false,
      aiEnvPrefix: null,
      hasDedicatedPrefix: false,
      errorCode: 'UNAUTHENTICATED',
      httpStatus: 401,
    };
  }
}

// =========================================================================
// 4. Status Endpoint Handler (Zero Secret Disclosure on Unauth / Denied)
// =========================================================================

export async function handleAiStatusRequest(req: VercelLikeRequest): Promise<{
  status: number;
  payload: AiStatusPayload;
}> {
  let queryClinicId: string | null = null;
  if (req.url) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      queryClinicId = parsed.searchParams.get('clinicId');
    } catch { /* ignore */ }
  }

  const caller = await verifyCallerAccess(req, queryClinicId);
  const runtime: 'vercel' | 'node' = process.env.VERCEL ? 'vercel' : 'node';

  const zeroProviders: ProviderCounts = {
    geminiCount: 0,
    openaiCount: 0,
    anthropicCount: 0,
    groqCount: 0,
    openrouterCount: 0,
  };

  if (!caller.authenticated || !caller.accessGranted) {
    return {
      status: caller.httpStatus,
      payload: {
        hasServerKey: false,
        accessGranted: false,
        authenticated: caller.authenticated,
        requiresAuthorization: true,
        hasDedicatedPrefix: caller.authenticated ? caller.hasDedicatedPrefix : false,
        envKeyActive: false,
        secretsPoolCount: 0,
        poolSize: 0,
        availableKeysCount: 0,
        providers: zeroProviders,
        defaultModel: 'gemini-3.1-flash-lite',
        supportedModels: SUPPORTED_GEMINI_MODELS,
        ready: false,
        hasEnvironmentKey: false,
        totalKeys: 0,
        activeCooldowns: 0,
        runtime,
        fallbackToLocal: true,
        errorCode: caller.errorCode,
      },
    };
  }

  const now = Date.now();
  const upperEnv = getUpperEnvMap();
  const { slots, isolated } = resolveAuthorizedKeyPool(caller, 'auto', upperEnv);
  const envCount = slots.filter((s) => s.source === 'environment').length;
  const poolCount = slots.filter((s) => s.source !== 'environment').length;
  const availableCount = slots.filter((s) => s.cooldownUntil <= now).length;
  const providers = summarizeProviders(slots);

  return {
    status: 200,
    payload: {
      hasServerKey: slots.length > 0,
      accessGranted: true,
      authenticated: true,
      requiresAuthorization: false,
      hasDedicatedPrefix: isolated,
      envKeyActive: envCount > 0 || (isolated && slots.length > 0),
      secretsPoolCount: poolCount,
      poolSize: poolCount,
      availableKeysCount: availableCount,
      providers,
      defaultModel: 'gemini-3.1-flash-lite',
      supportedModels: SUPPORTED_GEMINI_MODELS,
      ready: slots.length > 0,
      hasEnvironmentKey: envCount > 0 || (isolated && slots.length > 0),
      totalKeys: slots.length,
      activeCooldowns: slots.length - availableCount,
      runtime,
      fallbackToLocal: slots.length === 0,
      errorCode: slots.length === 0 ? 'NO_AUTHORIZED_KEY' : null,
    },
  };
}

// =========================================================================
// 5. Multi-Provider Calling (Gemini, OpenAI, Anthropic, Groq, OpenRouter)
// =========================================================================

class ProviderHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function extractStatusCode(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as Record<string, unknown>;
  if (typeof e.status === 'number') return e.status;
  if (typeof e.code === 'number') return e.code;
  const msg = String(e.message || '');
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) return 429;
  if (msg.includes('401') || msg.includes('UNAUTHENTICATED')) return 401;
  if (msg.includes('403') || msg.includes('PERMISSION_DENIED')) return 403;
  if (msg.includes('503') || msg.includes('UNAVAILABLE')) return 503;
  if (msg.includes('400') || msg.includes('API_KEY_INVALID')) return 400;
  return null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createGenAiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

interface ProviderCallResult {
  fullText: string;
  modelUsed: string;
  sources: Array<{ title: string; uri: string; domain?: string }>;
  searchQueries: string[];
}

async function callGeminiProvider(
  slot: AiKeySlot,
  requestedModel: string,
  systemInstruction: string,
  history: Array<{ role: 'user' | 'assistant'; text: string }>,
  userPrompt: string,
  autoFallbackOnQuota: boolean
): Promise<ProviderCallResult> {
  const ai = createGenAiClient(slot.key);
  const validModel =
    requestedModel === 'gemini-4-hydrogen' ? 'gemini-4-hydrogen' : 'gemini-3.1-flash-lite';

  const contents = [
    ...history.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }],
    })),
    { role: 'user', parts: [{ text: userPrompt }] },
  ];

  const buildModelConfig = (targetModel: string, withSearch: boolean): Record<string, unknown> => {
    const cfg: Record<string, unknown> = { systemInstruction };
    if (withSearch) {
      cfg.tools = [{ googleSearch: {} }];
    }
    if (targetModel === 'gemini-4-hydrogen') {
      cfg.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }
    return cfg;
  };

  const modelsToTry = autoFallbackOnQuota
    ? [
        validModel,
        validModel === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen',
      ]
    : [validModel];

  let lastErr: unknown = null;
  for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
    const candidateModel = modelsToTry[mIdx];
    const maxRetries = mIdx === 0 ? 2 : 1;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: candidateModel,
          contents,
          config: buildModelConfig(candidateModel, true),
        });

        const candidate0 = response.candidates?.[0] as
          | {
              groundingMetadata?: {
                groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
                webSearchQueries?: string[];
              };
            }
          | undefined;

        const rawChunks = candidate0?.groundingMetadata?.groundingChunks || [];
        const seenUris = new Set<string>();
        const sources: Array<{ title: string; uri: string; domain?: string }> = [];
        for (const chunk of rawChunks) {
          const uri = chunk?.web?.uri;
          if (!uri || seenUris.has(uri)) continue;
          seenUris.add(uri);
          let domain = '';
          try {
            domain = new URL(uri).hostname.replace(/^www\./, '');
          } catch { /* ignore */ }
          sources.push({
            title: String(chunk?.web?.title || domain || 'مصدر طبي موثوق'),
            uri: String(uri),
            domain,
          });
        }

        const searchQueries = Array.isArray(candidate0?.groundingMetadata?.webSearchQueries)
          ? candidate0.groundingMetadata.webSearchQueries.slice(0, 4).map(String)
          : [];

        return {
          fullText: (response.text || '').trim(),
          modelUsed: candidateModel,
          sources,
          searchQueries,
        };
      } catch (err) {
        lastErr = err;
        const status = extractStatusCode(err);
        const errMsg = err instanceof Error ? err.message : '';
        if (status === 400 && errMsg.toLowerCase().includes('tool')) {
          const responseNoTool = await ai.models.generateContent({
            model: candidateModel,
            contents,
            config: buildModelConfig(candidateModel, false),
          });
          return {
            fullText: (responseNoTool.text || '').trim(),
            modelUsed: candidateModel,
            sources: [],
            searchQueries: [],
          };
        }
        const isTransient = status === 503 || status === 502 || status === 504;
        if (!isTransient) throw err;
        if (attempt + 1 < maxRetries) {
          await sleep(750 * (attempt + 1));
        }
      }
    }
  }

  throw lastErr || new ProviderHttpError(503, 'MODEL_UNAVAILABLE');
}

async function callAnthropicProvider(
  slot: AiKeySlot,
  systemInstruction: string,
  history: Array<{ role: 'user' | 'assistant'; text: string }>,
  userPrompt: string,
  upperEnv: Record<string, string>
): Promise<ProviderCallResult> {
  const model = upperEnv.ANTHROPIC_MODEL || 'claude-3-5-sonnet-latest';
  const messages = [
    ...history.map((m) => ({
      role: m.role,
      content: m.text,
    })),
    { role: 'user' as const, content: userPrompt },
  ];

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': slot.key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 1600,
      system: systemInstruction,
      messages,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new ProviderHttpError(resp.status, errText || `Anthropic HTTP ${resp.status}`);
  }

  const data = (await resp.json()) as {
    content?: Array<{ type?: string; text?: string }>;
    model?: string;
  };
  const text = (data.content || [])
    .filter((c) => c.type === 'text' && c.text)
    .map((c) => c.text)
    .join('\n')
    .trim();

  return {
    fullText: text,
    modelUsed: data.model || model,
    sources: [],
    searchQueries: [],
  };
}

async function callOpenAiCompatibleProvider(
  slot: AiKeySlot,
  systemInstruction: string,
  history: Array<{ role: 'user' | 'assistant'; text: string }>,
  userPrompt: string,
  upperEnv: Record<string, string>
): Promise<ProviderCallResult> {
  let endpoint = 'https://api.openai.com/v1/chat/completions';
  let model = upperEnv.OPENAI_MODEL || 'gpt-4o-mini';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    Authorization: `Bearer ${slot.key}`,
  };

  if (slot.provider === 'groq') {
    endpoint = 'https://api.groq.com/openai/v1/chat/completions';
    model = upperEnv.GROQ_MODEL || 'llama-3.3-70b-versatile';
  } else if (slot.provider === 'openrouter') {
    endpoint = 'https://openrouter.ai/api/v1/chat/completions';
    model = upperEnv.OPENROUTER_MODEL || 'google/gemini-2.0-flash-001';
    headers['HTTP-Referer'] = upperEnv.APP_URL || 'https://3iadati.vercel.app';
    headers['X-Title'] = '3iadati Robot';
  }

  const messages = [
    { role: 'system', content: systemInstruction },
    ...history.map((m) => ({ role: m.role, content: m.text })),
    { role: 'user', content: userPrompt },
  ];

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.3,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new ProviderHttpError(resp.status, errText || `${slot.provider} HTTP ${resp.status}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    model?: string;
  };
  const text = String(data.choices?.[0]?.message?.content || '').trim();

  return {
    fullText: text,
    modelUsed: data.model || model,
    sources: [],
    searchQueries: [],
  };
}

// =========================================================================
// 6. Robot Medical & Clinic Assistant Endpoint
// =========================================================================

export async function handleRobotChat(
  req: VercelLikeRequest,
  body: Record<string, unknown>
): Promise<{
  status: number;
  payload: Record<string, unknown>;
}> {
  const bodyClinicId = typeof body?.clinicId === 'string' ? body.clinicId : null;
  const caller = await verifyCallerAccess(req, bodyClinicId);

  if (!caller.authenticated) {
    return {
      status: caller.httpStatus,
      payload: {
        error: 'يرجى تسجيل الدخول بحساب الطبيب المعتمد لاستخدام المساعد السحابي.',
        errorCode: caller.errorCode || 'UNAUTHENTICATED',
        fallbackToLocal: true,
      },
    };
  }

  if (!caller.accessGranted) {
    return {
      status: 403,
      payload: {
        error: 'الوصول للذكاء السحابي مقيد لهذا الحساب. سيتم استخدام الوضع المحلي المجاني.',
        errorCode: caller.errorCode || 'AI_ACCESS_RESTRICTED',
        fallbackToLocal: true,
      },
    };
  }

  try {
    const {
      message = '',
      history = [],
      model = 'gemini-3.1-flash-lite',
      operationMode = 'auto',
      language = 'ar',
      clinicContext = {},
      patientContext = {},
      allowPatientContext = true,
      allowOrgAdvice = true,
      autoFallbackOnQuota = true,
    } = body || {};

    if (!String(message).trim()) {
      return { status: 400, payload: { error: 'الرسالة فارغة' } };
    }

    const mode: OperationMode =
      operationMode === 'environment' || operationMode === 'secrets_pool'
        ? operationMode
        : 'auto';

    const upperEnv = getUpperEnvMap();
    const { slots, isolated } = resolveAuthorizedKeyPool(caller, mode, upperEnv);

    if (slots.length === 0) {
      return {
        status: 503,
        payload: {
          error: isolated
            ? 'لا يوجد مفتاح مخصّص مضبوط لهذه العيادة في متغيرات Vercel بعد.'
            : 'لا يتوفر مفتاح ذكاء اصطناعي سحابي مضبوط في الخادم حالياً.',
          errorCode: 'NO_AUTHORIZED_KEY',
          fallbackToLocal: true,
        },
      };
    }

    const contextBlocks: string[] = [];
    if (clinicContext && typeof clinicContext === 'object' && Object.keys(clinicContext).length > 0) {
      contextBlocks.push(`معلومات العيادة الحالية: ${JSON.stringify(clinicContext)}`);
    }
    if (
      allowPatientContext &&
      patientContext &&
      typeof patientContext === 'object' &&
      Object.keys(patientContext).length > 0
    ) {
      contextBlocks.push(`سياق المرضى والانتظار: ${JSON.stringify(patientContext)}`);
    }

    const systemInstruction = `أنت الذكاء الاصطناعي الطبي المتخصص التابع لمنصة "عيادتي (3iadati)" — مستشار سريري وعلمي موثوق للطبيب داخل عيادته.
مهامك وقدراتك:
1. في الأسئلة الطبية العامة (الأمراض، التشخيص التفريقي، الجينات والطفرات الوراثية، الأدوية، المواد الفعالة DCI، التداخلات الدوائية، الجرعات والآثار الجانبية، أو الإرشادات السريرية):
   - أجب بصفتك خبيراً طبياً وصيدلانياً وجينياً معتمداً على الأدلة العلمية والمصادر الطبية الموثوقة (مثل PubMed, WHO, FDA, EMA, NIH, MedlinePlus, OMIM, ClinVar, DrugBank).
   - استعن بأداة البحث عند توفرها للتحقق من أحدث المعطيات العلمية والدوائية والجينية وإرفاق مراجع موثوقة.
2. في أسئلة تنظيم العيادة (المرضى، المواعيد السابقة والقادمة، قاعة الانتظار، الكشوفات، الممرض):
   - أجب بدقة انطلاقاً من سجلات العيادة المرفقة فقط دون اختراع أي بيانات.
   - إذا طلب الطبيب فتح قسم أو ملف مريض، أضف في نهاية الرد سطراً:
     ===ACTION===type|target|label
     حيث type هو أحد: open_queue | open_patients | open_messages | open_overview | none
     وعند open_queue ضع target: "past" أو "upcoming" أو "all" أو ""، وعند open_patients ضع اسم المريض.
3. تنسيق الرد الإلزامي:
   - ابدأ مباشرة بـ **الخلاصة الطبية المختصرة** (2 إلى 4 جمل واضحة ومباشرة للطبيب، بالأرقام الغربية 0123456789).
   - ثم اكتب الفاصل ===DETAILS=== على سطر مستقل.
   - بعد الفاصل ===DETAILS=== اكتب **التفاصيل والشرح العلمي** منظماً بعناوين واضحة موجزة:
     • الأساس العلمي / الجيني أو آلية العمل
     • المادة الفعالة (DCI) والتفاعلات أو الاحتياطات الدوائية
     • الملاحظات السريرية والمرجع الطبي
   - اللغة الأساسية: ${language === 'fr' ? 'الفرنسية' : language === 'en' ? 'الإنجليزية' : 'العربية الطبية الواضحة مع المصطلحات العلمية والمواد الفعالة باللاتينية عند الحاجة'}.
${allowOrgAdvice ? '- عند الحديث عن شؤون العيادة يمكنك تقديم توصية تنظيمية لطيفة ومختصرة.' : ''}`;

    const recentHistory: Array<{ role: 'user' | 'assistant'; text: string }> = Array.isArray(history)
      ? history.slice(-8).map((m: { role?: string; text?: string }) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          text: String(m.text || ''),
        }))
      : [];

    const userPrompt =
      contextBlocks.length > 0
        ? `${contextBlocks.join('\n')}\n\nسؤال الطبيب: ${String(message)}`
        : String(message);

    const maxAttempts = autoFallbackOnQuota ? slots.length : 1;
    let callResult: ProviderCallResult | null = null;
    let lastError: unknown = null;

    for (let i = 0; i < maxAttempts; i++) {
      const slot = slots[i];
      try {
        if (slot.provider === 'gemini') {
          callResult = await callGeminiProvider(
            slot,
            String(model),
            systemInstruction,
            recentHistory,
            userPrompt,
            Boolean(autoFallbackOnQuota)
          );
        } else if (slot.provider === 'anthropic') {
          callResult = await callAnthropicProvider(
            slot,
            systemInstruction,
            recentHistory,
            userPrompt,
            upperEnv
          );
        } else {
          callResult = await callOpenAiCompatibleProvider(
            slot,
            systemInstruction,
            recentHistory,
            userPrompt,
            upperEnv
          );
        }
        break;
      } catch (err) {
        lastError = err;
        const status = extractStatusCode(err);
        if (status === 429 || status === 401 || status === 403) {
          keyCooldowns.set(slot.key, Date.now() + COOLDOWN_MS);
          if (autoFallbackOnQuota && i + 1 < maxAttempts) {
            continue;
          }
        } else if ((status === 503 || status === 502 || status === 504) && i + 1 < maxAttempts) {
          continue;
        }
        if (i + 1 >= maxAttempts) {
          break;
        }
      }
    }

    if (!callResult) {
      const status = extractStatusCode(lastError) || 503;
      return {
        status,
        payload: {
          error:
            status === 429
              ? 'تم استهلاك الحصة المؤقتة للمفاتيح المصرح بها. سيتم التبديل للوضع المحلي المجاني.'
              : 'تعذر إتمام الاتصال بمزوّد الذكاء السحابي حالياً. سيتم التبديل للوضع المحلي المجاني.',
          errorCode: 'AI_POOL_EXHAUSTED',
          fallbackToLocal: true,
        },
      };
    }

    let fullText = callResult.fullText || 'تحت أمرك دكتور، لم أتمكن من صياغة إجابة كاملة لهذا الاستفسار.';

    // Parse optional ===ACTION=== line
    let actionType = 'none';
    let actionTarget = '';
    let actionLabel = '';
    const actionMatch = fullText.match(/===ACTION===\s*([^\n\r]+)/);
    if (actionMatch) {
      const parts = actionMatch[1].split('|').map((s) => s.trim());
      if (parts[0] && parts[0] !== 'none') {
        actionType = parts[0];
        actionTarget = parts[1] || '';
        actionLabel = parts[2] || 'فتح القسم';
      }
      fullText = fullText.replace(/===ACTION===[^\n\r]*/g, '').trim();
    }

    // Split concise reply vs scientific details
    let reply = fullText;
    let details = '';
    const detailsSplit = fullText.split(/===DETAILS===/i);
    if (detailsSplit.length > 1) {
      reply = detailsSplit[0].trim();
      details = detailsSplit.slice(1).join('\n').trim();
    } else if (fullText.length > 360) {
      const paragraphs = fullText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
      if (paragraphs.length > 1) {
        reply = paragraphs[0];
        details = paragraphs.slice(1).join('\n\n');
      }
    }

    const suggestedActions =
      actionType !== 'none' && actionLabel
        ? [{ type: actionType, target: actionTarget, label: actionLabel }]
        : [];

    return {
      status: 200,
      payload: {
        reply: reply || 'تم إعداد الإجابة الطبية لك دكتور.',
        details: details || null,
        sources: callResult.sources,
        searchQueries: callResult.searchQueries,
        actionType,
        actionTarget,
        actionLabel,
        suggestedActions,
        robotState: 'attention',
        robotAction: callResult.sources.length > 0 ? 'scan' : 'nod',
        modelUsed: callResult.modelUsed,
        fallbackToLocal: false,
      },
    };
  } catch (err) {
    const status = extractStatusCode(err) || 500;
    return {
      status,
      payload: {
        error: err instanceof Error ? err.message : 'تعذر الاتصال بخادم الذكاء الاصطناعي',
        errorCode: 'AI_CALL_FAILED',
        fallbackToLocal: true,
      },
    };
  }
}

// =========================================================================
// 7. Protected TTS & Transcription Endpoints (Same Caller & Pool Isolation)
// =========================================================================

export async function handleRobotTts(
  req: VercelLikeRequest,
  body: Record<string, unknown>
): Promise<{
  status: number;
  payload: Record<string, unknown>;
}> {
  const bodyClinicId = typeof body?.clinicId === 'string' ? body.clinicId : null;
  const caller = await verifyCallerAccess(req, bodyClinicId);
  if (!caller.authenticated || !caller.accessGranted) {
    return {
      status: caller.httpStatus,
      payload: {
        error: 'غير مصرح بالوصول لخدمة الصوت السحابية.',
        errorCode: caller.errorCode || 'AI_ACCESS_RESTRICTED',
        fallbackToLocal: true,
      },
    };
  }

  try {
    const { text = '', voiceName = 'Kore', operationMode = 'auto' } = body || {};
    const cleanText = String(text).trim();
    if (!cleanText) {
      return { status: 400, payload: { error: 'النص فارغ' } };
    }

    const mode: OperationMode =
      operationMode === 'environment' || operationMode === 'secrets_pool'
        ? operationMode
        : 'auto';

    const { slots } = resolveAuthorizedKeyPool(caller, mode);
    const geminiSlots = slots.filter((s) => s.provider === 'gemini');
    if (geminiSlots.length === 0) {
      return {
        status: 503,
        payload: { error: 'لا يتوفر مفتاح Gemini للصوت لهذه العيادة.', fallbackToLocal: true },
      };
    }

    let lastErr: unknown = null;
    for (const slot of geminiSlots) {
      try {
        const ai = createGenAiClient(slot.key);
        const response = await ai.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: cleanText,
                  speechMetadata: {
                    style: 'Warm, clear, reassuring medical clinic assistant',
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voiceName === 'Puck' ? 'Puck' : 'Kore',
                },
              },
            },
          },
        });
        const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (base64Audio) {
          return {
            status: 200,
            payload: { audioBase64: base64Audio, mimeType: 'audio/wav' },
          };
        }
      } catch (err) {
        lastErr = err;
        const status = extractStatusCode(err);
        if (status === 429 || status === 401 || status === 403) {
          keyCooldowns.set(slot.key, Date.now() + COOLDOWN_MS);
        }
      }
    }

    return {
      status: 502,
      payload: {
        error: lastErr instanceof Error ? lastErr.message : 'لم يرجع النموذج ملفاً صوتياً',
        fallbackToLocal: true,
      },
    };
  } catch (err) {
    return {
      status: 500,
      payload: { error: err instanceof Error ? err.message : 'فشل توليد الصوت', fallbackToLocal: true },
    };
  }
}

export async function handleRobotTranscribe(
  req: VercelLikeRequest,
  body: Record<string, unknown>
): Promise<{
  status: number;
  payload: Record<string, unknown>;
}> {
  const bodyClinicId = typeof body?.clinicId === 'string' ? body.clinicId : null;
  const caller = await verifyCallerAccess(req, bodyClinicId);
  if (!caller.authenticated || !caller.accessGranted) {
    return {
      status: caller.httpStatus,
      payload: {
        error: 'غير مصرح بالوصول لتفريغ الصوت السحابي.',
        errorCode: caller.errorCode || 'AI_ACCESS_RESTRICTED',
        fallbackToLocal: true,
      },
    };
  }

  try {
    const { audioBase64 = '', mimeType = 'audio/webm', operationMode = 'auto' } = body || {};
    if (!audioBase64) {
      return { status: 400, payload: { error: 'البيانات الصوتية غير متوفرة' } };
    }

    const mode: OperationMode =
      operationMode === 'environment' || operationMode === 'secrets_pool'
        ? operationMode
        : 'auto';

    const { slots } = resolveAuthorizedKeyPool(caller, mode);
    const geminiSlots = slots.filter((s) => s.provider === 'gemini');
    if (geminiSlots.length === 0) {
      return {
        status: 503,
        payload: { error: 'لا يتوفر مفتاح Gemini للتفريغ الصوتي.', fallbackToLocal: true },
      };
    }

    let lastErr: unknown = null;
    for (const slot of geminiSlots) {
      try {
        const ai = createGenAiClient(slot.key);
        const response = await ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: String(mimeType),
                  data: String(audioBase64),
                },
              },
              {
                text: 'Transcribe this medical clinic voice message accurately in its spoken language (Arabic, French, or English). Return only the transcribed text without quotes.',
              },
            ],
          },
        });
        return {
          status: 200,
          payload: { text: (response.text || '').trim() },
        };
      } catch (err) {
        lastErr = err;
        const status = extractStatusCode(err);
        if (status === 429 || status === 401 || status === 403) {
          keyCooldowns.set(slot.key, Date.now() + COOLDOWN_MS);
        }
      }
    }

    return {
      status: 500,
      payload: {
        error: lastErr instanceof Error ? lastErr.message : 'تعذر تفريغ الصوت',
        fallbackToLocal: true,
      },
    };
  } catch (err) {
    return {
      status: 500,
      payload: { error: err instanceof Error ? err.message : 'تعذر تفريغ الصوت', fallbackToLocal: true },
    };
  }
}

// =========================================================================
// 8. Origin-Safe CORS & HTTP Body Helpers
// =========================================================================

function isAllowedOrigin(origin: string, req?: VercelLikeRequest): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return true;
    }
    if (parsed.hostname.endsWith('.vercel.app') || parsed.hostname.endsWith('.run.app')) {
      return true;
    }
    const hostHeader = req ? getHeaderValue(req, 'x-forwarded-host') || getHeaderValue(req, 'host') : '';
    if (hostHeader && parsed.host === hostHeader) {
      return true;
    }
    const appUrl = process.env.APP_URL;
    if (appUrl) {
      try {
        if (new URL(appUrl).origin === origin) return true;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return false;
}

export function applyCorsHeaders(res: ServerResponse, req?: VercelLikeRequest): void {
  const origin = req ? getHeaderValue(req, 'origin') : '';
  if (origin && isAllowedOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-clinic-session, x-clinic-id, Cache-Control'
  );
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
}

export async function readJsonBody(req: VercelLikeRequest): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (Buffer.isBuffer(req.body)) {
    try {
      return JSON.parse(req.body.toString('utf8')) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

export function sendJson(
  res: VercelLikeResponse,
  statusCode: number,
  data: unknown,
  req?: VercelLikeRequest
): void {
  applyCorsHeaders(res, req);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}
