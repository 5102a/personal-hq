"""Private, lazy CPU pools owned by one CLI or MCP process. No network listener."""

import asyncio
import json
import os
import sys
from functools import lru_cache
from pathlib import Path


def physical_cores():
    # The development host exposes two sibling CPUs on every physical core.
    if not sys.platform.startswith("linux"):
        raise RuntimeError("LINUX_REQUIRED")
    seen = {}
    for cpu in sorted(os.sched_getaffinity(0)):
        topology = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology")
        siblings = (topology / "thread_siblings_list").read_text().strip()
        seen.setdefault(siblings, cpu)
    return list(seen.values())


class ModelPools:
    def __init__(self, directory):
        self.root = Path(directory).resolve()
        self.groups = {}
        self.lock = asyncio.Lock()
        self.epoch = 0
        self.packed_layers = 0

    async def _start(self, model, count):
        cores = physical_cores()
        threads = 32 // count
        if len(cores) < 32:
            raise RuntimeError("POOL_CAPACITY")
        env = {
            **os.environ,
            "OMP_NUM_THREADS": str(threads),
            "MKL_NUM_THREADS": str(threads),
            "OMP_PROC_BIND": "close",
            "OMP_PLACES": "cores",
            "OMP_WAIT_POLICY": "PASSIVE",
            "OPENBLAS_NUM_THREADS": "1",
            "TOKENIZERS_PARALLELISM": "false",
            "TRANSFORMERS_OFFLINE": "1",
            "HF_HUB_OFFLINE": "1",
        }
        # Reuse large CPU intermediates inside each private scoring process.
        env.update(
            MALLOC_MMAP_THRESHOLD_="134217728", MALLOC_TRIM_THRESHOLD_="268435456"
        )
        group = self.groups[model, count] = []
        for slot in range(count):
            cpus = cores[slot * threads : (slot + 1) * threads]
            process = await asyncio.create_subprocess_exec(
                self.root / ".venv/bin/python",
                "-IBu",
                Path(__file__).resolve(),
                model,
                ",".join(map(str, cpus)),
                cwd=self.root,
                env=env,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            group.append(process)
        for p in group:
            ready = (await p.stdout.readline()).split()
            if len(ready) != 2 or ready[0] != b"ready" or not ready[1].isdigit():
                raise RuntimeError("POOL_START")
            if model == "liquid":
                self.packed_layers = int(ready[1])
        return group

    async def score(self, model, count, query, chunks):
        async with self.lock:
            key = (model, count)
            cold = key not in self.groups
            try:
                start = asyncio.get_running_loop().time()
                workers = self.groups.get(key) or await self._start(*key)
                startup = round((asyncio.get_running_loop().time() - start) * 1000)
                parts = [None] * len(chunks)
                jobs = iter(enumerate(chunks))

                async def process(worker):
                    for i, chunk in jobs:
                        msg = json.dumps([query, chunk], ensure_ascii=False).encode()
                        worker.stdin.write(msg + b"\n")
                        await worker.stdin.drain()
                        parts[i] = json.loads(await worker.stdout.readline())

                async with asyncio.TaskGroup() as group:
                    for worker in workers:
                        group.create_task(process(worker))
                return parts, startup if cold else 0
            except (
                ExceptionGroup,
                OSError,
                RuntimeError,
                asyncio.CancelledError,
            ) as exc:
                await self._stop(key)
                if isinstance(exc, asyncio.CancelledError):
                    raise
                raise RuntimeError("POOL_UNAVAILABLE") from exc

    async def _stop(self, key):
        self.epoch += 1
        if key[0] == "liquid":
            self.packed_layers = 0
        children = self.groups.pop(key, [])
        for child in children:
            if child.returncode is None:
                try:
                    child.kill()
                except ProcessLookupError:
                    pass
        await asyncio.gather(*(p.wait() for p in children))

    async def close(self):
        for key in list(self.groups):
            await self._stop(key)


def pack_liquid(model):
    """Prepack CPU BF16 language weights once, with the original forward as fallback."""
    backbone = getattr(getattr(model, "model", None), "model", None)
    stack = getattr(backbone, "language_model", None)
    if stack is None:
        return 0
    import torch

    ops = torch.ops.mkldnn
    if (
        not torch.backends.mkldnn.is_available()
        or not hasattr(ops, "_reorder_linear_weight")
        or not hasattr(ops, "_linear_pointwise")
    ):
        return 0

    def prepack(layer):
        with torch.inference_mode():
            weight = ops._reorder_linear_weight(layer.weight)
        original = layer.forward

        def forward(x):
            try:
                return ops._linear_pointwise(x, weight, None, "none", [], None)
            except (RuntimeError, NotImplementedError):
                layer.forward = original
                return original(x)

        layer.forward = forward

    packed = 0
    for layer in stack.modules():
        if (
            type(layer) is torch.nn.Linear
            and layer.bias is None
            and layer.weight.dtype == torch.bfloat16
            and layer.weight.device.type == "cpu"
        ):
            try:
                prepack(layer)
                packed += 1
            except (RuntimeError, NotImplementedError):
                continue
    return packed


def cache_question_tokens(tokenizer):
    """Reuse only the four fixed, state-independent question suffixes."""
    render = tokenizer.apply_chat_template

    @lru_cache(maxsize=4, typed=True)
    def suffix(**options):
        return tuple(render([{"role": "user", "content": ""}], **options))

    def tokenize(*args, **options):
        if (
            options.get("decision_part") == "question"
            and options.get("tokenize") is True
            and options.get("return_dict") is False
            and options.get("sanitize_control_tokens") is True
            and args == ([{"role": "user", "content": ""}],)
            and all(isinstance(v, (str, bool)) for v in options.values())
        ):
            return list(suffix(**options))
        return render(*args, **options)

    tokenizer.apply_chat_template = tokenize


def optimize_nemotron(model):
    config = getattr(getattr(model, "model", None), "config", None)
    if getattr(config, "model_type", None) != "ministral3":
        return
    import torch

    # This CPU runner supports packed masks with native grouped-query attention.
    if (
        torch.__version__.startswith("2.14.")
        and getattr(config, "_attn_implementation", None) == "sdpa"
    ):
        os.environ["TRANSFORMERS_SDPA_FORCE_GQA"] = "1"
    tokenizer = getattr(model, "tokenizer", None)
    if callable(getattr(tokenizer, "apply_chat_template", None)):
        cache_question_tokens(tokenizer)


async def worker(model_name, cpu_list):
    # Only the operator can supply this trusted runtime, never a tool argument.
    os.nice(10)
    os.sched_setaffinity(0, set(map(int, cpu_list.split(","))))
    sys.path.insert(0, os.getcwd())
    from local_service import fetch_local
    from zleap.sag2 import JevClient, JevConfig

    model = fetch_local(model_name)
    if model_name == "nemotron":
        optimize_nemotron(model)

    class Direct(JevClient):
        async def request(self, payload):
            result = model(payload["state"], payload["questions"])
            return {**result, "model": model_name}

    config = JevConfig(
        endpoint="http://localhost/unused/systemone",
        model=model_name,
        api_key="",
        max_attempts=1,
        max_concurrency=1,
    )
    scorer = Direct(config)
    packed = pack_liquid(model) if model_name == "liquid" else 0
    print("ready", packed, flush=True)
    for raw in sys.stdin.buffer:
        query, batch = json.loads(raw)
        hits, _ = await scorer.score(query, batch, [])
        by_id = {h["id"]: h["jev_score"] for h in hits}
        print(json.dumps([by_id[x["id"]] for x in batch], allow_nan=False), flush=True)


if __name__ == "__main__":
    asyncio.run(worker(*sys.argv[1:]))
