import {
  CATALOG_DEFAULT_CONTEXT_WINDOW, CATALOG_DEFAULT_MAX_TOKENS, ErrorCodes, MIXAI_INFERENCE_BASE_URL,
  type IagentLoginResult, type IagentStatus, type IagentUpdate, type MixaiLoginError,
  type ModelInfo, type ProviderPublic,
} from "@pi-desktop/shared";
import type { IagentIntegration } from "../iagent/integration.ts";
import { createMixaiAccount } from "./account.ts";
import { createMixaiClient, type HostCall, MixaiError, mixaiScope, object } from "./client.ts";
import { createMixaiTokens } from "./tokens.ts";

const refreshInterval = 60_000;
const chatGroups = ["oai", "ccmax", "gemini", "claude pro", "kiro", "oai-pro"] as const;
type ChatGroup = typeof chatGroups[number] | "";
const inferenceModelsPath = new URL(`${MIXAI_INFERENCE_BASE_URL}/models`).pathname;
const nonChat = /(?:embed(?:ding)?|rerank|moderation|whisper|transcri|\btts\b|\bspeech\b|gpt[-_. ]?image|dall[-_. ]?e|imagen|midjourney|grok[-_. ]?imagine|\bsora\b|\bveo\b)/i;

type Snapshot = { group: ChatGroup; provider: ProviderPublic; choices: ModelInfo[]; syncedAt: number; key: string };

function project(data: unknown, userId: number, group: ChatGroup, key: string, now: number): Snapshot {
  if (!Array.isArray(data)) throw new MixaiError("protocol");
  const id = `${mixaiScope}:${userId}:${encodeURIComponent(group || "default")}`;
  const ids = new Set<string>();
  for (const value of data) {
    const row = object(value);
    if (typeof row.id !== "string" || !row.id.trim() || row.id.length > 300) throw new MixaiError("protocol");
    const endpoints = row.supported_endpoint_types;
    if (Array.isArray(endpoints) && endpoints.length && !endpoints.includes("openai")) continue;
    if (!nonChat.test(row.id)) ids.add(row.id);
  }
  const date = new Date(now).toISOString();
  const choices: ModelInfo[] = [...ids].map((modelId) => ({
    modelId, displayName: modelId, providerId: id, capabilities: ["text"], source: "discovered",
    contextWindow: CATALOG_DEFAULT_CONTEXT_WINDOW, maxTokens: CATALOG_DEFAULT_MAX_TOKENS, discoveryState: "published",
  }));
  const provider: ProviderPublic = {
    id, name: group ? `MixAI · ${group}` : "MixAI", type: "openai_compatible", vendorKey: "custom", authKind: "api_key",
    apiStyle: "chat_completions", protocol: "chat_completions", baseUrl: MIXAI_INFERENCE_BASE_URL,
    managedBy: "iagent", hasSecret: true, enabled: true, createdAt: date, updatedAt: date,
    supportsReasoning: false, supportedThinkingLevels: [],
    models: choices.map(({ modelId }) => ({
      id: modelId, thinkingLevels: [], defaultThinkingLevel: null,
      contextWindow: CATALOG_DEFAULT_CONTEXT_WINDOW, contextWindowSource: "catalog",
      maxTokens: CATALOG_DEFAULT_MAX_TOKENS, maxTokensSource: "catalog",
    })),
  };
  return { group, provider, choices, syncedAt: now, key };
}

function loginError(error: unknown, confirming = false): MixaiLoginError {
  if (!(error instanceof MixaiError)) return "protocol";
  if (error.kind === "network" || error.status === 429) return "network";
  if (error.kind === "challenge") return "challenge";
  if (error.kind === "rejected") return confirming ? "verification" : "credentials";
  return "protocol";
}

function unavailable() {
  return Object.assign(new Error("This relay model is unavailable. Select an active model."), {
    errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
  });
}

export function createMixaiIntegration(options: {
  call: HostCall;
  fetchImpl?: typeof fetch;
  language?: () => string;
  now?: () => number;
  onChange?: (update: IagentUpdate) => void;
  onBackgroundError?: (area: "groups" | "token" | "catalog" | "logout", status?: number) => void;
}): IagentIntegration {
  const now = options.now ?? Date.now;
  const request = createMixaiClient(options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init)), options.language ?? (() => "en"));
  const account = createMixaiAccount(options.call, request, now);
  const token = createMixaiTokens(account, options.call, now);
  let queue: Promise<unknown> = Promise.resolve();
  const snapshots = new Map<string, Snapshot>();
  const failedGroups = new Set<ChatGroup>();
  let attemptedAt = -Infinity;
  let groupsFailed = false;
  let catalogVersion = "";
  let pendingRefresh: Promise<IagentStatus> | undefined;

  function exclusive<T>(fn: () => Promise<T>) {
    const result = queue.then(fn);
    queue = result.catch(() => undefined);
    return result;
  }

  async function status(): Promise<IagentStatus> {
    const { user, expired } = await account.status();
    if (expired) snapshots.clear();
    const syncedGroups = [...snapshots.values()];
    const syncFailed = groupsFailed || failedGroups.size > 0;
    const hasModels = syncedGroups.some(({ choices }) => choices.length > 0);
    return {
      account: user,
      sync: expired ? "expired" : syncFailed ? "stale" : hasModels ? "ready" : syncedGroups.length ? "empty" : "idle",
      syncedAt: syncedGroups.length ? Math.max(...syncedGroups.map(({ syncedAt }) => syncedAt)) : undefined,
      groups: syncedGroups.map(({ group, provider, choices }) => ({ id: provider.id, name: group || provider.name, models: choices.length })),
    };
  }

  async function publish() {
    const current = await status();
    const version = JSON.stringify([...snapshots.values()].map(({ provider, choices }) => [provider.id, choices.map(({ modelId }) => modelId)]));
    const catalogChanged = version !== catalogVersion;
    catalogVersion = version;
    options.onChange?.({ status: current, catalogChanged });
    return current;
  }

  async function authorizedGroups(): Promise<ChatGroup[] | undefined> {
    try {
      const available = object(await account.authenticated("/api/user/self/groups"));
      const groups = chatGroups.filter((group) => Object.hasOwn(available, group));
      const selected: ChatGroup[] = groups.length ? groups : [""];
      groupsFailed = false;
      for (const [id, snapshot] of snapshots) {
        if (!selected.includes(snapshot.group)) snapshots.delete(id);
      }
      for (const group of failedGroups) {
        if (!selected.includes(group)) failedGroups.delete(group);
      }
      return selected;
    } catch (error) {
      snapshots.clear();
      groupsFailed = true;
      options.onBackgroundError?.("groups", error instanceof MixaiError ? error.status : undefined);
      return undefined;
    }
  }

  async function syncGroup(userId: number, group: ChatGroup, allowCreate: boolean) {
    let area: "token" | "catalog" = "token";
    try {
      const key = await token(userId, group, allowCreate);
      area = "catalog";
      const result = await request(inferenceModelsPath, { access: key, relay: true });
      const snapshot = project(result.data, userId, group, key, now());
      snapshots.set(snapshot.provider.id, snapshot);
      failedGroups.delete(group);
    } catch (error) {
      for (const [id, snapshot] of snapshots) {
        if (snapshot.group === group) snapshots.delete(id);
      }
      failedGroups.add(group);
      options.onBackgroundError?.(area, error instanceof MixaiError ? error.status : undefined);
    }
  }

  async function sync(force: boolean) {
    const { user, expired } = await account.status();
    if (!user || expired || !force && now() - attemptedAt < refreshInterval) return status();
    attemptedAt = now();
    const groups = await authorizedGroups();
    for (const group of groups ?? []) {
      await syncGroup(user.id, group, true);
      if ((await account.status()).expired) break;
    }
    return publish();
  }

  function clearCatalog() {
    snapshots.clear();
    failedGroups.clear();
    groupsFailed = false;
    attemptedAt = -Infinity;
  }

  function catalog() {
    return [...snapshots.values()].sort((left, right) => chatGroups.indexOf(left.group as typeof chatGroups[number]) - chatGroups.indexOf(right.group as typeof chatGroups[number]));
  }

  function refresh(force = false) {
    if (pendingRefresh) return pendingRefresh;
    pendingRefresh = exclusive(() => sync(force)).finally(() => { pendingRefresh = undefined; });
    return pendingRefresh;
  }

  return {
    status: () => exclusive(status),
    refresh,
    async reapplyMetadata() { /* MixAI publishes its own model IDs through the relay API. */ },
    login: (input): Promise<IagentLoginResult> => exclusive(async () => {
      let challengeId: string | undefined;
      try { challengeId = await account.login(input?.email, input?.password); }
      catch (error) { return { requiresTwoFactor: false, status: { ...await status(), loginError: loginError(error) } }; }
      if (challengeId) return { requiresTwoFactor: true, challengeId };
      clearCatalog();
      return { requiresTwoFactor: false, status: await sync(true) };
    }),
    confirm: (input) => exclusive(async () => {
      try { await account.confirm(input?.challengeId, input?.code); }
      catch (error) { return { ...await status(), loginError: loginError(error, true) }; }
      clearCatalog();
      return sync(true);
    }),
    logout: () => exclusive(async () => {
      const previous = await account.logout();
      clearCatalog();
      if (previous) void request("/api/user/auth/logout", { method: "POST", access: previous.access, refresh: previous })
        .catch(() => options.onBackgroundError?.("logout"));
      return publish();
    }),
    providers: () => catalog().filter(({ choices }) => choices.length > 0).map(({ provider }) => provider),
    modelChoices: (id) => snapshots.get(id)?.choices ?? [],
    resolveChat: (id, modelId) => exclusive(async () => {
      const previous = snapshots.get(id);
      const { user, expired } = await account.status();
      if (!previous || !user || expired) throw unavailable();
      const groups = await authorizedGroups();
      if (groups?.includes(previous.group)) await syncGroup(user.id, previous.group, false);
      await publish();
      const snapshot = snapshots.get(id);
      if (!snapshot?.choices.some((choice) => choice.modelId === modelId)) throw unavailable();
      return { provider: snapshot.provider, modelId, value: snapshot.key };
    }),
    async imageEndpoint() { return undefined; },
    async setImageModel() { throw unavailable(); },
  };
}
