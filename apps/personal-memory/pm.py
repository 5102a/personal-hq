"""Read-only CLI and stdio MCP, standalone or backed by a private broker."""

import argparse
import asyncio
import json
import os
import signal
import sys
from pathlib import Path

from pydantic import ValidationError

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
            return await serve(call, allow, collection=bool(args.collection))

        async def stream(event):
            print(json.dumps(event, ensure_ascii=False), flush=True)

        return await call(args.command, data, stream)
    finally:
        if pools:
            await pools.close()


async def serve(call, allow, *, collection=False):
    from mcp import types
    from mcp.server import Server
    from mcp.server.stdio import stdio_server

    server = Server("personal-memory")

    @server.list_tools()
    async def list_tools():
        return [
            types.Tool(
                name="memory_" + name,
                description=description,
                inputSchema=schema.model_json_schema(),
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
            if not collection or name in ("search", "read")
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

        result = await call(action, arguments, stream if token is not None else None)
        return types.CallToolResult(
            isError=result["status"] == "error",
            structuredContent=result,
            content=[
                types.TextContent(
                    type="text", text=json.dumps(result, ensure_ascii=False)
                )
            ],
        )

    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        choices=[
            "import",
            "patch",
            "mcp",
            "daemon",
            *TOOLS,
            *MANAGEMENT,
            *CONTRIBUTIONS,
        ],
    )
    target = parser.add_mutually_exclusive_group(required=True)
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
    args = parser.parse_args()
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
