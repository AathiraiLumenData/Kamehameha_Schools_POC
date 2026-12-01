"""Minimal MCP client for Databricks managed MCP servers (streamable HTTP, JSON-RPC)."""

import json

import httpx


class MCPError(Exception):
    pass


class MCPClient:
    def __init__(self, url: str, token: str, http: httpx.Client | None = None):
        self.url = url
        self.token = token
        self.http = http or httpx.Client(timeout=120)
        self.session_id: str | None = None
        self._next_id = 0

    def _headers(self) -> dict:
        h = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self.session_id:
            h["Mcp-Session-Id"] = self.session_id
        return h

    @staticmethod
    def _parse(resp: httpx.Response) -> dict:
        ctype = resp.headers.get("content-type", "")
        if "text/event-stream" in ctype:
            # Take the last JSON-RPC message carried in the SSE stream.
            msg = None
            for line in resp.text.splitlines():
                if line.startswith("data:"):
                    data = line[5:].strip()
                    if data:
                        msg = json.loads(data)
            if msg is None:
                raise MCPError("Empty SSE response from MCP server")
            return msg
        return resp.json()

    def _rpc(self, method: str, params: dict | None = None) -> dict:
        self._next_id += 1
        body = {"jsonrpc": "2.0", "id": self._next_id, "method": method}
        if params is not None:
            body["params"] = params
        resp = self.http.post(self.url, headers=self._headers(), json=body)
        resp.raise_for_status()
        sid = resp.headers.get("mcp-session-id")
        if sid:
            self.session_id = sid
        msg = self._parse(resp)
        if "error" in msg:
            raise MCPError(msg["error"].get("message", str(msg["error"])))
        return msg.get("result", {})

    def initialize(self) -> dict:
        result = self._rpc(
            "initialize",
            {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "ks-genie-chat", "version": "0.1"},
            },
        )
        # Notify the server we're ready (fire-and-forget; no id).
        self.http.post(
            self.url,
            headers=self._headers(),
            json={"jsonrpc": "2.0", "method": "notifications/initialized"},
        )
        return result

    def list_tools(self) -> list[dict]:
        return self._rpc("tools/list").get("tools", [])

    def call_tool(self, name: str, arguments: dict) -> str:
        """Call a tool and return its text content joined together."""
        result = self._rpc("tools/call", {"name": name, "arguments": arguments})
        parts = [c.get("text", "") for c in result.get("content", []) if c.get("type") == "text"]
        text = "\n".join(parts)
        if result.get("isError"):
            raise MCPError(text or "MCP tool returned an error")
        return text
