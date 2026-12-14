import type { ModelCatalog, ModelInfo, UpstreamDescriptor } from '@kortix/llm-gateway';

const DEFAULT_CATALOG_TIMEOUT_MS = 1_500;

/**
 * Optional local/alternate AICodeWith-compatible upstream.
 *
 * Some networks cannot reach the public AICodeWith host directly. Magpie exposes
 * the same OpenAI/Anthropic wire APIs locally, so route only AICodeWith
 * candidates through it while leaving every other provider untouched.
 */
export function aicodewithAliasBaseUrl(
  raw = process.env.LLM_GATEWAY_AICODEWITH_BASE_URL,
): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    return null;
  }
  url.search = '';
  url.hash = '';
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path.endsWith('/v1') ? path : `${path}/v1`}`;
}

export function routeAicodewithThroughAlias(
  candidates: UpstreamDescriptor[],
  aliasBaseUrl: string,
): UpstreamDescriptor[] {
  return candidates.map((candidate) => {
    if (candidate.provider !== 'aicodewith') return candidate;
    const resolvedModel = candidate.resolvedModel?.trim();
    return {
      ...candidate,
      baseUrl: aliasBaseUrl,
      resolvedModel:
        resolvedModel && !resolvedModel.includes('/')
          ? `aicodewith/${resolvedModel}`
          : candidate.resolvedModel,
    };
  });
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string');
  return out.length > 0 ? out : undefined;
}

/**
 * Convert Magpie's OpenAI-shaped `/v1/models` answer to the gateway's keyed
 * picker catalog. Only AICodeWith entries are safe to serve through this
 * fallback: other Magpie provider ids have different upstream credentials and
 * must keep coming from the API's project-aware catalog.
 */
export function aicodewithCatalogFromMagpie(body: unknown): ModelCatalog {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    throw new Error('Magpie /v1/models response has no data array');
  }

  const models: ModelCatalog = {};
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id.startsWith('aicodewith/') || id.length === 'aicodewith/'.length) continue;

    const modalities = row.modalities as { input?: unknown; output?: unknown } | undefined;
    const inputModalities = stringArray(modalities?.input);
    const outputModalities = stringArray(modalities?.output);
    const limit = {
      context: positiveNumber(row.context_length) ?? positiveNumber(row.context_window),
      input: positiveNumber(row.max_input_tokens),
      output: positiveNumber(row.max_output_tokens),
    };
    const finiteLimit = Object.fromEntries(
      Object.entries(limit).filter((entry): entry is [string, number] => entry[1] !== undefined),
    ) as ModelInfo['limit'];

    models[id] = {
      name:
        (typeof row.display_name === 'string' && row.display_name.trim()) ||
        (typeof row.name === 'string' && row.name.trim()) ||
        id.slice('aicodewith/'.length),
      provider: 'aicodewith',
      ...(typeof row.reasoning === 'boolean' ? { reasoning: row.reasoning } : {}),
      tool_call: Array.isArray(row.native_endpoints)
        ? row.native_endpoints.includes('/v1/chat/completions')
        : true,
      ...(inputModalities ? { attachment: inputModalities.includes('image') } : {}),
      ...(inputModalities || outputModalities
        ? {
            modalities: {
              ...(inputModalities ? { input: inputModalities } : {}),
              ...(outputModalities ? { output: outputModalities } : {}),
            },
          }
        : {}),
      ...(finiteLimit && Object.keys(finiteLimit).length > 0 ? { limit: finiteLimit } : {}),
      enabled: true,
      available: true,
    };
  }

  if (Object.keys(models).length === 0) {
    throw new Error('Magpie /v1/models returned no AICodeWith models');
  }
  return models;
}

export async function loadAicodewithCatalogFromMagpie(
  aliasBaseUrl: string,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = fetch,
  timeoutMs = DEFAULT_CATALOG_TIMEOUT_MS,
): Promise<ModelCatalog> {
  const url = new URL(aliasBaseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  const response = await fetchImpl(url.toString(), {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Magpie /v1/models returned HTTP ${response.status}`);
  }
  return aicodewithCatalogFromMagpie(await response.json());
}

/**
 * Prefer the API's project-aware catalog, but do not let its AICodeWith
 * discovery wait hold the picker hostage. The local fetch starts immediately;
 * it is only selected when the API misses the deadline or fails.
 */
export async function resolveModelCatalogWithFallback(
  primary: () => Promise<ModelCatalog>,
  fallback: () => Promise<ModelCatalog>,
  timeoutMs = DEFAULT_CATALOG_TIMEOUT_MS,
  shouldFallbackOnError: (error: unknown) => boolean = () => true,
): Promise<{ models: ModelCatalog; source: 'api' | 'local' }> {
  let fallbackError: unknown;
  const fallbackResult = fallback().catch((error) => {
    fallbackError = error;
    return null;
  });
  const primaryResult = primary().then(
    (models) => ({ ok: true as const, models }),
    (error) => ({ ok: false as const, error }),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), timeoutMs);
    timer.unref?.();
  });
  const winner = await Promise.race([primaryResult, deadline]);
  if (timer) clearTimeout(timer);
  if (winner !== 'deadline' && winner.ok) {
    return { models: winner.models, source: 'api' };
  }
  if (winner !== 'deadline' && !winner.ok && !shouldFallbackOnError(winner.error)) {
    throw winner.error;
  }

  const local = await fallbackResult;
  if (local && Object.keys(local).length > 0) {
    return { models: local, source: 'local' };
  }
  if (winner !== 'deadline' && !winner.ok) throw winner.error;

  const settled = await primaryResult;
  if (settled.ok) return { models: settled.models, source: 'api' };
  throw fallbackError ?? settled.error;
}
