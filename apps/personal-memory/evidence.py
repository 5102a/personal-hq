"""Select complementary, independently readable sections from one visible snapshot."""

import re
from datetime import timedelta
from itertools import pairwise

from zleap.sag2.lexical import index_tokens


def window(items, limit):
    remaining = 24000
    for i, item in enumerate(items):
        remaining -= (
            len(item["text"]) + len(item["title"]) + sum(map(len, item["heading"]))
        )
        if i >= limit or remaining < 0:
            return i
    return len(items)


def prioritize(items, hits, mode):
    if mode == "wide":
        # Reorder only the original, character-budgeted response, keeping every reference.
        end = window(items, 20)

        def weight(i):
            early = hits[i].get("_priority")
            return 1 / (11 + i) + (1 / (10 + early) if early else 0)

        items[:end] = [items[i] for i in sorted(range(end), key=weight, reverse=True)]
    if mode == "recall":
        seeds = sorted(
            (i for i in range(8, len(items)) if "_priority" in hits[i]),
            key=lambda i: hits[i]["_priority"],
        )
        items[8:] = [items[i] for i in seeds] + [
            item for i, item in enumerate(items[8:], 8) if i not in seeds
        ]
        return 2 - len(seeds)
    return 0 if mode == "wide" else 2


_CHANGE = re.compile(r"(?:\b(?:mr|pr)\s*[!#]?|[!#])(\d{1,12})(?!\d)", re.IGNORECASE)
_REPO = re.compile(r"([a-z0-9_./-]+)\s+(?:mr|pr)\s*[!#]?\d+", re.IGNORECASE)
_NAMED = re.compile(r"《([^》\n]{2,80})》")
_FOLLOWUP = re.compile(r"上一条|上条|刚才|刚刚|前面|第一遍|前一条|之前.{0,10}(?:说|写)")
_REVISION = re.compile(
    r"有误|说错|是错|更正|纠正|撤回了?\s*(?:MR|PR|《)", re.IGNORECASE
)
_SUPPLEMENT = re.compile(r"撤回|改口|补充|漏了|追加|补齐|重新核|多出|更准确")
_ASOF = re.compile(
    r"截至|截止|当时|那时|原先|最初|历史版本|之前的|以前的|\d{1,2}[:：]\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{2}-\d{2}"
)


def linked(left, right, direct):
    repos = [set(_REPO.findall(s.casefold())) for s in (left, right)]
    if all(repos) and repos[0] != repos[1]:
        return False
    identified = False
    for pattern in (_CHANGE, _NAMED):
        a, b = (set(pattern.findall(text)) for text in (left, right))
        if a and b:
            if a != b or len(a) != 1:
                return False
            identified = True
    if identified or not direct:
        return identified

    def terms(text):
        text = re.sub(r"https?://\S+|/\S+/", " ", text)
        return set(
            re.findall(r"[a-z][a-z0-9_-]{3,}|[\u4e00-\u9fff]{4,}", text.casefold())
        ) - {"false", "true", "null", "status", "http", "https"}

    return len(terms(left) & terms(right)) >= 2


def followups(query, items, lookup, expand):
    if _ASOF.search(query) or not any(x["kind"] == "event" for x in items[:5]):
        return 0
    events = sorted(
        (d for d in lookup.values() if d.kind == "event"), key=lambda d: d.at
    )
    adjacent = {a.id: b.id for a, b in pairwise(events)}
    updates = []
    for d in reversed(events):
        if any(b.level for b in d.blocks):
            continue
        text = "".join(b.text for b in d.blocks)
        points_back = bool(_FOLLOWUP.search(text[:120]))
        if _REVISION.search(text[:400]) or (
            points_back and _SUPPLEMENT.search(text[:400])
        ):
            updates.append((d, text, points_back))
    wanted = set(_CHANGE.findall(query))
    for row in items[:5]:
        doc = lookup[row["document"]]
        if doc.kind != "event" or (
            wanted and not wanted.intersection(_CHANGE.findall(row["text"]))
        ):
            continue
        for nxt, text, points_back in updates:
            age = nxt.at - doc.at
            if doc.source != nxt.source or not timedelta(0) < age <= timedelta(days=1):
                continue
            direct = (
                points_back
                and adjacent.get(doc.id) == nxt.id
                and age <= timedelta(minutes=15)
            )
            if linked(row["text"], text, direct):
                break
        else:
            continue
        other = next((x for x in items if x["document"] == nxt.id), None)
        if other:
            if items.index(other) < items.index(row):
                continue
            items.remove(other)
        else:
            other = expand(nxt.id + ":" + nxt.blocks[0].id)
        items.insert(items.index(row), other)
        return 1
    return 0


def clause_groups(query):
    parts = re.split(r"[，,？?；;。]|以及|同时|分别", query)
    if len(parts) < 2:
        return []
    groups = []
    for part in parts[:8]:
        part = re.sub(
            r"(?:后|时)?(?:谁|如何|哪些|什么|怎么|为什么|是否|哪里|哪个|多少)",
            " ",
            part,
        )
        tokens = index_tokens(part)
        group = {
            w
            for w in tokens
            if len(w) > 1
            and w not in {"这个", "需要", "可以", "还有", "应该", "一下", "目前"}
        }
        # Preserve two-character terms split into single Han tokens.
        group.update(
            a + b
            for a, b in pairwise(tokens)
            if re.fullmatch(r"[\u4e00-\u9fff]{2}", a + b) and a + b in part
        )
        if len(group) >= 2:
            groups.append((part.strip(), group))
    return groups if len(groups) >= 2 else []


def clauses(query):
    return [group for _, group in clause_groups(query)]


def supports(row, terms):
    if row["kind"] != "knowledge":
        return False
    text = " ".join([*row["heading"], row["text"]]).casefold()
    return all(t in text for t in terms)


def cover(query, items, mode, extra, room):
    if not items or items[0]["kind"] != "knowledge":
        return 0
    if _ASOF.search(query) or _CHANGE.search(query) or _NAMED.search(query):
        room = 0
    groups = clauses(query)
    if not groups:
        return 0
    end = window(items, 20 if mode == "wide" else 10)
    missing = [g for g in groups if not any(supports(row, g) for row in items[:end])]
    moved = 0
    # A short missing clause needs another clause as evidence of the same subject.
    if room and missing:
        candidates = []
        for i, row in enumerate(items[end:], end):
            matched = [g for g in groups if supports(row, g)]
            if (
                len(matched) >= 2
                and any(g in missing for g in matched)
                and len(set.union(*matched)) >= 3
            ):
                candidates.append((-len(matched), groups[0] not in matched, i))
        if candidates:
            items.insert(3, items.pop(min(candidates)[2]))
            room -= 1
            moved += 1
    for terms in groups:
        if any(supports(row, terms) for row in items[:5]):
            continue
        # Never displace the first three predictions or a protected recall seed.
        end = window(items, 20 if mode == "wide" else 10)
        choices = []
        for i in range(5, end):
            if supports(items[i], terms):
                matched = [g for g in groups if supports(items[i], g)]
                choices.append(
                    (
                        -len(matched),
                        groups[0] not in matched,
                        items[i].get("liquid_rank", i + 1),
                        i,
                    )
                )
        found = min(choices)[-1] if choices else None
        if room and len(terms) >= 3 and (found is None or len(terms) >= 4):
            candidate = next(
                (row for row in extra(" ".join(sorted(terms))) if supports(row, terms)),
                None,
            )
            if candidate is not None:
                found = next(
                    (
                        i
                        for i, r in enumerate(items)
                        if r["document"] == candidate["document"]
                        and r.get("blocks") == candidate.get("blocks")
                    ),
                    None,
                )
                if found is None:
                    found = len(items)
                    items.append(candidate)
            elif found is None:
                found = next(
                    (i for i in range(end, len(items)) if supports(items[i], terms)),
                    None,
                )
        if found is not None and found >= end:
            items.insert(8, items.pop(found))
            room -= 1
            moved += 1
        elif found is not None:
            items.insert(3 + moved, items.pop(found))
            moved += 1
        if moved == 2:
            break
    return moved
