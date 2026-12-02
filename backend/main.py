"""FastAPI backend – thin proxy between the React frontend and Databricks Genie."""

import asyncio
import json
import logging
import os
import re
import uuid

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

import claude_agent
from genie import GenieClient

load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
WORKSPACE_HOST = os.getenv(
    "DATABRICKS_HOST", "https://dbc-c400ac32-73d9.cloud.databricks.com"
)
SPACE_ID = os.getenv("GENIE_SPACE_ID", "01f1e779eb1a1ff59c3deb83fa8f6810")
CATALOG = os.getenv("GENIE_CATALOG", "")
genie = GenieClient(WORKSPACE_HOST, SPACE_ID)

# Logging – never log tokens, SQL rows, or question text (student data).
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("genie-backend")

# ---------------------------------------------------------------------------
# App
# ---------------------------------------------------------------------------
app = FastAPI(title="Genie Chat Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # tighten in production
    allow_methods=["*"],
    allow_headers=["*"],
)

http_client = httpx.AsyncClient(timeout=60)


def _token(authorization: str | None) -> str:
    if not authorization:
        raise HTTPException(401, "Missing Authorization header")
    return authorization.removeprefix("Bearer ").strip()


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


class AskRequest(BaseModel):
    question: str
    conversation_id: str | None = None


class AskResponse(BaseModel):
    conversation_id: str
    message_id: str


@app.get("/api/space")
async def space_info(authorization: str | None = Header(None)):
    token = _token(authorization)
    try:
        return await genie.get_space_info(http_client, token, catalog=CATALOG)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 401:
            raise HTTPException(401, "Token expired or invalid – please sign in again.")
        log.error("Genie space info error: %s", exc.response.status_code)
        raise HTTPException(502, "Could not fetch space info")


@app.post("/api/ask", response_model=AskResponse)
async def ask(body: AskRequest, authorization: str | None = Header(None)):
    token = _token(authorization)
    try:
        if body.conversation_id:
            message_id = await genie.send_followup(
                http_client, token, body.conversation_id, body.question
            )
            return AskResponse(conversation_id=body.conversation_id, message_id=message_id)
        else:
            cid, mid = await genie.start_conversation(http_client, token, body.question)
            return AskResponse(conversation_id=cid, message_id=mid)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 401:
            raise HTTPException(401, "Token expired or invalid – please sign in again.")
        log.error("Genie API error: %s", exc.response.status_code)
        raise HTTPException(502, "Genie API error")


# ---------------------------------------------------------------------------
# Claude (Databricks-hosted) -> Genie MCP + ksbe.edu web search
# ---------------------------------------------------------------------------

# Chat history per chat session, in memory only (local demo; lost on restart).
_sessions: dict[str, list] = {}

_URL_RE = re.compile(r"https?://[^\s)\]>\"']+")


def _sources(web_answer: str) -> list[str]:
    """ksbe.edu links cited in a web search answer, without tracking params."""
    out: list[str] = []
    for url in _URL_RE.findall(web_answer or ""):
        url = url.split("?")[0].rstrip(".,;")
        if "ksbe.edu" in url and url not in out:
            out.append(url)
    return out


def _genie_for_ui(g: dict) -> dict:
    """Fill in the fields the existing ResultCard expects."""
    result = g.get("result")
    if result:
        result = {**result, "rows": [[None if c is None else str(c) for c in r] for r in result["rows"]]}
    return {
        **g,
        "result": result,
        "statement_id": None,
        "attachment_id": None,
        "tables_used": g.get("tables_used", []),
        "error": None if g.get("status") == "COMPLETED" else f"Genie returned {g.get('status')}",
    }


class Turn(BaseModel):
    question: str
    answer: str


class ChatRequest(BaseModel):
    question: str
    session_id: str | None = None
    history: list[Turn] = []  # earlier Q&A from the browser, used if this server has no session


def _history_from_turns(turns: list[Turn]) -> list:
    """Rebuild Claude's context from plain Q&A (e.g. after a backend restart)."""
    items: list = []
    for t in turns:
        items.append({"role": "user", "content": [{"type": "input_text", "text": t.question}]})
        items.append({"role": "assistant", "content": [{"type": "output_text", "text": t.answer}]})
    return items


@app.post("/api/chat")
async def chat(body: ChatRequest, authorization: str | None = Header(None)):
    """Streams newline-delimited JSON: progress events, then {"type": "done", ...}."""
    token = _token(authorization)
    session_id = body.session_id or str(uuid.uuid4())
    history = _sessions.get(session_id) or _history_from_turns(body.history)
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def emit(event: dict):
        loop.call_soon_threadsafe(queue.put_nowait, event)

    def work():
        try:
            out = claude_agent.run(body.question, token, history, on_event=emit)
            _sessions[session_id] = out["input_items"]
            log.info("chat ok: genie_calls=%d web_searches=%d", len(out["genie"]), len(out["web"]))
            emit({
                "type": "done",
                "session_id": session_id,
                "answer": out["answer"],
                "clarify": out.get("clarify"),
                "status": out["status"],
                "genie": [_genie_for_ui(g) for g in out["genie"]],
                "web": [{"query": w["query"], "sources": _sources(w["answer"])} for w in out["web"]],
            })
        except httpx.HTTPStatusError as exc:
            code = exc.response.status_code
            log.error("Databricks error in chat: %s", code)
            emit({"type": "error", "auth": code in (401, 403),
                  "message": "Token expired or invalid – please sign in again." if code in (401, 403)
                  else "Databricks API error"})
        except Exception as exc:  # type only - no question text / rows in logs
            log.error("Chat failed: %s", type(exc).__name__)
            emit({"type": "error", "auth": False, "message": "Claude could not answer – please try again."})

    async def stream():
        task = asyncio.create_task(asyncio.to_thread(work))
        while True:
            event = await queue.get()
            yield json.dumps(event) + "\n"
            if event["type"] in ("done", "error"):
                break
        await task

    return StreamingResponse(stream(), media_type="application/x-ndjson")


@app.get("/api/status/{conversation_id}/{message_id}")
async def status(
    conversation_id: str, message_id: str, authorization: str | None = Header(None)
):
    token = _token(authorization)
    try:
        message_data = await genie.get_message(
            http_client, token, conversation_id, message_id
        )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 401:
            raise HTTPException(401, "Token expired or invalid – please sign in again.")
        log.error("Genie poll error: %s", exc.response.status_code)
        raise HTTPException(502, "Genie API error")

    # Only fetch query result when the message is done
    query_result = None
    if message_data.get("status") == "COMPLETED":
        for att in message_data.get("attachments", []):
            if "query" in att:
                aid = att.get("attachment_id")
                if aid:
                    query_result = await genie.get_query_result(
                        http_client, token, conversation_id, message_id, aid
                    )
                break

    return genie.normalize(message_data, query_result)


# ---------------------------------------------------------------------------
# Startup / shutdown
# ---------------------------------------------------------------------------

@app.on_event("shutdown")
async def shutdown():
    await http_client.aclose()
