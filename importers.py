"""Read explicit conversation exports; never import tools or hidden reasoning."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
import sqlite3
from typing import Any

MAX_EXPORT_BYTES = 100 * 1024 * 1024


def text_parts(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(
        part.get("text", "") for part in content
        if isinstance(part, dict) and part.get("type") in {"text", "input_text", "output_text"}
        and isinstance(part.get("text"), str)
    )


def codex_messages(path: Path) -> list[dict[str, Any]]:
    """Keep conversational roles; response_items supersede duplicate event messages."""
    if path.stat().st_size > MAX_EXPORT_BYTES:
        raise ValueError("Export exceeds the 100 MiB bound; split it first")
    messages: list[dict[str, Any]] = []
    fallback: list[dict[str, Any]] = []
    with path.open() as stream:
        for index, line in enumerate(stream):
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            payload = entry.get("payload", {})
            if not isinstance(payload, dict):
                continue
            if entry.get("type") == "response_item" and payload.get("type") == "message":
                role = payload.get("role")
                if role not in {"user", "assistant"} or payload.get("channel") in {"analysis", "summary", "justify", "confidence"}:
                    continue
                body = text_parts(payload.get("content"))
            elif entry.get("type") == "event_msg" and payload.get("type") == "user_message":
                role, body = "user", payload.get("message", "")
                if isinstance(body, str) and body.strip():
                    fallback.append({"actor": role, "content": body, "at": entry.get("timestamp"), "external_id": hashlib.sha256((str(index) + role + body).encode()).hexdigest(), "_index": index})
                continue
            else:
                continue
            if body.strip():
                digest = hashlib.sha256((str(index) + role + body).encode()).hexdigest()
                messages.append({"actor": role, "content": body, "at": entry.get("timestamp"), "external_id": digest, "_index": index})
    unmatched = [item for item in messages if item["actor"] == "user"]
    for item in fallback:
        duplicate = next((existing for existing in unmatched if existing["content"] == item["content"]), None)
        if duplicate is not None:
            unmatched.remove(duplicate)
        else:
            messages.append(item)
    return [{key: value for key, value in message.items() if key != "_index"} for message in sorted(messages, key=lambda message: message["_index"])]


def codex_inventory(state_db: Path | None = None) -> list[dict[str, Any]]:
    base = Path.home() / ".codex"
    if state_db is None:
        candidates = sorted(base.glob("state_*.sqlite"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not candidates:
            return []
        state_db = candidates[0]
    db = sqlite3.connect(state_db.resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
        # 'title' in this private application schema can hold the original prompt.
        names = [name for name in ("id", "name", "cwd", "updated_at", "archived") if name in columns]
        rows = db.execute("SELECT " + ",".join(names) + " FROM threads ORDER BY updated_at DESC").fetchall()
        return [dict(row) for row in rows]
    finally:
        db.close()


def codex_thread_path(thread_id: str, state_db: Path | None = None) -> Path:
    base = Path.home() / ".codex"
    candidates = [state_db] if state_db else sorted(base.glob("state_*.sqlite"), key=lambda p: p.stat().st_mtime, reverse=True)
    for candidate in candidates:
        with sqlite3.connect(candidate.resolve().as_uri() + "?mode=ro", uri=True) as db:
            row = db.execute("SELECT rollout_path FROM threads WHERE id=?", (thread_id,)).fetchone()
        if row:
            path = Path(row[0]).resolve()
            allowed = [(base / "sessions").resolve(), (base / "archived_sessions").resolve()]
            if not any(path.is_relative_to(root) for root in allowed) or path.suffix != ".jsonl":
                raise ValueError("Thread does not resolve to a local Codex conversation export")
            return path
    raise ValueError("Local Codex thread not found")


def exported_conversations(data: Any, format: str) -> list[dict[str, Any]]:
    """Claude and ChatGPT exports remain sources, not automatically asserted facts."""
    conversations = data if isinstance(data, list) else [data]
    result = []
    for conversation in conversations:
        if not isinstance(conversation, dict):
            continue
        messages = []
        if format == "claude":
            for message in conversation.get("chat_messages", []):
                sender = message.get("sender")
                role = {"human": "user", "assistant": "assistant"}.get(sender)
                body = message.get("text") or text_parts(message.get("content"))
                if role and isinstance(body, str) and body.strip():
                    messages.append({"actor": role, "content": body, "at": message.get("created_at"), "external_id": message.get("uuid")})
        elif format == "chatgpt":
            mapping = conversation.get("mapping", {})
            # Follow the active branch, rather than flattening abandoned alternatives.
            selected = conversation.get("current_node")
            if selected not in mapping:
                parents = {value.get("parent") for value in mapping.values()}
                leaves = [key for key in mapping if key not in parents]
                if len(leaves) != 1:
                    raise ValueError("ChatGPT export needs a current_node or one unambiguous branch")
                selected = leaves[0]
            chain: list[dict[str, Any]] = []
            visited: set[str] = set()
            while selected in mapping and selected not in visited:
                visited.add(selected)
                value = mapping[selected]
                chain.append(value)
                selected = value.get("parent")
            for value in reversed(chain):
                message = value.get("message")
                if not message:
                    continue
                role = message.get("author", {}).get("role")
                if role not in {"user", "assistant"} or message.get("channel") in {"analysis", "summary"}:
                    continue
                content = message.get("content", {})
                if content.get("content_type") not in {None, "text", "multimodal_text"}:
                    continue
                body = "\n".join(p for p in content.get("parts", []) if isinstance(p, str))
                if body.strip():
                    at = message.get("create_time")
                    if isinstance(at, (float, int)):
                        at = datetime.fromtimestamp(at, timezone.utc).isoformat()
                    messages.append({"actor": role, "content": body, "at": at, "external_id": message.get("id")})
        else:
            raise ValueError("Expected claude or chatgpt export")
        if messages:
            result.append({"title": conversation.get("name") or conversation.get("title") or "Conversation export", "external_id": conversation.get("uuid") or conversation.get("id"), "messages": messages})
    return result

