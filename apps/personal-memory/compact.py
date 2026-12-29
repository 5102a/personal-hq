"""Select bounded excerpts only from the current query's authorized evidence."""

import math
import re
from collections import Counter
from datetime import date

DAY = re.compile(
    r"(?<!\d)(?:(20\d\d)[./年-])?(1[0-2]|0?[1-9])[./月-](3[01]|[12]\d|0?[1-9])日?(?!\d)"
)
COVER = re.compile(r"覆盖(?:范围|时间|区间|日期|日)?[：:\s]+(20\d\d-\d\d-\d\d)(?!\d)")
CHANGE = re.compile(
    r"改[为成回用期]|更正|纠偏|误判|推翻|作废|撤回|修正|不再|改口|取消|定稿|最终|调整为|最新结论|新口径"
)
VERSION = re.compile(
    r"改|变|最[后终初新]|更正|撤|此前|后来|旧|之前|确认|冲突|纠偏|原[来定先]"
)
FIELD = re.compile(r"[a-z][a-z0-9]*_[a-z0-9_]+", re.IGNORECASE)
DETAIL = re.compile(r"字段|名称|编号|叫什么|哪个|哪项|哪种|多少|几条|哪些|步骤|依次")
CLOCK = re.compile(r"(?<!\d)([01]?\d|2[0-3])[:：点时]([0-5]\d)分?(?!\d)")
CORRECTION = re.compile(
    r"更正|纠正|改口|推翻|撤回|作废|不再|取代|改成|改为|最终|定稿|以此为准"
)
NAME = re.compile(
    r"^(?:(?:[一-龥]{0,8}(?:名称|标题))|条目|主题|对象|name|title)[：:\s]+",
    re.IGNORECASE,
)
NUMBER = re.compile(
    r"^(?:[一-龥]{0,8}(?:ID|编号)|单号)[：:\s]+[\w.-]{1,40}$", re.IGNORECASE
)
REPORT = re.compile(r"日报|周报|月报|每日汇总|那份汇总")
HISTORY = re.compile(r"原先|初版|当时|此前|原来|替换前|最初|更正前")


def record_label(doc):
    """A Base import can span sections. Use only a unique, explicit row identity."""
    if doc.source != "base":
        return ""
    names, numbers = set(), set()
    for block in doc.blocks:
        if block.level:
            continue
        for line in block.text.splitlines():
            line = line.strip()
            if NAME.match(line):
                names.add(line)
            elif NUMBER.fullmatch(line):
                numbers.add(line)
    if len(names) > 1:
        return ""
    name = next(iter(names), "")[:66]
    number = next(iter(numbers)) if len(numbers) == 1 else ""
    return " · ".join(filter(None, (name, number)))


def table_header(rows, best):
    """Find a Markdown table header without crossing a table boundary."""
    if rows[best][0].count("|") < 2:
        return None
    for i in range(best - 1, 0, -1):
        line = rows[i][0]
        if line.count("|") < 2:
            break
        if re.fullmatch(r"[|:\s-]+", line) and "-" in line:
            if rows[i - 1][0].count("|") == rows[best][0].count("|"):
                return i - 1
            break
    return None


def message_times(text):
    # Do not interpret decimal measurements or a dotted version as a calendar day.
    days = [m for m in DAY.finditer(text) if "." not in m[0] or m[1]]
    minutes = {(int(m[1]), int(m[2])) for m in CLOCK.finditer(text)}
    return days, minutes


def coverage(doc):
    if doc.kind != "knowledge":
        return None
    days = set()
    for line in "\n".join(b.text for b in doc.blocks[:5]).splitlines()[:5]:
        match = COVER.search(line)
        if not match:
            continue
        try:
            day = date.fromisoformat(match[1])
        except ValueError:
            return None
        # Never reduce a multi-day report to its first day.
        for other in DAY.finditer(line, match.end()):
            if not matches(other, day):
                return None
        days.add(day)
    return days.pop() if len(days) == 1 else None


def matches(match, day):
    return (not match[1] or int(match[1]) == day.year) and (
        int(match[2]),
        int(match[3]),
    ) == (day.month, day.day)


def mentions_day(found, days):
    return any(
        int(m[2]) == int(found[2])
        and int(m[3]) == int(found[3])
        and (not m[1] or not found[1] or m[1] == found[1])
        for m in days
    )


def terms(text):
    words = set()
    for word in re.findall(r"[a-z0-9_]+|[一-龥]+", text.casefold()):
        if word.isascii():
            if len(word) > 1:
                words.add(word)
        else:
            words.update(word[i : i + 2] for i in range(len(word) - 1))
    return words


def select(query, items, documents, limit, *, context_refs=()):
    """Rank passages and their surrounding corrections without changing the source refs."""
    wanted = terms(query)
    days, minutes = message_times(query)
    by_title = REPORT.search(query) and not re.search("覆盖|统计日|发生日", query)
    historical = HISTORY.search(query)
    if minutes and any(item.get("_dialogue_weight") for item in items):
        wanted = terms(CLOCK.sub(" ", DAY.sub(" ", query)))
    version = bool(VERSION.search(query))
    details = bool(DETAIL.search(query) or FIELD.search(query))
    multiple = len(days) > 1 or query.count("？") + query.count("?") > 1
    budget = (
        1290
        + 290 * version
        + 130 * details
        + 290 * multiple
        + 110 * any(k.isascii() for k in wanted)
    )
    remaining = budget
    frequency = Counter()
    count = 0
    candidates = []
    labels = {}
    topic = terms(CLOCK.sub(" ", DAY.sub(" ", query)))
    focused = {ref.split(":")[1] for ref in context_refs}
    for rank, item in enumerate(items):
        doc = documents[item["document"]]
        covered = coverage(doc)
        title = item["title"][:72]
        label = ""
        if doc.source == "base":
            if doc.id not in labels:
                labels[doc.id] = record_label(doc)
            label = labels[doc.id]
        path = [
            h for h in item.get("heading", []) if not re.fullmatch(r"第\s*\d+\s*节", h)
        ]
        suffix = " / ".join(filter(None, (label, " / ".join(path[-2:])[:66])))
        if suffix and suffix not in title:
            title += " / " + suffix
        hits = terms(DAY.sub("", title) if covered else title) & wanted
        aligned = any(matches(m, covered) for m in days) if covered else False
        prior = 10 / (rank + 1) ** 0.68 + min(12, 2 * len(hits))
        shared = terms(label) & topic
        if label and not minutes:
            prior += min(36, 7 * len(shared)) if shared else -12
        if days and by_title and (published := DAY.match(title)):
            prior += 25 if mentions_day(published, days) else -8
        elif days and covered:
            prior += 17 if aligned else -7
        if doc.kind == "event" and doc.source == "agent":
            prior += item.get("_dialogue_weight", 0) - 4
        lines = [x.strip() for x in item["text"].splitlines() if x.strip()]
        # Object identity is already scored in the label. Rank its sections by field.
        fields = wanted - shared if shared else wanted
        rows = [(line, terms(line) & fields) for line in lines]
        if shared and any(hits for _, hits in rows):
            prior += 12
        if doc.id in focused and doc.source == "base" and any(hits for _, hits in rows):
            prior += 42
        count += len(rows)
        for _, tokens in rows:
            frequency.update(tokens)
        candidates.append((item, title, covered, prior, rows))

    weights = {
        k: min(6, 1 + math.log((count + 1) / (1 + n))) for k, n in frequency.items()
    }

    def score(row):
        line, tokens = row
        value = sum(weights[k] + 10 * k.isascii() for k in sorted(tokens))
        if tokens and CHANGE.search(line):
            value += 16 if version else 4
        if historical and tokens and re.search("原先|初版|原定|旧口径|纠正|更正", line):
            value += 8
        if details and FIELD.search(line):
            value += 10
        if re.match(r"^(?:来源|覆盖|核实时间)", line):
            value -= 23
        for found in DAY.finditer(line):
            if mentions_day(found, days):
                value += 18
                if by_title and found.start() == 0:
                    value += 15
                break
        return value

    ranked = []
    for item, title, covered, prior, rows in candidates:
        if not rows:
            continue
        if item["kind"] == "decision":
            prior += 4

        best = max(range(len(rows)), key=lambda n: score(rows[n]))
        ranked.append(
            (
                item.get("temporal_state") == "obsolete",
                -(prior + score(rows[best])),
                item,
                title,
                covered,
                rows,
                best,
            )
        )

    selected, seen = [], set()
    for _, _, item, title, covered, rows, best in sorted(ranked, key=lambda r: r[:2]):
        if len(selected) >= limit:
            break
        room = remaining - len(title) - (10 if covered else 0)
        if room < 32:
            break
        line = rows[best][0]
        key = (title, covered, " ".join(item["text"].split()))
        if key in seen:
            continue
        seen.add(key)
        keep = {best}
        window = 380 if item.get("_dialogue_weight", 0) >= 60 else 214
        if item["source"] == "base":
            window = 280 if multiple or version else 196
        spare = min(room, max(window, len(line))) - len(line)
        header = table_header(rows, best)
        if header is not None and len(rows[header][0]) + 1 <= room - len(line):
            keep.add(header)
            spare -= len(rows[header][0]) + 1
        if (
            best
            and line.startswith(("最新结论", "新口径"))
            and rows[best - 1][0].startswith(("旧结论", "旧口径"))
        ):
            spare = min(room - len(line), max(spare, len(rows[best - 1][0]) + 1))
        neighbors = [best - 1, best + 1, best + 2, best - 2]
        if item["source"] == "base":
            # Recover complementary fields in this record, never from a sibling row.
            fields = sorted(
                (i for i, (_, hits) in enumerate(rows) if i != best and hits),
                key=lambda i: -score(rows[i]),
            )
            neighbors = fields[:3] + neighbors
        for n in neighbors:
            if n in keep or header is not None:
                continue
            if 0 <= n < len(rows):
                neighbor, tokens = rows[n]
                if len(neighbor) + 1 <= spare and (
                    neighbor.startswith(("旧结论", "旧口径"))
                    or tokens
                    or len(neighbor) < 90
                    or CHANGE.search(neighbor)
                ):
                    keep.add(n)
                    spare -= len(neighbor) + 1
        text = "\n".join(rows[n][0] for n in sorted(keep))
        if len(text) > room:
            # Center long single blocks on the most distinctive matching term.
            overlap = rows[best][1]
            key_term = max(
                sorted(overlap), key=lambda k: weights[k] + 10 * k.isascii(), default=""
            )
            pos = text.casefold().find(key_term)
            start = max(0, min(pos - room // 2, len(text) - room + 2))
            text = (
                ("…" if start else "")
                + text[start : start + room - 2]
                + ("…" if start + room - 2 < len(text) else "")
            )
        excerpt = {
            k: item[k]
            for k in (
                "ref",
                "document",
                "revision",
                "source",
                "kind",
                "index_task",
                "temporal_state",
                "blocks",
            )
            if k in item
        }
        excerpt.update(title=title, text=text)
        if covered:
            excerpt["coverage_date"] = covered.isoformat()
        selected.append(excerpt)
        remaining -= len(title) + len(text) + (10 if covered else 0)
    return selected, {"budget_chars": budget, "excerpt_chars": budget - remaining}
