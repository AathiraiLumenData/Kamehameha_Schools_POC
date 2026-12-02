import { useState, useCallback, useRef, useEffect } from "react";
import "./App.css";
import type { ChatEvent, Conversation, Message, Progress, SpaceInfo } from "./types";
import { chat, getStoredToken, fetchSpaceInfo, clearToken, getAuthMode } from "./api";
import Sidebar from "./components/Sidebar";
import Composer from "./components/Composer";
import NewChat from "./components/NewChat";
import WorkingState from "./components/WorkingState";
import TokenPrompt from "./components/TokenPrompt";
import LoginPage from "./components/LoginPage";
import ResultCard from "./components/ResultCard";
import SpaceModal from "./components/SpaceModal";
import Markdown from "react-markdown";
import { DbIcon, PlusIcon, MenuIcon } from "./components/Icons";

const START_PROGRESS: Progress = {
  phase: "reading", genieStatus: null, tables: [], usedGenie: false, usedWeb: false,
};

function applyEvent(p: Progress, e: ChatEvent): Progress {
  if (e.type === "claude") return { ...p, phase: e.step };
  if (e.type === "web") return { ...p, phase: "web", usedWeb: true };
  return {
    ...p, phase: "genie", usedGenie: true, genieStatus: e.status,
    tables: e.tables.length ? e.tables : p.tables,
  };
}

const STORAGE_KEY = "ks_chat_conversations";

function loadConversations(): Conversation[] {
  try {
    const saved: Conversation[] = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    // An answer that was still loading when the page closed will never arrive.
    return saved.map((c) => ({
      ...c,
      messages: c.messages.map((m) =>
        m.role === "assistant" && !m.chat && !m.error
          ? { ...m, error: "This answer was interrupted. Please ask again." }
          : m
      ),
    }));
  } catch {
    return [];
  }
}

/** Earlier question/answer pairs in a chat, sent to the backend for follow-up context. */
function priorTurns(messages: Message[]): { question: string; answer: string }[] {
  return messages
    .filter((m) => m.role === "assistant" && m.chat)
    .map((m) => ({ question: m.content, answer: m.chat!.answer }));
}

/** Drop markdown tables from Claude's text: the result card below already shows the table. */
const TABLE_LINE = /^\s*\|.*\|\s*$/;

function stripTables(text: string): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !TABLE_LINE.test(line)).join("\n").replace(/\n{3,}/g, "\n\n");
  if (kept.trim()) return kept;
  // The whole answer was a table: show its rows as bullets instead of nothing.
  const rows = lines
    .filter((line) => TABLE_LINE.test(line) && !/^\s*\|[\s:|-]+\|\s*$/.test(line))
    .map((line) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  if (rows.length < 2) return text;
  const [header, ...body] = rows;
  return body
    .map((cells) => "- " + cells.map((c, i) => (i === 0 ? `**${c}**` : `${header[i] ?? ""}: ${c}`)).join(", "))
    .join("\n");
}

function newConversation(): Conversation {
  return { id: null, title: "New chat", messages: [] };
}

export default function App() {
  const [hasToken, setHasToken] = useState(() => !!getStoredToken());
  // Shared username/password (deployed) or paste-your-own-token (local dev); the server decides.
  const [authMode, setAuthMode] = useState<"login" | "token" | null>(null);
  useEffect(() => { getAuthMode().then(setAuthMode); }, []);
  const [conversations, setConversations] = useState<Conversation[]>(loadConversations);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [polling, setPolling] = useState(false);
  const [progress, setProgress] = useState<Progress>(START_PROGRESS);
  const [spaceInfo, setSpaceInfo] = useState<SpaceInfo | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [spaceModalOpen, setSpaceModalOpen] = useState(false);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const active = activeIdx !== null ? conversations[activeIdx] : null;

  const scrollToBottom = useCallback(() => {
    setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
  }, []);

  // Fetch space info on login
  useEffect(() => {
    if (hasToken && !spaceInfo) {
      fetchSpaceInfo()
        .then(setSpaceInfo)
        .catch((err) => {
          if (err instanceof Error && err.message === "AUTH_EXPIRED") setHasToken(false);
        });
    }
  }, [hasToken, spaceInfo]);

  // Keep chats in localStorage (this browser only) so they survive a page refresh.
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(conversations)); } catch { /* storage full/blocked */ }
  }, [conversations]);

  // Clean up polling on unmount
  useEffect(() => {
    return () => { if (pollRef.current) clearTimeout(pollRef.current); };
  }, []);

  const updateConversation = useCallback((idx: number, updater: (c: Conversation) => Conversation) => {
    setConversations((prev) => prev.map((c, i) => (i === idx ? updater(c) : c)));
  }, []);

  const handleAsk = useCallback(async (question: string) => {
    // Create or reuse conversation
    // Only start a new chat when none is open; follow-ups stay in the same chat.
    let idx = activeIdx;
    if (idx === null) {
      const c = newConversation();
      c.title = question.length > 50 ? question.slice(0, 50) + "…" : question;
      setConversations((prev) => [...prev, c]);
      idx = conversations.length;
      setActiveIdx(idx);
    }

    const userMsg: Message = { id: crypto.randomUUID(), role: "user", content: question };
    const assistantMsg: Message = { id: crypto.randomUUID(), role: "assistant", content: "", startedAt: Date.now() };

    updateConversation(idx, (c) => ({
      ...c,
      messages: [...c.messages, userMsg, assistantMsg],
    }));
    setPolling(true);
    scrollToBottom();

    try {
      const sessionId = conversations[idx]?.id ?? null;
      const history = priorTurns(conversations[idx]?.messages ?? []);
      setProgress(START_PROGRESS);
      const result = await chat(question, sessionId, history, (e: ChatEvent) =>
        setProgress((p) => applyEvent(p, e))
      );
      setPolling(false);
      updateConversation(idx, (c) => ({
        ...c,
        id: result.session_id,
        messages: c.messages.map((m) =>
          m.id === assistantMsg.id
            ? { ...m, content: question, chat: result, completedAt: Date.now() }
            : m
        ),
      }));
      scrollToBottom();
    } catch (err: unknown) {
      setPolling(false);
      const message = err instanceof Error && err.message === "AUTH_EXPIRED"
        ? "Your token has expired. Please sign in again."
        : "Claude couldn't answer that. Please try again.";
      updateConversation(idx, (c) => ({
        ...c,
        messages: c.messages.map((m) =>
          m.id === assistantMsg.id ? { ...m, content: question, error: message } : m
        ),
      }));
      if (err instanceof Error && err.message === "AUTH_EXPIRED") {
        setHasToken(false);
      }
    }
  }, [activeIdx, conversations, updateConversation, scrollToBottom]);

  const handleNewChat = useCallback(() => {
    setActiveIdx(null);
    setPolling(false);
    setSidebarOpen(false);
    if (pollRef.current) clearTimeout(pollRef.current);
  }, []);

  const handleSelectConversation = useCallback((id: string) => {
    const idx = conversations.findIndex((c) => c.id === id);
    if (idx >= 0) { setActiveIdx(idx); setSidebarOpen(false); }
  }, [conversations]);

  const handleDeleteConversation = useCallback((id: string) => {
    const idx = conversations.findIndex((c) => c.id === id);
    if (idx < 0) return;
    setConversations((prev) => prev.filter((_, i) => i !== idx));
    setActiveIdx((cur) => (cur === null || cur === idx ? null : cur > idx ? cur - 1 : cur));
  }, [conversations]);

  const handleSignOut = useCallback(() => {
    clearToken();
    setHasToken(false);
    setSpaceInfo(null);
    setConversations([]);
    setActiveIdx(null);
    setSidebarOpen(false);
  }, []);

  if (!hasToken) {
    if (authMode === null) return <div className="layout" />;
    return (
      <div className="layout">
        {authMode === "login"
          ? <LoginPage onReady={() => setHasToken(true)} />
          : <TokenPrompt onReady={() => setHasToken(true)} />}
      </div>
    );
  }

  const isNewChat = active === null || active.messages.length === 0;
  
  return (
    <div className="layout">
      {/* Mobile sidebar overlay */}
      <div className={`sidebar-overlay ${sidebarOpen ? "open" : ""}`} onClick={() => setSidebarOpen(false)} />
      <Sidebar
        conversations={conversations}
        activeId={active?.id ?? null}
        onNewChat={handleNewChat}
        onSelect={handleSelectConversation}
        onDelete={handleDeleteConversation}
        onSignOut={handleSignOut}
        onOpenSpace={() => setSpaceModalOpen(true)}
        spaceInfo={spaceInfo}
        className={sidebarOpen ? "open" : ""}
      />

      <main className="main-area">
        {/* Mobile header */}
        <div className="mobile-header">
          <button aria-label="Open chats" onClick={() => setSidebarOpen(true)}
            style={{ width: 44, height: 44, border: 0, background: "transparent" }}>
            <MenuIcon />
          </button>
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", alignItems: "center" }}>
            <span className="title">{active?.title ?? "New chat"}</span>
            <span className="meta">{spaceInfo?.space_name ?? "Claude"}</span>
          </div>
          <button aria-label="New chat" onClick={handleNewChat}
            style={{ width: 44, height: 44, border: 0, background: "transparent" }}>
            <PlusIcon />
          </button>
        </div>

        {isNewChat ? (
          <>
            <NewChat onAsk={handleAsk} spaceInfo={spaceInfo} />
            <Composer onSend={handleAsk} />
          </>
        ) : (
          <>
            <header className="main-header">
              <h1>{active?.title}</h1>
              <span className="space-badge">{spaceInfo?.space_name ?? "Claude"}</span>
            </header>

            <div className="main-content">
              {active?.messages.map((msg) => {
                if (msg.role === "user") {
                  return <div key={msg.id} className="user-bubble">{msg.content}</div>;
                }

                // Assistant message — working, failed, or done
                if (msg.error) {
                  return (
                    <div key={msg.id} className="assistant-block">
                      <div className="icon-box"><DbIcon /></div>
                      <div className="assistant-body">
                        <p style={{ color: "var(--negative)", margin: 0 }}>{msg.error}</p>
                        <button className="result-action-btn" style={{ marginTop: 12 }}
                          onClick={() => handleAsk(msg.content)}>Retry</button>
                      </div>
                    </div>
                  );
                }
                const res = msg.chat;
                if (!res) {
                  return (
                    <div key={msg.id} className="assistant-block">
                      <div className="icon-box"><DbIcon /></div>
                      <WorkingState key={msg.id} progress={progress} />
                    </div>
                  );
                }

                const elapsed = msg.startedAt && msg.completedAt
                  ? ((msg.completedAt - msg.startedAt) / 1000).toFixed(1)
                  : null;
                const sources = [...new Set(res.web.flatMap((w) => w.sources))];

                return (
                  <div key={msg.id} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                    <div className="assistant-block">
                      <div className="icon-box"><DbIcon /></div>
                      <div className="assistant-body">
                        <div className="markdown-body"><Markdown>{stripTables(res.answer)}</Markdown></div>
                        {res.clarify && res.clarify.options.length > 0 && (
                          <div className="clarify-options">
                            {res.clarify.options.map((o) => (
                              <button key={o} className="clarify-btn" onClick={() => handleAsk(o)}>{o}</button>
                            ))}
                          </div>
                        )}
                        {sources.length > 0 && (
                          <div className="genie-note">
                            <strong>Sources (ksbe.edu):</strong>
                            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                              {sources.map((s) => (
                                <li key={s}><a href={s} target="_blank" rel="noreferrer">{s}</a></li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Only Genie calls that returned a table get a card; failed/empty ones
                        (e.g. a website question Genie couldn't answer) are explained in Claude's text. */}
                    {res.genie.filter((gs) => gs.result && gs.purpose !== "check").map((gs, i) => (
                      <div key={i} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {/* Every result gets the card (one row too); the chart tab only appears for 2+ rows. */}
                        <ResultCard gs={gs} elapsed={elapsed} onRetry={() => handleAsk(msg.content)} />
                      </div>
                    ))}
                  </div>
                );
              })}
              <div ref={messagesEndRef} />
            </div>

            <Composer
              onSend={handleAsk}
              disabled={polling}
              placeholder={polling ? "Waiting for Claude to finish" : "Ask a follow-up"}
            />
          </>
        )}
      </main>

      {spaceModalOpen && spaceInfo && (
        <SpaceModal spaceInfo={spaceInfo} onClose={() => setSpaceModalOpen(false)} />
      )}
    </div>
  );
}
