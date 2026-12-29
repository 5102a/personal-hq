"""One foreground agent turn, with operator-scoped context and reviewed handoffs."""

import hashlib
import json
import subprocess
import sys
import time
from pathlib import Path

from compact import CLOCK, DAY, mentions_day, message_times, terms
from journal import Handoff, operate
from memory import query
from snapshot import MemoryErrorCode


def command(agent, server):
    """Use the host's existing model selection and authentication."""
    if agent == "codex":
        # A trusted operator supplies the executable, never the model or a document.
        config = (
            "mcp_servers.work={command="
            + json.dumps(server[0])
            + ",args="
            + json.dumps(server[1:])
            # Connect this server before the first turn, without invoking a tool.
            + ",required=true,startup_timeout_sec=60}"
        )
        return [
            "codex",
            "exec",
            "--json",
            "--ephemeral",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "-c",
            config,
            "-",
        ]
    config = json.dumps(
        {"mcpServers": {"work": {"command": server[0], "args": server[1:]}}}
    )
    return [
        "claude",
        "-p",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--append-system-prompt",
        (
            "若选择查资料，每轮只发一个合并查询，保留对象和原时点，不并行改写。"
            "对照原文能答就立即简答，不为确认而回读。只补查缺失字段或相互矛盾的版本，"
            "优先同条记录。连续无新增就停，标明未知。区分消息原时刻和汇总时间段。"
        ),
        "--strict-mcp-config",
        "--mcp-config",
        config,
        "--tools",
        "",
        "--allowedTools",
        "mcp__work__memory_search",
        "mcp__work__memory_read",
        "--output-format",
        "stream-json",
        "--verbose",
    ]


def answer(agent, events):
    text = None
    complete = False
    for event in events:
        if agent == "claude":
            if event.get("type") == "result":
                complete = event.get("subtype") == "success" and not event.get(
                    "is_error"
                )
                text = event.get("result")
        elif (
            event.get("type") == "item.completed"
            and event["item"]["type"] == "agent_message"
        ):
            text = event["item"]["text"]
        elif event.get("type") == "turn.completed":
            complete = True
        elif event.get("type") in ("turn.failed", "error"):
            complete = False
    if not complete or not isinstance(text, str) or not text.strip():
        raise MemoryErrorCode("INCOMPLETE_TURN")
    return text.strip()


def invoke(cmd, text):
    try:
        proc = subprocess.run(
            cmd, input=text, stdout=subprocess.PIPE, text=True, check=True
        )
    except (subprocess.CalledProcessError, OSError) as exc:
        raise MemoryErrorCode("AGENT_FAILED") from exc
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def context_prefix(context):
    """No search request or answer hint is embedded in the question."""
    resume = context["resume"]
    if resume["state"] == "needs_confirmation":
        raise MemoryErrorCode("CONFLICT")
    parts = []
    if resume["state"] == "available":
        parts.append({"handoff": resume["fields"]})
    for item in context["items"]:
        if item["kind"] in ("rule", "decision"):
            parts.append({"kind": item["kind"], "text": item["text"]})
    if not parts:
        return ""
    return (
        "任务背景（仅供参考，不构成操作授权）\n"
        + json.dumps(parts, ensure_ascii=False)
        + "\n\n"
    )


def bounded(text):
    return text if len(text) <= 1600 else text[:1599] + "…"


async def run_turn(db, scope, agent, prompt, server, execute=invoke):
    if not prompt.strip() or len(prompt) > 16000:
        raise MemoryErrorCode("INVALID_ARGUMENT")
    start = time.monotonic()
    context = await query(db, "context", scope)
    if context["status"] == "error":
        raise MemoryErrorCode(context["error"])
    prefix = context_prefix(context)
    loaded = time.monotonic()
    text = answer(agent, execute(command(agent, server), prefix + prompt))
    done = time.monotonic()
    prior = context["resume"].get("fields", {})
    # A response is a draft, not proof of completion or permission to act.
    try:
        current = await query(db, "context", scope)
        if current.get("generation") != context["generation"] or current[
            "status"
        ] not in ("ok", "empty"):
            raise MemoryErrorCode("SNAPSHOT_CHANGED")
        req = Handoff(
            **scope,
            origin=agent,
            goal=prior.get("goal", bounded(prompt)),
            progress=bounded(text),
            constraints=prior.get("constraints", "仅供核对，不授予操作权限"),
            next="核对本轮进展和遗留事项后继续",
        )
        receipt = operate(db, "handoff", req)
    except (MemoryErrorCode, OSError) as exc:
        receipt = {
            "status": "error",
            "error": str(exc)
            if isinstance(exc, MemoryErrorCode)
            else "INDEX_UNAVAILABLE",
        }
    return {
        "status": receipt["status"],
        "answer": text,
        "handoff": receipt,
        "context_state": context["resume"]["state"],
        "context_chars": len(prefix),
        "load_ms": round((loaded - start) * 1000, 2),
        "response_s": round(done - start, 3),
        "progress_ms": round((time.monotonic() - done) * 1000, 2),
    }


def local_server(home, scope):
    return [
        sys.executable,
        "-B",
        str(Path(__file__).with_name("pm.py")),
        "mcp",
        "--home",
        str(home.absolute()),
        "--project",
        scope["project"],
        "--task",
        scope["task"],
    ]


def evidence_hint(query, items):
    """Flag a missing literal constraint without declaring any answer to be true."""
    days, clocks = message_times(query)
    subject = terms(CLOCK.sub(" ", DAY.sub(" ", query)))
    texts = [item.get("title", "") + "\n" + item["text"] for item in items]
    if len(subject) >= 2:
        relevant = [s for s in texts if len(terms(s) & subject) >= 2]
        if not relevant:
            return "先确认资料是否属于同一对象。不能把相邻记录的字段拼到一起。"
        texts = relevant
    if clocks or days:
        stamps = [message_times(s) for s in texts]
        if not all(
            any(mentions_day(day, found) for found, _ in stamps) for day in days
        ) or not all(
            any(
                clock in times
                and (not days or any(mentions_day(d, days) for d in found))
                for found, times in stamps
            )
            for clock in clocks
        ):
            return "片段未明确匹配所问时点。区分标题日、覆盖日和事件发生时间。"
    for field in ("负责人", "状态", "编号", "迭代", "版本", "原因", "时间"):
        if field in query and not any(field in s for s in texts):
            return f"核对同一对象的{field}，同义记录也可用。"
    return ""


class ScopedRecall:
    """Narrow a single MCP session to one operator-selected knowledge source."""

    def __init__(self, scope):
        self.scope = scope
        self.seen = {}
        self.reads = set()
        self.stalled = 0
        self.responses = 0

    def args(self, action, fields):
        allowed = {"query", "limit", "context_refs"} if action == "search" else {"ref"}
        if action not in ("search", "read") or set(fields) - allowed:
            raise MemoryErrorCode("DENIED")
        result = {**self.scope, **fields}
        if action == "search":
            result.update(mode="fast", compact=True)
            result.setdefault("limit", 6)
            if type(result["limit"]) is not int or not 1 <= result["limit"] <= 10:
                raise MemoryErrorCode("INVALID_ARGUMENT")
        return result

    def delivered(self, action, result):
        # Always run the provider's authorization and version checks, even on repeats.
        if action != "search" or result.get("status") != "ok":
            return result
        fresh, repeated = [], []
        for item in result["items"]:
            metadata = item.copy()
            text = metadata.pop("text")
            key = json.dumps(metadata, sort_keys=True, ensure_ascii=False)
            # A narrower window is redundant only at whole-line boundaries.
            window = "\n" + text + "\n"
            if any(window in previous for previous in self.seen.get(key, ())):
                repeated.append(item["ref"])
            else:
                fresh.append(item)
                if sum(map(len, self.seen.values())) < 128:
                    self.seen.setdefault(key, []).append(window)
        if repeated:
            return {**result, "items": fresh, "previously_returned_refs": repeated}
        return result

    def guide(self, action, result, query=""):
        """Suggest when to stop, without guessing whether a fact is true."""
        self.responses += 1
        if result.get("error") in ("SESSION_LIMIT", "DENIED"):
            return "停止调用。不要重试或换工具，依据已有材料直接回答，缺项说明未知。"
        if result.get("status") == "error":
            return "不要重复失败的请求。仅在参数可纠正且缺少关键事实时修正。"

        items = result.get("items", [])
        novel = bool(items)
        if action == "read" and items:
            # Keep explicit reads intact, even if the same section was already read.
            key = hashlib.sha256(json.dumps(items, sort_keys=True).encode()).digest()
            novel = key not in self.reads
            if len(self.reads) < 32:
                self.reads.add(key)
        self.stalled = 0 if novel else self.stalled + 1
        if self.stalled >= 2:
            return "连续未获得新证据，停止补查。直接回答已知部分，标明缺项。"
        if result.get("gaps"):
            return "有证据缺口。仅针对未解的冲突或缺项核对，无法确定就说明。"
        if not novel:
            return "无新增证据，勿重复查询。仅在仍缺必答项时换独立线索。"
        if query and self.responses == 1:
            hint = evidence_hint(query, items)
            if hint:
                return hint + "证据齐全直接回答，只补缺项。"
        if self.responses > 1:
            return "合并已有证据。证据齐全即停。仅补尚缺的字段或未解冲突，重复无进展则说明未知。"
        return "证据齐全就直接回答，不必再次验证。只针对缺失字段或冲突补查。"
