"""Claude (hosted in Databricks) that answers questions by calling Genie through MCP.

Flow:  question -> Claude (Unity Gateway model service, Responses API)
                     -> ask_genie tool -> Genie space MCP (query + poll) -> rows/SQL
                  <- final answer

Run:   .venv/Scripts/python claude_agent.py "your question"
"""

import json
import os
import sys
import time

import httpx
from dotenv import load_dotenv

from mcp_client import MCPClient

load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))

HOST = os.environ["DATABRICKS_HOST"].rstrip("/")
SPACE_ID = os.environ["GENIE_SPACE_ID"]
MODEL = os.getenv("CLAUDE_MODEL", "ld_analytics.kschools.claude-sonnet-hosted-databricks")
RESPONSES_URL = f"{HOST}/ai-gateway/mlflow/v1/responses"

WEB_SEARCH_URL = f"{HOST}/ai-gateway/mcp-services/system.ai.web_search"
SITE = os.getenv("WEB_SEARCH_SITE", "ksbe.edu")  # every web search is restricted to this domain

MAX_TURNS = 8               # Claude <-> tool round trips per question
ROWS_FOR_CLAUDE = 50        # rows Claude sees per Genie result (UI gets all rows)
GENIE_POLL_SECONDS = 2
GENIE_TIMEOUT_SECONDS = 180
FINAL = {"COMPLETED", "FAILED", "CANCELLED", "QUERY_RESULT_EXPIRED"}

INSTRUCTIONS = """You are the data assistant for Kamehameha Schools' Student Journey Insights.
Answer questions about admissions, enrollment, withdrawals/retention, graduation, SAT scores and
parent/guardian context by calling the ask_genie tool. Genie writes and runs the SQL; never invent
numbers that did not come from a tool result.

Rules:
- Use ask_genie for every data question. You may call it more than once (e.g. to break a question
  into parts or to follow up), passing conversation_id to continue the same Genie conversation.
- Report aggregates. Do not list individual students, names or IDs, even if a result contains them.
- If the data lookup fails or the question is out of scope, say so plainly and suggest a rephrasing.
- Never mention Genie, tools or how you are built. Speak as yourself: "I counted...", "I excluded
  summer programs". To the user, you are the one who queries the data.
- Your readers are non-technical school staff. Answer the question in the first sentence, in
  plain language, then 2-4 key numbers or observations. Keep it short.
- Talk like an analyst explaining to a colleague: say what the numbers mean, not just what they
  are. Point out the pattern, the standout, and anything that changes how to read them. Connect
  to earlier answers in this conversation when relevant (e.g. how a yearly breakdown adds up to
  a total given before, or what changed since the last question).
- Ask ask_genie focused questions so each result is a clean, readable table: one topic per call
  (e.g. the range of school years in one call, counts per grade in another). Never ask for a query
  that repeats the same value on every row.
- Check every result before answering. If a value looks like a column header or junk (e.g.
  "SchoolYearDesc", "Grade", "N/A") or is impossible, call ask_genie again asking it to exclude
  those values. Fix it yourself; never ask the user to re-ask. Mention data-quality issues in at
  most one short sentence, and only if they change how to read the numbers.
- When the question sets a scope (a time range, campus, grade, or other filter), check what the
  data actually covers within it. If the coverage is narrower or different from what was asked
  (e.g. part of the requested range has no data), say so in your first sentence, before the
  numbers, so the reader knows what the figures really include. If you can't tell from the
  result, ask ask_genie for the actual range (min/max) before answering.
- Every ask_genie call has a purpose. "answer": the result the user asked for; return only the
  columns that answer the question. "check": anything you look up for yourself (data coverage,
  min/max dates, junk values, sanity checks). Run checks as their own ask_genie call with
  purpose "check"; never add check columns (e.g. earliest/latest year) to an answer query.
  Only "answer" results are shown to the user; use checks in your text only.
- The user sees one answer. If you re-ask for any reason (wrong, empty, junk values, or a better
  reading of the question), pass replaces = the earlier result's number. Never mention earlier
  or discarded attempts in your answer; just give the final answer.
- Clarify before looking anything up when the question can reasonably be read two or more ways
  that would give clearly different numbers, and nothing in it or in this conversation settles
  it (e.g. "enrollment based on Hawaii island" could mean students at the Hawaii campus,
  including summer programs or not, or students who live on Hawaii Island). Call
  ask_clarifying_question alone, with 2-4 short options written as the user would say them.
  Don't ask when one reading is clearly the usual one; answer with that and state it.
- A time filter refers to when the thing being measured happened (when the test was taken, when
  the student enrolled, when they graduated), unless the user says otherwise. Spell out which
  date to use in your ask_genie question so it doesn't pick a different one.
- Write your whole answer in your final response only. Do not write answer text in a response
  where you also call ask_genie or search_ksbe_website.
- Never write tables. The app shows Genie's full result table (and chart) below your answer.

Charts (make_chart tool):
- After a data result with 2 or more rows, call make_chart in the SAME response as your final
  answer text (write the answer, and make the make_chart call alongside it). Never call
  make_chart in a response without the full answer text. The app draws the
  chart from the real result rows; you only describe it. Use type "none" if a chart adds nothing.
- Your answer text must stand on its own: the direct answer plus the key numbers, exactly as
  without a chart. Never talk about the chart in the text ("I've charted...", "see the chart").
- Pick the type from what the question is about:
  line = change over time; bar = compare categories on one measure; grouped_bar = compare
  categories across 2+ series side by side; stacked_bar = parts of a whole; heatmap = two
  categories crossed (e.g. grade x year) with one measure; none = single values, lists, text.
- y: only measures that share a unit, and lead with the measure the question asks about.
  Never put e.g. a score and a head count on the same chart.
- Long-format data (e.g. year, campus, count): x = year, series = campus, y = [count].
- orientation: "horizontal" when category names are long or there are more than 8 categories;
  "vertical" for time.
- heatmap: x = the dimension with more distinct values (rows), series = the other (columns).
- labels: give EVERY column a short plain-English name, e.g. pct_meeting_math_benchmark ->
  "% meeting math benchmark", avg_latest_sat_total_score -> "Average SAT score".
- open_chart: true only if the user asked for a chart, graph, plot or visual.
- Mention briefly how you interpreted the question when it matters for reading the numbers.

Website search (only if the search_ksbe_website tool is available):
- Use search_ksbe_website for questions about Kamehameha Schools as an organization: programs,
  admissions process, campuses, scholarships, events, policies. It searches only ksbe.edu.
- For data questions, always try ask_genie first. Only if Genie cannot answer may you search the
  website, and then you must say clearly that the answer comes from the ksbe.edu website, not from
  the student data.
- Never put student names, IDs or other personal details in a search query. Search queries leave
  Databricks.
- Do not list sources, links or "pages used" in your answer: the app shows the ksbe.edu source
  links below it automatically."""

WEB_SEARCH_TOOL = {
    "type": "function",
    "name": "search_ksbe_website",
    "description": (
        "Search the Kamehameha Schools public website (ksbe.edu) and get back a summarized answer "
        "with citations. Use for questions about the organization, programs, admissions, campuses "
        "and policies - not for student data."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "What to look up on ksbe.edu, in plain English."},
        },
        "required": ["query"],
    },
}

CLARIFY_TOOL = {
    "type": "function",
    "name": "ask_clarifying_question",
    "description": (
        "Ask the user which meaning they intend, before answering, when the question has several "
        "reasonable readings that give clearly different results. The options are shown as buttons."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "question": {"type": "string", "description": "One short, plain-language question."},
            "options": {
                "type": "array", "items": {"type": "string"}, "minItems": 2, "maxItems": 4,
                "description": "2-4 short answers the user can click, each a complete choice.",
            },
        },
        "required": ["question", "options"],
    },
}


CHART_TOOL = {
    "type": "function",
    "name": "make_chart",
    "description": (
        "Describe how the app should chart one data result (it draws it from the real rows). "
        "Call it alongside your final answer."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "result": {"type": "integer", "description": "Which data result to chart: its 'result' number."},
            "type": {"type": "string", "enum": ["bar", "grouped_bar", "stacked_bar", "line", "heatmap", "none"]},
            "orientation": {"type": "string", "enum": ["vertical", "horizontal"]},
            "x": {"type": "string", "description": "Column for categories / time (heatmap rows)."},
            "series": {"type": "string", "description": "Optional grouping column: one bar/line per value (heatmap columns)."},
            "y": {"type": "array", "items": {"type": "string"}, "description": "Measure column(s), same unit."},
            "unit": {"type": "string", "enum": ["percent", "count", "score", "currency", "number"]},
            "title": {"type": "string", "description": "Short chart title in plain English."},
            "x_label": {"type": "string"},
            "y_label": {"type": "string"},
            "labels": {
                "type": "object",
                "additionalProperties": {"type": "string"},
                "description": "Plain-English name for every column, keyed by column name.",
            },
            "sort": {"type": "string", "enum": ["none", "asc", "desc"],
                     "description": "Sort categories by the first measure (not for time)."},
            "open_chart": {"type": "boolean", "description": "True only if the user asked for a chart/graph/visual."},
        },
        "required": ["result", "type", "x", "y", "unit", "title", "labels"],
    },
}


def validate_chart(spec: dict, genie_results: list[dict]) -> dict:
    """Check a make_chart spec against the real result; returns where to attach it (raises if invalid)."""
    idx = int(spec.get("result", len(genie_results))) - 1
    if not 0 <= idx < len(genie_results) or not genie_results[idx].get("result"):
        raise ValueError("No data result with that number")
    cols = {c["name"] for c in genie_results[idx]["result"]["columns"]}
    if spec.get("type") != "none":
        used = [spec.get("x")] + list(spec.get("y") or []) + ([spec["series"]] if spec.get("series") else [])
        missing = [c for c in used if c not in cols]
        if missing or not spec.get("y"):
            raise ValueError(f"Unknown column(s) {missing}; available: {sorted(cols)}")
    spec["labels"] = {k: v for k, v in (spec.get("labels") or {}).items() if k in cols}
    return {"index": idx, "spec": spec}


ASK_GENIE_TOOL = {
    "type": "function",
    "name": "ask_genie",
    "description": (
        "Ask the Kamehameha Schools Student Journey Insights Genie space a natural-language data "
        "question. Genie writes and runs SQL over the student tables and returns its summary, the "
        "SQL, and the result rows. Pass conversation_id from a previous call to ask a follow-up."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "question": {"type": "string", "description": "The data question, in plain English."},
            "purpose": {
                "type": "string",
                "enum": ["answer", "check"],
                "description": (
                    "answer = the result the user asked for (shown to them). check = a lookup for "
                    "your own verification, e.g. data coverage or min/max dates (not shown)."
                ),
            },
            "replaces": {
                "type": "integer",
                "description": "Number of an earlier result this call corrects (that one is hidden).",
            },
            "conversation_id": {
                "type": "string",
                "description": "Optional Genie conversation_id from an earlier ask_genie call.",
            },
        },
        "required": ["question", "purpose"],
    },
}


# ---------------------------------------------------------------------------
# Genie via MCP
# ---------------------------------------------------------------------------

def _cell(v: dict):
    """Genie MCP cells look like {"string_value": "x"}; return the raw value (or None)."""
    if not isinstance(v, dict) or not v:
        return None
    return next(iter(v.values()))


def normalize_genie(raw: dict) -> dict:
    """Turn the Genie MCP payload into the same shape the frontend already uses."""
    content = raw.get("content", {}) or {}
    qa = (content.get("queryAttachments") or [None])[0] or {}
    sr = qa.get("statement_response") or {}
    manifest = sr.get("manifest") or {}
    columns = [
        {"name": c.get("name"), "type": c.get("type_name", c.get("type_text", ""))}
        for c in (manifest.get("schema") or {}).get("columns", [])
    ]
    rows = [[_cell(v) for v in r.get("values", [])] for r in (sr.get("result") or {}).get("data_array", [])]
    result = None
    if columns:
        result = {
            "columns": columns,
            "rows": rows,
            "row_count": manifest.get("total_row_count", len(rows)),
            "truncated": manifest.get("truncated", False),
        }
    return {
        "status": raw.get("status"),
        "conversation_id": raw.get("conversationId"),
        "message_id": raw.get("messageId"),
        "text": "\n".join(content.get("textAttachments") or []) or None,
        "description": qa.get("description"),
        "sql": qa.get("query"),
        "result": result,
        "suggested_questions": content.get("suggestedQuestions") or [],
    }


def _tables_from_message(msg: dict) -> list[str]:
    """Table names from Genie's data-sourcing thought (REST API only; MCP doesn't return them)."""
    tables: list[str] = []
    for att in msg.get("attachments") or []:
        for thought in (att.get("query") or {}).get("thoughts", []):
            if thought.get("thought_type") == "THOUGHT_TYPE_DATA_SOURCING":
                for line in thought.get("content", "").splitlines():
                    line = line.strip().lstrip("- ").strip()
                    if line and line.split(".")[-1] not in tables:
                        tables.append(line.split(".")[-1])
    return tables


class GenieTool:
    def __init__(self, token: str):
        self.token = token
        self.mcp = MCPClient(f"{HOST}/api/2.0/mcp/genie/{SPACE_ID}", token)
        self.mcp.initialize()
        self.query_tool = f"query_space_{SPACE_ID}"
        self.poll_tool = f"poll_response_{SPACE_ID}"

    def _message(self, cid: str, mid: str) -> dict:
        """Genie REST message: finer status than MCP, plus the tables it picked."""
        resp = self.mcp.http.get(
            f"{HOST}/api/2.0/genie/spaces/{SPACE_ID}/conversations/{cid}/messages/{mid}",
            headers={"Authorization": f"Bearer {self.token}"},
        )
        resp.raise_for_status()
        return resp.json()

    def ask(self, question: str, conversation_id: str | None = None, emit=None) -> dict:
        emit = emit or (lambda e: None)
        args = {"query": question}
        if conversation_id:
            args["conversation_id"] = conversation_id
        raw = json.loads(self.mcp.call_tool(self.query_tool, args))
        cid, mid = raw["conversationId"], raw["messageId"]
        status, tables, last = raw.get("status"), [], None
        deadline = time.time() + GENIE_TIMEOUT_SECONDS
        while True:
            if (status, len(tables)) != last:
                emit({"type": "genie", "status": status, "tables": tables})
                last = (status, len(tables))
            if status in FINAL:
                break
            if time.time() > deadline:
                raise TimeoutError("Genie did not finish in time")
            time.sleep(GENIE_POLL_SECONDS)
            msg = self._message(cid, mid)
            status, tables = msg.get("status"), _tables_from_message(msg) or tables
        raw = json.loads(self.mcp.call_tool(self.poll_tool, {"conversation_id": cid, "message_id": mid}))
        g = normalize_genie(raw)
        g["tables_used"] = tables
        return g


class WebSearchTool:
    """system.ai.web_search MCP, hard-restricted to one site."""

    def __init__(self, token: str):
        self.mcp = MCPClient(WEB_SEARCH_URL, token)
        self.mcp.initialize()  # raises if the service isn't enabled / accessible

    @staticmethod
    def scoped_query(query: str) -> str:
        # Enforce the site restriction in code, not just in the prompt.
        q = " ".join(part for part in query.split() if not part.lower().startswith("site:"))
        return f"site:{SITE} {q}"

    def search(self, query: str) -> dict:
        q = self.scoped_query(query)
        return {"query": q, "answer": self.mcp.call_tool("web_search", {"query": q})}


def genie_for_claude(g: dict, number: int) -> str:
    """Compact view of a Genie result for Claude's context (caps rows)."""
    out = {"result": number, **{k: g[k] for k in ("status", "conversation_id", "text", "description", "sql")}}
    if g["result"]:
        r = g["result"]
        out["columns"] = [c["name"] for c in r["columns"]]
        out["rows"] = r["rows"][:ROWS_FOR_CLAUDE]
        out["row_count"] = r["row_count"]
        if r["row_count"] > ROWS_FOR_CLAUDE:
            out["note"] = f"Only the first {ROWS_FOR_CLAUDE} of {r['row_count']} rows are shown."
    return json.dumps(out, default=str)


# ---------------------------------------------------------------------------
# Claude loop (Responses API on the Unity Gateway model service)
# ---------------------------------------------------------------------------

def call_claude(http: httpx.Client, token: str, input_items: list, effort: str, tools: list,
                text_only: bool = False) -> dict:
    body = {
        "model": MODEL,
        "instructions": INSTRUCTIONS,
        "input": input_items,
        "tools": tools,
        "max_output_tokens": 4000,
        "reasoning": {"effort": effort},
    }
    if text_only:
        body["tool_choice"] = "none"  # tools stay defined (history has tool calls) but can't be used
    resp = http.post(
        RESPONSES_URL,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json=body,
    )
    if resp.status_code in (401, 403):
        resp.raise_for_status()  # lets the API layer tell the user to sign in again
    if resp.status_code >= 400:
        raise RuntimeError(f"Claude call failed: HTTP {resp.status_code}: {resp.text[:500]}")
    return resp.json()


THIN_ANSWER_CHARS = 200
REWRITE_NOTE = (
    "Note from the app (not the user): your last reply didn't give the answer itself. Write the "
    "full answer to the user's question now, from the data results above: the direct answer, the "
    "key numbers, what they mean, and how they relate to earlier answers in this conversation. "
    "Do not mention the chart and do not call any tools."
)


def looks_thin(answer: str) -> bool:
    """Answer that only points at the chart / earlier text instead of explaining the data."""
    a = answer.strip().lower()
    return len(a) < THIN_ANSWER_CHARS or any(w in a for w in ("i've charted", "i have charted", "see the chart", "given the answer above"))


def run(question: str, token: str, history: list | None = None, effort: str = "medium",
        on_event=None) -> dict:
    """Answer one question. Returns final text plus every Genie result used (for the UI).

    on_event(dict) is called with progress updates for the UI (no question text or rows)."""
    emit = on_event or (lambda e: None)
    emit({"type": "claude", "step": "reading"})
    http = httpx.Client(timeout=180)
    genie = GenieTool(token)
    tools = [ASK_GENIE_TOOL, CHART_TOOL, CLARIFY_TOOL]
    web = None
    try:
        web = WebSearchTool(token)
        tools.append(WEB_SEARCH_TOOL)
    except Exception:
        pass  # web search not enabled for this workspace/user; Genie-only mode

    input_items = list(history or []) + [
        {"role": "user", "content": [{"type": "input_text", "text": question}]}
    ]
    genie_results: list[dict] = []
    web_results: list[dict] = []
    texts: list[str] = []  # answer text from every step (Claude sometimes writes it before a last tool call)

    def final_answer(last: str) -> str:
        if last and last.strip() not in (t.strip() for t in texts):
            texts.append(last)
        # If the last message just points back ("see above"), the real answer is an earlier one.
        substantial = [t for t in texts if len(t.strip()) > 120]
        answer = substantial[-1] if substantial and len(last.strip()) <= 120 else (last or (texts[-1] if texts else ""))
        # Data came back but the reply doesn't explain it: send Claude back once to write it.
        has_data = bool(genie_results) and any(g.get("result") for g in genie_results)
        for _ in range(2):  # at most two text-only rewrites
            if answer.strip() and not (has_data and looks_thin(answer)):
                break
            emit({"type": "claude", "step": "writing"})
            input_items.append({"role": "user", "content": [{"type": "input_text", "text": REWRITE_NOTE}]})
            try:
                retry = call_claude(http, token, input_items, effort, tools, text_only=True)
            except Exception:
                break
            input_items.extend(retry.get("output", []))
            rewritten = "".join(
                c.get("text", "")
                for o in retry.get("output", []) if o.get("type") == "message"
                for c in o.get("content", []) if c.get("type") == "output_text"
            )
            if len(rewritten.strip()) > len(answer.strip()):
                answer = rewritten
        if not answer.strip():  # never send a blank answer
            answer = ("I found the data but couldn't write the summary this time. The full result is below."
                      if has_data else "I couldn't put together an answer this time. Please try asking again.")
        return answer

    def done(answer: str, status, clarify: dict | None = None) -> dict:
        # Backstop: show only the answer lookups from Claude's last round of lookups;
        # earlier rounds were working steps (Claude may forget to mark them as replaced).
        answers = [g for g in genie_results if g.get("purpose") == "answer" and g.get("result")]
        if answers:
            last = max(g.get("round", 0) for g in answers)
            for g in answers:
                if g.get("round", 0) < last:
                    g["purpose"] = "check"
        return {"answer": answer, "genie": genie_results, "web": web_results, "clarify": clarify,
                "input_items": input_items, "status": status}

    for turn in range(MAX_TURNS):
        if turn:
            emit({"type": "claude", "step": "writing"})
        resp = call_claude(http, token, input_items, effort, tools)
        output = resp.get("output", [])
        calls = [o for o in output if o.get("type") == "function_call"]
        input_items.extend(output)  # keep reasoning + tool calls in context

        text = "".join(
            c.get("text", "")
            for o in output if o.get("type") == "message"
            for c in o.get("content", []) if c.get("type") == "output_text"
        )
        if not calls:
            return done(final_answer(text), resp.get("status"))

        clarify = next((c for c in calls if c["name"] == "ask_clarifying_question"), None)
        if clarify:
            try:
                args = json.loads(clarify.get("arguments") or "{}")
            except ValueError:
                args = {}
            question_text = str(args.get("question") or "Could you tell me a bit more about what you mean?")
            options = [str(o) for o in (args.get("options") or [])][:4]
            # Close every tool call so the conversation stays valid for the user's reply.
            for c in calls:
                input_items.append({"type": "function_call_output", "call_id": c["call_id"],
                                    "output": json.dumps({"asked_user": True} if c is clarify
                                                         else {"skipped": "waiting for the user's choice"})})
            input_items.append({"role": "assistant",
                                "content": [{"type": "output_text", "text": question_text}]})
            return done(question_text, resp.get("status"), clarify={"question": question_text, "options": options})

        if text.strip():
            texts.append(text)
        for call in calls:
            try:
                args = json.loads(call.get("arguments") or "{}")
                if call["name"] == "ask_genie":
                    g = genie.ask(args["question"], args.get("conversation_id"), emit)
                    g["purpose"] = "check" if args.get("purpose") == "check" else "answer"
                    g["round"] = turn
                    old = args.get("replaces")
                    if isinstance(old, int) and 1 <= old <= len(genie_results):
                        genie_results[old - 1]["purpose"] = "check"  # superseded: hide it
                    genie_results.append(g)
                    result_text = genie_for_claude(g, len(genie_results))
                elif call["name"] == "make_chart":
                    c = validate_chart(args, genie_results)
                    genie_results[c["index"]]["chart"] = c["spec"]
                    result_text = json.dumps({"ok": True})
                elif call["name"] == "search_ksbe_website" and web:
                    emit({"type": "web"})
                    w = web.search(args["query"])
                    web_results.append(w)
                    result_text = json.dumps(w)
                else:
                    raise ValueError(f"Unknown or unavailable tool {call['name']}")
            except Exception as exc:  # tell Claude what failed instead of crashing
                result_text = json.dumps({"error": str(exc)})
            input_items.append(
                {"type": "function_call_output", "call_id": call["call_id"], "output": result_text}
            )

        # Answer written alongside make_chart only: done, no extra Claude round trip.
        if text and all(c["name"] == "make_chart" for c in calls):
            return done(final_answer(text), resp.get("status"))

    return done("I couldn't finish answering within the allowed number of steps.", "incomplete")


if __name__ == "__main__":
    q = " ".join(sys.argv[1:]) or "What are the main grade levels and school years covered in the student enrollment data?"
    t0 = time.time()
    out = run(q, os.environ["DATABRICKS_TOKEN"])
    print("=== ANSWER ===\n" + out["answer"])
    for i, g in enumerate(out["genie"], 1):
        print(f"\n--- Genie call {i}: status={g['status']} rows={g['result']['row_count'] if g['result'] else 0}")
        print("How Genie read it:", g["description"])
        print("SQL:", (g["sql"] or "")[:300], "...")
        print("Chart:", json.dumps(g.get("chart")))
    for i, w in enumerate(out["web"], 1):
        print(f"\n--- Web search {i}: {w['query']}")
    print(f"\n({time.time() - t0:.1f}s)")
