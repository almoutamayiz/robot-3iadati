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

export function getUpperEnvMap(): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(process.env);
  for (const [k, v] of entries) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (upper && k !== upper && v.trim()) {
      out[upper] = v;
    }
  }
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
  return false;
}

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
  ]);

  for (const base of [...BASE_SINGLE_VARS, ...BASE_PLURAL_VARS]) {
    candidateVarNames.add(`${base}__${safeCid}`);
  }

  for (const envKey of Object.keys(upperEnv)) {
    if (candidateVarNames.has(envKey)) return true;
    if (envKey.endsWith(`__${safeCid}`)) return true;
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
    if (safePrefix && p === safePrefix && upperEnv[p]) {
      addFromVar(p, upperEnv[p]);
    }
    addFromVar(`${p}_API_KEY`, upperEnv[`${p}_API_KEY`]);
    addFromVar(`${p}_API_KEYS`, upperEnv[`${p}_API_KEYS`]);
    for (const base of [...BASE_SINGLE_VARS, ...BASE_PLURAL_VARS]) {
      const suffixed = `${base}__${p}`;
      addFromVar(suffixed, upperEnv[suffixed]);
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
  if (email && allowedEmails.has(email.trim().toLowerCase())) return true;
  const allowedClinicIds = parseAllowlistSet(upperEnv.AI_ALLOWED_CLINIC_IDS, false);
  if (clinicId && allowedClinicIds.has(clinicId.trim())) return true;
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
        ? { headers: { Authorization: `Bearer ${bearerToken}` } }
        : undefined,
      auth: { persistSession: false, autoRefreshToken: false },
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

    const globalSlots = collectGlobalVercelKeys(upperEnv);
    const dedicatedSlots = collectClinicDedicatedKeys(clinicId, aiEnvPrefix, upperEnv);
    const hasAnyServerKey = globalSlots.length > 0 || dedicatedSlots.length > 0;

    const accessGranted = !isSuspended && (hasAnyServerKey || isSuperAdmin || aiEnvAccess || allowlisted);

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
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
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
    if (withSearch) cfg.tools = [{ googleSearch: {} }];
    if (targetModel === 'gemini-4-hydrogen') {
      cfg.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }
    return cfg;
  };

  const modelsToTry = autoFallbackOnQuota
    ? [validModel, validModel === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen']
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
        if (attempt + 1 < maxRetries) await sleep(750 * (attempt + 1));
      }
    }
  }

  throw lastErr || new ProviderHttpError(503, 'MODEL_UNAVAILABLE');
}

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

    const systemInstruction = `أنت الذكاء الاصطناعي الطبي المتخصص التابع لمنصة "عيادتي (3iadati)" — مستشار سريري وعلمي موثوق للطبيب داخل عيادته.`;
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
        }
        break;
      } catch (err) {
        lastError = err;
        const status = extractStatusCode(err);
        if (status === 429 || status === 401 || status === 403) {
          keyCooldowns.set(slot.key, Date.now() + COOLDOWN_MS);
          if (autoFallbackOnQuota && i + 1 < maxAttempts) continue;
        } else if ((status === 503 || status === 502 || status === 504) && i + 1 < maxAttempts) {
          continue;
        }
        if (i + 1 >= maxAttempts) break;
      }
    }

    if (!callResult) {
      const status = extractStatusCode(lastError) || 503;
      return {
        status,
        payload: {
          error: 'تعذر إتمام الاتصال بمزوّد الذكاء السحابي حالياً. سيتم التبديل للوضع المحلي المجاني.',
          errorCode: 'AI_POOL_EXHAUSTED',
          fallbackToLocal: true,
        },
      };
    }

    const fullText = callResult.fullText || 'تحت أمرك دكتور، تم استلام طلبك.';
    let reply = fullText;
    let details = '';
    const detailsSplit = fullText.split(/===DETAILS===/i);
    if (detailsSplit.length > 1) {
      reply = detailsSplit[0].trim();
      details = detailsSplit.slice(1).join('\n').trim();
    }

    return {
      status: 200,
      payload: {
        reply,
        details: details || null,
        sources: callResult.sources,
        searchQueries: callResult.searchQueries,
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

export function applyCorsHeaders(res: ServerResponse, req?: VercelLikeRequest): void {
  const origin = req ? getHeaderValue(req, 'origin') : '';
  if (origin) {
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
