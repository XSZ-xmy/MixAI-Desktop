import { randomUUID } from "node:crypto";
import { headerToken, type HostCall, type JsonObject, type MixaiClient, MixaiError, mixaiScope, object, positiveId } from "./client.ts";

const sessionRef = `${mixaiScope}:session:v1`;

type Identity = { id: number; email: string };
type Session = { user: Identity; sid: string; access: string; cookie: string; expiresAt: number };

function identity(input: unknown): Identity {
  const { id, username, email } = object(input);
  const label = typeof username === "string" && username.trim() ? username : email;
  if (!positiveId(id) || typeof label !== "string" || !label.trim() || label.length > 320) throw new MixaiError("protocol");
  return { id, email: label };
}

function sessionFrom(data: unknown, headers: Headers): Session {
  const bundle = object(data);
  const user = identity(bundle.user);
  const sid = object(bundle.session).sid;
  const access = bundle.access_token;
  const cookie = headers.getSetCookie().map((line) => /^new_api_refresh=([^;]+)/.exec(line)?.[1]).find(headerToken);
  if (!headerToken(sid) || !headerToken(access) || !cookie || bundle.token_type !== "Bearer" ||
      !positiveId(bundle.access_expires_at)) throw new MixaiError("protocol");
  return { user, sid, access, cookie, expiresAt: bundle.access_expires_at * 1000 };
}

function storedSession(raw: string): Session {
  const { user, sid, access, cookie, expiresAt } = object(JSON.parse(raw));
  if (!headerToken(sid) || !headerToken(access) || !headerToken(cookie) || !positiveId(expiresAt)) {
    throw new MixaiError("protocol");
  }
  return { user: identity(user), sid, access, cookie, expiresAt };
}

export function createMixaiAccount(call: HostCall, request: MixaiClient, now: () => number) {
  let session: Session | undefined;
  let loaded = false;
  let expired = false;
  let challenge: { id: string; token: string; expiresAt: number } | undefined;

  async function load() {
    if (loaded) return;
    const { value } = await call<{ value?: string }>("secrets.getForRuntime", { secretRef: sessionRef });
    if (value) session = storedSession(value);
    loaded = true;
  }

  async function save(next: Session) {
    await call("secrets.set", { secretRef: sessionRef, value: JSON.stringify(next) });
    session = next;
    loaded = true;
    expired = false;
  }

  async function confirmSession(data: unknown, headers: Headers) {
    const pending = sessionFrom(data, headers);
    const verified = identity((await request("/api/user/self", { access: pending.access })).data);
    if (pending.user.id !== verified.id || pending.expiresAt <= now()) throw new MixaiError("protocol");
    await save({ ...pending, user: verified });
    challenge = undefined;
  }

  async function rotate(current: Session) {
    try {
      const result = await request("/api/user/auth/refresh", { method: "POST", refresh: current });
      const next = sessionFrom(result.data, result.headers);
      if (next.sid !== current.sid || next.user.id !== current.user.id || next.expiresAt <= now()) {
        throw new MixaiError("expired");
      }
      await save(next);
      return next;
    } catch (error) {
      if (error instanceof MixaiError && (error.kind === "expired" || [401, 403].includes(error.status ?? 0))) {
        expired = true;
      }
      throw error;
    }
  }

  return {
    async status() { await load(); return { user: session?.user, expired }; },
    async login(username: unknown, password: unknown) {
      await load();
      if (session && !expired) throw new MixaiError("protocol");
      challenge = undefined;
      if (typeof username !== "string" || !username.trim() || username.length > 320 ||
          typeof password !== "string" || !password || password.length > 4096) throw new MixaiError("rejected");
      const result = await request("/api/user/login", { method: "POST", body: { username: username.trim(), password } });
      const data = object(result.data);
      if (data.require_verification === true) {
        if (!headerToken(data.flow_token) || !positiveId(data.expires_at) || data.expires_at * 1000 <= now()) {
          throw new MixaiError("challenge");
        }
        const id = randomUUID();
        challenge = { id, token: data.flow_token, expiresAt: data.expires_at * 1000 };
        return id;
      }
      await confirmSession(data, result.headers);
      return undefined;
    },
    async confirm(id: unknown, code: unknown) {
      if (!challenge || challenge.id !== id || challenge.expiresAt <= now()) throw new MixaiError("challenge");
      if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) throw new MixaiError("rejected");
      const result = await request("/api/user/login/verify", { method: "POST", body: { flow_token: challenge.token, code: code.trim() } });
      await confirmSession(result.data, result.headers);
    },
    async authenticated(path: string, options: { method?: "POST"; body?: JsonObject } = {}) {
      await load();
      if (!session || expired) throw new MixaiError("expired");
      const current = session.expiresAt - now() <= 30_000 ? await rotate(session) : session;
      try {
        return (await request(path, { ...options, access: current.access })).data;
      } catch (error) {
        if (!(error instanceof MixaiError) || error.status !== 401) throw error;
        const next = await rotate(current);
        return (await request(path, { ...options, access: next.access })).data;
      }
    },
    async logout() {
      await load();
      const previous = session;
      await call("secrets.delete", { secretRef: sessionRef });
      session = undefined;
      challenge = undefined;
      expired = false;
      return previous;
    },
  };
}

export type MixaiAccount = ReturnType<typeof createMixaiAccount>;
