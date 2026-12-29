"""Cross-source candidate fusion for a prevalidated collection."""

import re
from collections import defaultdict
from datetime import date, timedelta
from itertools import islice

from compact import CLOCK, CORRECTION, DAY, matches, message_times, record_label
from compact import terms as tokens
from evidence import clause_groups
from relations import Relations
from snapshot import MemoryErrorCode

_HISTORY = re.compile(
    r"历史|曾经|当时|之前|旧版|旧规则|原先|最初|变更|废止|过期|撤销|截至|截止|定稿|复盘"
)
_CUTOFF = re.compile(r"(?:截至|截止到?)\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})(?!\d)")
_EXPIRED = re.compile(r"已(?:经)?(?:作废|废止|失效|被替代|废弃)|不再生效|仅供历史参考")
_ENTITY = re.compile(
    r"(?<![\w./-])[a-zA-Z][a-zA-Z0-9_.-]{3,}(?![a-zA-Z0-9_.-])", re.ASCII
)
_SPEAKER = re.compile(r"^\d{4}-\d\d-\d\d \d\d:\d\d (.+)$")
_DOCUMENT = re.compile(
    r"文档|复盘|日报|周报|汇总|纪要|手册|台账|母版|修订号|章节|附录|索引|\brev\s*\d+",
    re.IGNORECASE,
)
_CONVERSATION = re.compile(
    r"群里|群内|原话|对话|回复|消息|聊天|当时说|发言|讨论|\bpost\b", re.IGNORECASE
)


def cutoff(text):
    match = _CUTOFF.search(text)
    if match:
        try:
            return date(*map(int, match.groups()))
        except ValueError as exc:
            raise MemoryErrorCode("INVALID_ARGUMENT") from exc


def cutoff_minute(text):
    day = _CUTOFF.search(text)
    if day:
        clock = CLOCK.match(text[day.end() :].lstrip("日 T"))
        if clock:
            return int(clock[1]), int(clock[2])


def after_cutoff(doc, day, minute):
    if not day:
        return False
    at = doc.at
    return at.date() > day or (
        at.date() == day and minute is not None and (at.hour, at.minute) > minute
    )


class Channels:
    def __init__(self, index, parents, docs, owners):
        self.rows = index.rows
        self.parents = parents
        self.docs = docs
        self.owners = owners
        self.relations = Relations(self.rows, parents)
        self.first = {}
        self.by_day = defaultdict(list)
        self.records = {}
        self.record_sections = defaultdict(list)
        self.nearby = defaultdict(list)
        threads = defaultdict(list)
        self.boundaries = defaultdict(list)
        previous = None
        self.entities = defaultdict(list)
        for key, row in self.rows.items():
            doc = self.doc(key)
            if doc.source == "base":
                if doc.id not in self.first:
                    label = record_label(doc)
                    if label:
                        self.records[doc.id] = tokens(label)
                if doc.id in self.records:
                    self.record_sections[doc.id].append(key)
            if (
                doc.id not in self.first
                and doc.kind == "event"
                and doc.source == "agent"
            ):
                self.by_day[doc.at.month, doc.at.day].append(key)
                threads[owners[doc.id], doc.origin].append(key)
            self.first.setdefault(doc.id, key)
            parent = parents[row["source_id"]]
            if previous and previous[0] == parent[0] and previous != parent:
                self.boundaries[previous].append(key)
                self.boundaries[parent].append(key - 1)
            previous = parent
            for word in dict.fromkeys(_ENTITY.findall(row["content"])):
                if len(self.entities[word.casefold()]) < 9:
                    self.entities[word.casefold()].append(key)
        for keys in threads.values():
            keys.sort(key=lambda k: self.doc(k).at)
            for i, key in enumerate(keys):
                for other in keys[i + 1 : i + 4]:
                    if self.doc(other).at - self.doc(key).at > timedelta(minutes=4):
                        break
                    self.nearby[key].append(other)
                    self.nearby[other].append(key)

    def doc(self, key):
        return self.docs[self.parents[self.rows[key]["source_id"]][0]]

    def record_hits(self, text):
        """Gather fields for matching objects even when headings are far away."""
        wanted = tokens(CLOCK.sub(" ", DAY.sub(" ", text)))
        day = cutoff(text)
        minute = cutoff_minute(text)
        subjects = []
        for name, subject in self.records.items():
            if after_cutoff(self.docs[name], day, minute):
                continue
            shared = subject & wanted
            if len(shared) >= 2 or any(t.isascii() and len(t) >= 4 for t in shared):
                subjects.append((len(shared), name))
        keys = []
        for _, name in sorted(subjects, reverse=True)[:4]:
            fields = wanted - self.records[name]
            keys.extend(
                sorted(
                    self.record_sections[name],
                    key=lambda k: -len(fields & tokens(self.rows[k]["content"])),
                )[:4]
            )
        return keys

    def dialogue(self, query, seeds, visible):
        """Add time and conversation evidence before the lexical shortlist is cut."""
        days, minutes = message_times(query)
        if not minutes and not _CONVERSATION.search(query):
            # Keep document candidates in lexical order when a date is a report date.
            if _DOCUMENT.search(query) and any(
                self.doc(k).kind == "knowledge" or self.doc(k).source == "base"
                for k in seeds[:8]
            ):
                return {}
            if not days and not any(self.doc(k).kind == "event" for k in seeds[:4]):
                return {}
        wanted = tokens(CLOCK.sub(" ", DAY.sub(" ", query)))
        weights = {}
        current = re.search("最新|最终|现在|现行|最后|改口|更正", query)

        def content(k):
            return self.rows[k]["content"]

        overlaps = {}

        def overlap(k):
            if k not in overlaps:
                overlaps[k] = len(wanted & tokens(content(k)))
            return overlaps[k]

        for i, day in enumerate(days):
            end = days[i + 1].start() if i + 1 < len(days) else len(query)
            clocks = (
                minutes if len(days) == 1 else message_times(query[day.end() : end])[1]
            )
            for key in self.by_day[int(day[2]), int(day[3])]:
                at = self.doc(key).at
                if not matches(day, at.date()) or not visible(key):
                    continue
                if (at.hour, at.minute) in clocks:
                    weights[key] = 75
                elif overlap(key) >= 2:
                    weights.setdefault(key, 13)

        for key in seeds[:8]:
            first = self.first[self.doc(key).id]
            doc = self.doc(first)
            if doc.kind != "event" or doc.source != "agent" or not visible(first):
                continue
            if not days and (doc.at.hour, doc.at.minute) in minutes and overlap(key):
                weights[first] = 45
            elif first in self.nearby and overlap(key) >= 2:
                weights.setdefault(first, 0)

        # Preserve separate, timestamped references. Never merge a later reply
        # into the message whose wording the user asked about.
        def priority(k):
            return weights[k], overlap(k), self.doc(k).at if current else 0

        anchors = sorted(weights, key=priority, reverse=True)
        for key in anchors[:4]:
            for other in self.nearby.get(key, ()):
                if not visible(other):
                    continue
                text = content(other).strip()
                later = self.doc(other).at > self.doc(key).at
                correction = later and CORRECTION.search(text)
                continuation = re.match(r"^(?:更正|纠正|不对|改为|改成|撤回)", text)
                if not overlap(other) and not (
                    correction and (self.doc(key).origin or continuation)
                ):
                    continue
                if correction:
                    bonus = 32 if current and not minutes else 19
                else:
                    bonus = 9
                weights[other] = max(weights.get(other, 0), bonus)
        # Zero-weight anchors help locate replies but must not displace direct hits.
        return {
            k: weights[k]
            for k in sorted(weights, key=priority, reverse=True)[:12]
            if weights[k]
        }

    def neighbors(self, refs):
        if not refs:
            return []
        ids = [ref.split(":")[1] for ref in refs]
        last = self.docs[ids[-1]]
        if last.source == "base":
            # Neighboring table records may belong to entirely different objects.
            return self.record_sections.get(last.id, [])
        if last.kind != "event" or last.source != "agent":
            return []
        speaker = _SPEAKER.match(last.title)
        found = []
        for doc in self.docs.values():
            if (
                doc.id in ids
                or doc.kind != "event"
                or doc.source != last.source
                or self.owners[doc.id] != self.owners[last.id]
                or not timedelta(0) <= doc.at - last.at <= timedelta(hours=1)
            ):
                continue
            if speaker and not doc.title.endswith(" " + speaker[1]):
                continue
            key = self.first[doc.id]
            if len(self.rows[key]["content"].strip()) >= 16:
                found.append(key)
        return sorted(found, key=lambda k: self.doc(k).at)[:8]

    def linked(self, seeds, visible):
        # Each hop follows a rare shared identifier and cannot revisit a passage.
        seen = set(seeds)

        def expand(frontier):
            for key in frontier:
                for word in _ENTITY.findall(self.rows[key]["content"]):
                    matches = self.entities[word.casefold()]
                    if 2 <= len(matches) <= 6:
                        for hit in matches:
                            if hit not in seen and visible(hit):
                                seen.add(hit)
                                yield hit

        links = []
        for _ in range(2):
            seeds = list(islice(expand(seeds), 6))
            links.extend(seeds)
        return links

    def combine(
        self,
        view,
        request,
        direct,
        limit,
        metrics,
        original=None,
        anchors=(),
        origins=(),
        records=(),
    ):
        text = request.query
        historical = bool(_HISTORY.search(text))
        until = cutoff(text)
        minute = cutoff_minute(text)

        def normalized(value):
            return re.sub(r"<[^>]*>|[\s?？。！!]+", "", value).casefold()

        question = normalized(original or text)

        def visible(k):
            doc = self.doc(k)
            if after_cutoff(doc, until, minute):
                return False
            # Quoted prompts in an imported conversation are not independent evidence.
            return (
                doc.kind != "event" or normalized(self.rows[k]["content"]) != question
            )

        def select(q, n):
            expr = view.match_query(q)
            return (
                [h["id"] for h in view.retrieve(expr, set(), n) if visible(h["id"])]
                if expr
                else []
            )

        raw = [h["id"] for h in direct if visible(h["id"])]
        if until:
            raw = select(text, view.total)[:limit]
        context = list(filter(visible, self.neighbors(request.context_refs)))
        terms = set(_ENTITY.findall(text))
        phrases = clause_groups(text)
        groups = [select(part, 16) for part, _ in phrases]
        entities = select(" ".join(sorted(terms)), 32) if terms else []
        related = self.linked(raw[:4], visible)
        semantic = self.relations.semantic(text, visible)
        chain = self.relations.walk(original or text, raw, visible)
        inferred = []
        if metrics.get("resolution") == "inferred" and anchors:
            subject = anchors[0].casefold()
            # Retain the exact passage that supplied the subject, not just its wording.
            sources = set(origins)
            if sources:
                inferred = [
                    k
                    for k, row in self.rows.items()
                    if self.doc(k).id in sources
                    and visible(k)
                    and subject in row["full_doc"].casefold()
                ][:2]
            inferred = list(
                dict.fromkeys(
                    inferred
                    + [
                        k
                        for k in select(subject, 64)
                        if subject in self.rows[k]["full_doc"].casefold()
                    ]
                )
            )[:4]

        def parent(k):
            return self.parents[self.rows[k]["source_id"]]

        def expired(k):
            return not historical and bool(
                _EXPIRED.search(
                    self.rows[k]["title"] + " " + self.rows[k]["content"][:240]
                )
            )

        def unique(keys):
            result = {}
            for k in keys:
                result.setdefault(parent(k), k)
            return list(result.values())

        references = unique(
            k
            for k in raw
            if self.doc(k).source == "docx"
            and (historical or "archive" not in self.owners[self.doc(k).id])
            and not expired(k)
        )
        roles = []
        if raw and re.search(r"谁|职责|分工|负责人", text):
            relevant = set(select(text, view.total))
            for k in dict.fromkeys(
                raw + select("责任分工 职责划分 最终授权 责任主体", 32)
            ):
                if k not in relevant:
                    continue
                if (
                    self.doc(k).source == "docx"
                    and not expired(k)
                    and (historical or "archive" not in self.owners[self.doc(k).id])
                    and re.search(
                        r"责任分工|职责分工|责任主体|职责划分|最终授权",
                        self.rows[k]["content"],
                    )
                ):
                    roles.append(k)
        # Long reports contain incidental identifiers. Reserve slots only for focused links.
        bridges = [k for k in related if len(self.rows[k]["content"]) <= 200]
        adjacent = []
        if references and phrases:
            for k in self.boundaries[parent(references[0])]:
                body = self.rows[k]["content"].casefold()
                if (
                    visible(k)
                    and not expired(k)
                    and any(sum(t in body for t in words) >= 2 for _, words in phrases)
                ):
                    adjacent.append(k)
        # Keep three model-ranked positions in the default ten-section window.
        primary = unique(
            context[:4] + roles[:1] + references[:5] + adjacent + bridges[:2]
        )[:7]
        # Preserve one witness per explicit hop, without expanding the result limit.
        steps = {}
        for k, depth in chain.items():
            if not expired(k):
                steps.setdefault(depth, k)
        if steps or inferred:
            primary = unique(inferred[:2] + list(steps.values()) + primary)[:7]
        weights = defaultdict(float)
        for lane, weight in [
            (raw, 2.0),
            (inferred, 4.0),
            (chain, 1.6),
            (semantic, 0.65),
            (context, 1.4),
            (entities, 0.5),
            (related, 0.9),
            (roles, 0.7),
            (references, 0.75),
            (adjacent, 0.7),
            *((g, 0.55) for g in groups),
        ]:
            for i, k in enumerate(lane):
                weights[k] += weight / (12 + i)
        if raw and not historical and re.search("当前|最新|现在|现任|生效", text):
            newest = max(self.doc(k).at for k in raw[:40])
            for k in raw[:40]:
                age = (newest - self.doc(k).at).days
                weights[k] += 0.008 / (1 + age / 30)
        ranked = sorted(weights, key=lambda k: (expired(k), -weights[k]))
        order = list(
            dict.fromkeys(
                ranked[:8] + primary + list(chain)[:6] + semantic[:4] + ranked
            )
        )[:limit]
        dialogue = {}
        if request.mode == "fast" and request.compact:
            dialogue = self.dialogue(original or text, raw, visible)
            if dialogue or records:
                # Preserve the leading non-chat candidates before truncation.
                first = [k for k, weight in dialogue.items() if weight >= 45]
                fields = unique(k for k in records if visible(k) and not expired(k))
                fields = unique(
                    [k for k in context if self.doc(k).source == "base"] + fields
                )
                order = list(
                    dict.fromkeys([*first, *order[:8], *fields, *dialogue, *order])
                )[:limit]
        priority = {parent(k): i + 1 for i, k in enumerate(primary)}
        metrics["routes"] = {
            "direct": len(raw),
            "semantic": len(semantic),
            "inferred": len(inferred),
            "hops": max(chain.values(), default=0),
            "clauses": len(groups),
            "entities": len(entities),
            "context": len(context),
            "linked": len(related),
            "adjacent": len(adjacent),
            "sources": len(references),
        }
        metrics["temporal"] = (
            "as_of" if until else "historical" if historical else "current"
        )
        original = {h["id"]: h for h in direct}
        return [
            {
                **original.get(k, self.rows[k]),
                "hop": chain.get(k, 0),
                "_support": priority.get(parent(k)),
                "_expired": expired(k),
                "_dialogue_weight": dialogue.get(k, 0),
            }
            for k in order
        ]


def preserve(items, rows, metrics):
    support = {}
    outdated = set()
    dialogue = {}
    for row in rows:
        if row.get("_dialogue_weight"):
            dialogue[row["source_id"]] = row["_dialogue_weight"]
        if row.get("_support"):
            support[row["source_id"]] = row["_support"]
        if row.get("_expired"):
            outdated.add(row["source_id"])

    def key(item):
        return item["document"] + ":" + item["block"]

    for item in items:
        if key(item) in dialogue:
            item["_dialogue_weight"] = dialogue[key(item)]
    if outdated:
        items.sort(key=lambda i: key(i) in outdated)
        for item in items:
            if key(item) in outdated:
                item["temporal_state"] = "obsolete"
    anchors = sorted(
        (i for i in items if key(i) in support and key(i) not in outdated),
        key=lambda i: support[key(i)],
    )
    protected = [i for i in items if key(i) not in outdated][:3]
    for item in anchors:
        if item not in protected:
            protected.append(item)
    metrics["protected_seeds"] = len(anchors)
    ids = {key(item) for item in protected}
    items[:] = protected + [item for item in items if key(item) not in ids]
