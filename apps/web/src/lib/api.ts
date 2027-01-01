/** One rejected field of a request the server refused as invalid. */
export type ApiIssue = { path?: Array<string | number>; message?: string };

export type ApiError = Error & { status?: number; needTotp?: boolean; issues?: ApiIssue[] };

let sessionLost: (() => void) | null = null;

/** Called when a request is refused because the login is gone (expired, or ended elsewhere). */
export function onSessionLost(handler: (() => void) | null) {
  sessionLost = handler;
}

/** "Validation failed" alone tells the user nothing: name the fields the server rejected. */
function describeError(error: string, issues: ApiIssue[]): string {
  const named = issues
    .slice(0, 3)
    .map((i) => [i.path?.join("."), i.message].filter(Boolean).join(": "))
    .filter(Boolean);
  return named.length ? `${error}: ${named.join("; ")}` : error;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const hasBody = init?.body != null && init.body !== "";
  // Fastify rejects empty body when Content-Type is application/json (DELETE/GET)
  if (hasBody && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers,
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: res.statusText }))) as {
      error?: string;
      needTotp?: boolean;
      details?: { issues?: ApiIssue[] };
    };
    // The session ended under an open page: without this every list just turns empty.
    if (res.status === 401 && !/\/auth\/(login|me|logout)\b/.test(path)) sessionLost?.();
    const issues = Array.isArray(err.details?.issues) ? err.details.issues : [];
    const e = new Error(describeError(err.error ?? "Request failed", issues)) as ApiError;
    e.status = res.status;
    e.needTotp = err.needTotp;
    e.issues = issues;
    throw e;
  }
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) return res.json() as Promise<T>;
  return res.text() as Promise<T>;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "POST",
      // Always send JSON body on POST — Fastify rejects Content-Type:json with empty body
      body: JSON.stringify(body ?? {}),
    }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "PATCH",
      body: JSON.stringify(body ?? {}),
    }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: "PUT",
      body: JSON.stringify(body ?? {}),
    }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};
