import type { AskResponse, ChatEvent, ChatResponse, GenieStatus, SpaceInfo } from "./types";

const API_BASE = "/api";

function getToken(): string {
  return localStorage.getItem("databricks_token") || "";
}

export function setToken(token: string) {
  localStorage.setItem("databricks_token", token);
}

export function getStoredToken(): string {
  return getToken();
}

export function clearToken() {
  localStorage.removeItem("databricks_token");
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getToken()}`,
      ...(init?.headers || {}),
    },
  });
  if (resp.status === 401) {
    throw new Error("AUTH_EXPIRED");
  }
  if (!resp.ok) {
    throw new Error(`API error: ${resp.status}`);
  }
  return resp.json();
}

export async function ask(
  question: string,
  conversationId?: string | null
): Promise<AskResponse> {
  return request<AskResponse>("/ask", {
    method: "POST",
    body: JSON.stringify({
      question,
      conversation_id: conversationId || undefined,
    }),
  });
}

/**
 * One Claude turn: Claude decides whether to ask Genie and/or search ksbe.edu.
 * The backend streams progress events (one JSON object per line), then the result.
 */
export async function chat(
  question: string,
  sessionId: string | null,
  history: { question: string; answer: string }[],
  onEvent: (e: ChatEvent) => void
): Promise<ChatResponse> {
  const resp = await fetch(`${API_BASE}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify({ question, session_id: sessionId || undefined, history }),
  });
  if (resp.status === 401) throw new Error("AUTH_EXPIRED");
  if (!resp.ok || !resp.body) throw new Error(`API error: ${resp.status}`);

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (e.type === "done") return e as ChatResponse;
      if (e.type === "error") throw new Error(e.auth ? "AUTH_EXPIRED" : e.message);
      onEvent(e as ChatEvent);
    }
  }
  throw new Error("Connection closed before Claude finished");
}

export async function pollStatus(
  conversationId: string,
  messageId: string
): Promise<GenieStatus> {
  return request<GenieStatus>(`/status/${conversationId}/${messageId}`);
}

export async function fetchSpaceInfo(): Promise<SpaceInfo> {
  return request<SpaceInfo>("/space");
}

/** "login" = shared username/password (token kept on the server); "token" = paste your own token. */
export async function getAuthMode(): Promise<"login" | "token"> {
  try {
    const resp = await fetch(`${API_BASE}/auth-mode`);
    if (!resp.ok) return "token";
    return (await resp.json()).mode === "login" ? "login" : "token";
  } catch {
    return "token";
  }
}

/** Shared-login sign in; stores the session (not a Databricks token) for later requests. */
export async function login(username: string, password: string): Promise<void> {
  const resp = await fetch(`${API_BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (resp.status === 401) throw new Error("Wrong username or password.");
  if (!resp.ok) throw new Error("Couldn't sign in. Please try again.");
  setToken((await resp.json()).session);
}
