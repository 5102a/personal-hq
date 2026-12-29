"""Personal Memory: local snapshots, task handoffs and stdio MCP."""

import argparse
import asyncio
import json
import os
import signal
import sys
from pathlib import Path

from pydantic import ValidationError

# The wheel keeps the original script modules private to this CLI process.
if __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from collection import Collection
from gateway import Broker, request
from journal import CONTRIBUTIONS, MANAGEMENT, operate
from memory import TOOLS, query
from snapshot import INDEX_ERRORS, Delta, MemoryErrorCode, Snapshot, patch, publish
from tiers import TierSession
from workers import ModelPools

PROGRESS_STEPS = {"lexical": 1, "d1_32": 1.5, "d1_64": 2, "d1_128": 2.5, "d1_full": 3}


async def run(args, db, data=None):
    pools = ModelPools(args.model_dir) if args.model_dir else None
    try:
        if args.command == "daemon":
            loop = asyncio.get_running_loop()
            loop.add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
            try:
                await Broker(args.service, pools, args.socket).run()
            except asyncio.CancelledError:
                return

        if args.collection:
            db = Collection(args.collection.absolute())
        session = TierSession() if args.command == "mcp" or args.collection else None

        async def call(action, payload, progress):
            if args.service:
                return await request(
                    args.service, args.credential, action, payload, progress
                )
            return await query(
                db,
                action,
                payload,
                args.socket,
                pools=pools,
                session=session,
                progress=progress,
            )

        if args.command == "mcp":
            allow = []
            if args.service:
                caps = await request(args.service, args.credential, "capabilities", {})
                if caps["status"] != "ok":
                    raise SystemExit(caps["error"])
                allow = caps["allow"]
            scope = (
                {"project": args.project, "task": args.task} if args.project else None
            )
            return await serve(
                call, allow, collection=bool(args.collection), scope=scope
            )

        async def stream(event):
            print(json.dumps(event, ensure_ascii=False), flush=True)

        return await call(args.command, data, stream)
    finally:
        if pools:
            await pools.close()


async def serve(call, allow, *, collection=False, scope=None):
    from mcp import types
    from mcp.server import Server
    from mcp.server.stdio import stdio_server

    from turn import ScopedRecall

    bound = ScopedRecall(scope) if scope else None
    server = Server(
        "personal-memory",
        instructions=(
            "已连接只读工作知识库。项目历史、会议结论、流程规范、模板和实际验证记录"
            "由 memory_search(query) 提供，memory_read(ref) 可展开原文。"
            "静态资源列表为空不代表没有工作记录。"
            if bound
            else None
        ),
    )

    def schema_for(name, model):
        data = model.model_json_schema()
        if bound:
            data.pop("title", None)
            for key in ("project", "task", "mode", "compact", "progressive"):
                data["properties"].pop(key, None)
            for field in data["properties"].values():
                field.pop("title", None)
            data["required"] = [k for k in data["required"] if k in data["properties"]]
            if name == "search":
                data["properties"]["query"]["description"] = (
                    "对话可按原始日期、时分和版本定位。历史时点与最终结论分开核对。"
                )
                data["properties"]["limit"].update(description="Default 6", maximum=10)
                data["properties"]["context_refs"]["description"] = (
                    "补查同一条记录缺失的字段时可传该条 ref，不沿用其他对象的引用。"
                )
        return data

    @server.list_tools()
    async def list_tools():
        return [
            types.Tool(
                name="memory_" + name,
                description=(
                    description
                    if not bound
                    else (
                        "查工作知识、历史记录、决策与流程。一次合并问题中的关键术语、日期和所求字段。返回可直接作答的原文，答齐即停。仅针对缺项换词补查，勿并行尝试近义查询。"
                        if name == "search"
                        else "仅在关键上下文被截断时按 ref 展开原文。已有答案不要回读。"
                    )
                ),
                inputSchema=schema_for(name, schema),
                annotations=types.ToolAnnotations(
                    readOnlyHint=name in TOOLS
                    and not (name == "search" and "feedback" in allow),
                    openWorldHint=False,
                    destructiveHint=False,
                ),
            )
            for name, (schema, description) in (
                TOOLS | {k: CONTRIBUTIONS[k] for k in allow}
            ).items()
            if not (collection or bound) or name in ("search", "read")
        ]

    @server.call_tool(validate_input=False)
    async def call_tool(name, arguments):
        action = name[7:] if name.startswith("memory_") else ""
        ctx = server.request_context
        token = ctx.meta.progressToken if ctx.meta else None

        async def stream(event):
            step = PROGRESS_STEPS[event["stage"]]
            await ctx.session.send_progress_notification(
                token, step, 4, message=json.dumps(event, ensure_ascii=False)
            )

        if bound:
            try:
                fields = bound.args(action, arguments)
                result = bound.delivered(action, await call(action, fields, None))
            except MemoryErrorCode as exc:
                result = {"status": "error", "error": str(exc), "items": []}
            result = {
                "next_step": bound.guide(
                    action,
                    result,
                    arguments.get("query", "") if isinstance(arguments, dict) else "",
                ),
                **result,
            }
        else:
            result = await call(
                action, arguments, stream if token is not None else None
            )
        text = json.dumps(
            result, ensure_ascii=False, separators=(",", ":") if bound else None
        )
        return types.CallToolResult(
            isError=result["status"] == "error",
            structuredContent=result,
            content=[types.TextContent(type="text", text=text)],
        )

    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())


def cli_input(parser, args):
    fields = {"project": args.project, "task": args.task}
    if args.command == "search":
        fields.update(
            query=args.value, mode=args.mode, limit=args.limit, compact=args.compact
        )
    elif args.mode is not None or args.limit is not None or args.compact:
        parser.error("--mode, --limit and --compact require search")
    if args.command == "read":
        fields["ref"] = args.value
    elif args.command == "remember":
        fields.update(
            text=args.value,
            category=args.category,
            topic=args.topic,
            origin=args.origin,
        )
        args.command = "propose"
    elif args.value is not None and args.command != "search":
        parser.error("only search, read and remember accept a positional value")
    return {k: v for k, v in fields.items() if v is not None}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(
        description=__doc__,
        allow_abbrev=False,
        epilog="Example: memory search 'export limit' --project demo --task release-17 --home ./demo --mode fast --compact. Run memory skill to print the host instructions.",
    )
    parser.add_argument(
        "command",
        choices=[
            "demo",
            "run",
            "skill",
            "remember",
            "import",
            "patch",
            "mcp",
            "daemon",
            *TOOLS,
            *MANAGEMENT,
            *CONTRIBUTIONS,
        ],
    )
    parser.add_argument(
        "value",
        nargs="?",
        help="Search query, evidence ref or proposed memory. Otherwise pass JSON on stdin.",
    )
    parser.add_argument("--project")
    parser.add_argument("--task")
    parser.add_argument(
        "--mode", help="Search mode. Use fast without local scoring models."
    )
    parser.add_argument("--limit", type=int)
    parser.add_argument(
        "--compact",
        action="store_true",
        default=None,
        help="Select small, dated excerpts with references",
    )
    parser.add_argument("--origin", help="Source identifier for remember")
    parser.add_argument("--topic", help="Topic identifier for remember")
    parser.add_argument("--category", choices=["experience", "decision", "preference"])
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--collection", type=Path, help="Read-only collection manifest")
    target.add_argument("--home", type=Path, help="Private directory for one task")
    target.add_argument("--service", type=Path, help="Private broker directory")
    parser.add_argument(
        "--credential", type=Path, help="Operator-provided capability file"
    )
    parser.add_argument(
        "--socket", type=Path, help="Local decision service Unix socket"
    )
    parser.add_argument(
        "--model-dir",
        type=Path,
        help="Trusted offline Linux model runtime for parallel tiers",
    )
    parser.add_argument(
        "--agent", choices=["codex", "claude"], help="Foreground client for run"
    )
    parser.add_argument(
        "--knowledge",
        type=Path,
        help="Trusted absolute path to a read-only MCP launcher accepting mcp",
    )
    args = parser.parse_intermixed_args()
    if args.command != "run" and (args.agent or args.knowledge):
        parser.error("--agent and --knowledge require run")
    if args.command != "remember" and any(
        v is not None for v in (args.topic, args.origin, args.category)
    ):
        parser.error("--topic, --origin and --category require remember")
    if args.command == "remember" and not all(
        (args.value, args.topic, args.category, args.origin)
    ):
        parser.error("remember requires text, --origin, --category and --topic")
    fields = cli_input(parser, args)
    if args.command == "skill":
        if any(v is not None for k, v in vars(args).items() if k != "command"):
            parser.error("skill takes no arguments")
        print(
            (Path(__file__).parent / "skill/personal-memory/SKILL.md").read_text(
                encoding="utf-8"
            ),
            end="",
        )
        return 0
    if not (args.collection or args.home or args.service):
        parser.error("choose --home, --collection or --service")
    if fields and args.command not in (
        "run",
        "mcp",
        *TOOLS,
        "propose",
        "pending",
        "quality",
    ):
        parser.error("use JSON stdin for data operations, or no payload for servers")
    if fields and not (args.project and args.task):
        parser.error("provide both --project and --task")
    if args.command == "run":
        if (
            not args.agent
            or not args.home
            or not fields
            or args.socket
            or args.model_dir
        ):
            parser.error("run requires --agent, --home, --project and --task")
        if args.knowledge and not (
            args.knowledge.is_absolute()
            and args.knowledge.is_file()
            and os.access(args.knowledge, os.X_OK)
        ):
            parser.error("--knowledge requires an absolute executable path")
    if args.command == "demo" and not args.home:
        parser.error("demo requires --home pointing to a new directory")
    if args.collection and args.command not in ("mcp", "search", "read"):
        parser.error("collections support mcp, search and read only")
    if args.command == "daemon":
        if not args.service or args.credential:
            parser.error("daemon requires --service without --credential")
    elif args.service:
        if (
            args.command in ("import", "patch", *MANAGEMENT)
            or not args.credential
            or args.model_dir
            or args.socket
        ):
            parser.error(
                "broker clients require --credential and cannot import or select a scorer"
            )
    elif args.credential:
        parser.error("--credential requires --service")
    db = args.home.absolute() / "memory.sqlite" if args.home else None
    if args.command in ("mcp", "daemon"):
        asyncio.run(run(args, db))
        return 0
    try:
        if args.command == "run":
            from turn import local_server, run_turn

            server = (
                [str(args.knowledge), "mcp"]
                if args.knowledge
                else local_server(args.home, fields)
            )
            result = asyncio.run(
                run_turn(db, fields, args.agent, sys.stdin.read(16001), server)
            )
            print(json.dumps(result, ensure_ascii=False))
            return int(result["status"] == "error")
        if args.command == "demo":
            try:
                db.parent.mkdir(mode=0o700, parents=True)
            except FileExistsError:
                raise MemoryErrorCode("HOME_EXISTS") from None
            args.command = "import"
            data = Path(__file__).with_name("demo.json").read_bytes()
        elif fields:
            data = json.dumps(fields).encode()
        else:
            data = sys.stdin.buffer.read(4_194_305)
        if len(data) > 4_194_304:
            raise MemoryErrorCode("INPUT_TOO_LARGE")
        if args.command == "import":
            result = publish(db, Snapshot.model_validate_json(data))
        elif args.command == "patch":
            result = patch(db, Delta.model_validate_json(data))
        elif not args.service and args.command in (MANAGEMENT | CONTRIBUTIONS):
            schema = MANAGEMENT.get(args.command) or CONTRIBUTIONS[args.command][0]
            result = operate(db, args.command, schema.model_validate_json(data))
        else:
            result = asyncio.run(run(args, db, json.loads(data)))
    except MemoryErrorCode as exc:
        result = {"status": "error", "error": str(exc)}
    except (ValidationError, ValueError):
        result = {"status": "error", "error": "INVALID_ARGUMENT"}
    except INDEX_ERRORS:
        result = {"status": "error", "error": "INDEX_UNAVAILABLE"}
    print(json.dumps(result, ensure_ascii=False))
    return int(result["status"] == "error")


if __name__ == "__main__":
    sys.exit(main())
