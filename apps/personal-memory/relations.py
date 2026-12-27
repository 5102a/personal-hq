"""Bounded reference inference, concept matching and explicit cross-source edges."""

import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from reference import document_titles, resolve, unique

_RELATIVE = re.compile(
    r"(昨天|昨日|前天|今天|上次|之前|刚才|上回|此前|刚刚)(?:的)?(?:这|那)?一?[份个条项篇]?(需求|任务|方案|文档|工单|会议|MR|PR)",
    re.IGNORECASE,
)
_ZONE = timezone(timedelta(hours=8))


def relative_day(query):
    if _RELATIVE.search(query):
        return datetime.now(_ZONE).date()


def infer_subject(query, docs, until, today, context):
    match = _RELATIVE.search(query)
    if not match:
        return "unresolved", [], []
    when, kind = match.groups()
    if context:
        names = unique(
            title
            for text in context
            for title in document_titles(text)
            if kind == "文档" or title.endswith(kind)
        )
        if len(names) > 1:
            return "ambiguous", [], []
        return ("inferred", names, []) if names else ("unresolved", [], [])
    days = {"今天": 0, "昨天": 1, "昨日": 1, "前天": 2}
    anchor = until or today
    if when in days and anchor.toordinal() <= days[when]:
        return "unresolved", [], []
    date = anchor - timedelta(days=days[when]) if when in days else None
    # The latest matching day must identify a single subject across sources.
    found = []
    origins = []
    latest = None
    for doc in docs:
        day = doc.at.astimezone(_ZONE).date()
        if day > (until or today) or (date and day != date):
            continue
        if latest and day < latest:
            break
        body = doc.title + "\n" + "\n".join(b.text for b in doc.blocks[:4])
        if kind.casefold() not in body.casefold():
            continue
        state, names = resolve("那个" + kind, [body])
        if state == "change_hint":
            continue
        if state == "ambiguous":
            return state, [], []
        if not names and kind in ("方案", "文档"):
            names = [
                t for t in document_titles(body) if kind == "文档" or t.endswith(kind)
            ]
            if (
                not names
                and doc.source == "docx"
                and doc.title.endswith(kind)
                and 4 <= len(doc.title) <= 48
            ):
                names = [doc.title]
        if not names:
            names = re.findall(r"[《「“]([^》」”\n]{2,44}" + kind + r")[》」”]", body)
        if names:
            latest = day
            found.extend(names)
            origins.append(doc.id)
    names = unique(found)
    if len(names) > 1:
        return "ambiguous", [], []
    return ("inferred", names, origins) if names else ("unresolved", [], [])


# A concept is counted at most once per passage, regardless of synonym frequency.
_CONCEPTS = (
    ("值班", "轮值", "oncall", "on-call", "当班", "谁在岗"),
    ("故障", "异常", "报障", "事故", "出问题", "报错", "宕机"),
    ("排障", "定位问题", "排查", "故障诊断", "troubleshooting"),
    ("标准作业程序", "操作手册", "操作规程", "操作步骤", "sop", "操作流程"),
    ("研发流程", "研发生命周期", "软件开发生命周期", "sdlc"),
    ("ci/cd", "cicd", "持续集成", "持续交付", "流水线", "pipeline"),
    ("构建", "打包", "编译", "build"),
    ("发布", "上线", "发版", "部署", "投产", "deploy", "release"),
    ("回滚", "回退", "恢复上一版", "撤版", "rollback"),
    ("审批", "审核", "批复", "签核"),
    ("负责人", "责任人", "谁负责", "谁跟进", "owner"),
    ("需求文档", "产品需求说明", "prd"),
    ("合并请求", "拉取请求", "merge request", "pull request", "mr", "pr"),
    ("灰度", "分批放量", "小流量", "金丝雀", "canary"),
    ("限流", "请求频率限制", "流量限制", "rate limit"),
    ("超时", "响应过慢", "timeout"),
    ("费用", "计费", "收费", "扣费", "花费", "资费"),
    ("额度", "配额", "限额", "quota"),
    ("登录", "登陆", "登入", "sign in"),
    ("权限", "访问控制", "鉴权", "授权"),
    ("结论", "决策", "定案", "拍板", "最终决定"),
)
_TERMS = {term: i for i, group in enumerate(_CONCEPTS) for term in group}
_PATTERN = re.compile(
    "|".join(
        r"(?<![a-z0-9])" + re.escape(t) + r"(?![a-z0-9])"
        if t.isascii()
        else re.escape(t)
        for t in sorted(_TERMS, key=len, reverse=True)
    )
)


def concepts(text):
    return {_TERMS[t] for t in _PATTERN.findall(text.casefold())}


_ID = re.compile(
    r"(?<![a-z0-9])(?:[a-z]{2,12}-\d{2,12}|(?:需求|工单|任务|mr|pr)\s*[!#]\s*\d{1,12})(?![a-z0-9])",
    re.IGNORECASE,
)
_TITLE = re.compile(r"《([^》\n]{3,64})》")
_LINK = re.compile(r"/(?:docx|wiki|base)/([a-zA-Z0-9]{8,48})(?![a-zA-Z0-9])")


def identifiers(text):
    for v in _ID.findall(text):
        yield "id:" + re.sub(r"\s+", "", v).casefold()
    for v in _TITLE.findall(text):
        yield "title:" + v.strip().casefold()
    for v in _LINK.findall(text):
        yield "link:" + v


class Relations:
    def __init__(self, rows, parents):
        self.rows = rows
        self.postings = defaultdict(list)
        self.edges = defaultdict(dict)
        self.keys = {}
        self.outgoing = defaultdict(dict)
        self.titles = defaultdict(dict)
        for key, row in rows.items():
            doc = parents[row["source_id"]][0]
            ids = set(identifiers(row["full_doc"]))
            self.keys[key] = sorted(ids)
            # An unquoted display title is a destination, never a link to its peers.
            if len(self.outgoing[doc]) < 32:
                for ref in self.keys[key][:8]:
                    self.outgoing[doc].setdefault(ref, key)
            title = row["title"].split(" / ", 1)[0].strip("《》 ")
            if 4 <= len(title) <= 64:
                self.titles["title:" + title.casefold()].setdefault(doc, key)
            for term in ids:
                edges = self.edges[term]
                if len(edges) < 13:
                    edges.setdefault(doc, key)
            for term in concepts(row["full_doc"]):
                self.postings[term].append(key)

    def semantic(self, query, visible):
        if not self.rows:
            return []
        matched = defaultdict(float)
        targets = concepts(query)
        for term in sorted(targets):
            keys = self.postings.get(term, ())
            weight = 1 / (1 + len(keys) / len(self.rows))
            for key in keys:
                matched[key] += weight
        # Multiple concepts require at least two matches.
        return [
            k
            for k in sorted(matched, key=matched.get, reverse=True)
            if (len(targets) < 2 or matched[k] > 1) and visible(k)
        ][:16]

    def walk(self, query, seeds, visible):
        start = set(identifiers(query))
        explore = bool(
            re.search(r"关联|相关讨论|执行结果|决策过程|来龙去脉|后续进展", query)
        )
        if not start and not explore:
            return {}
        if explore and not start:
            for k in seeds[:2]:
                start.update(self.keys[k])
        # Follow citations toward their targets before considering backlinks.
        rest = _TITLE.sub("", query).casefold()
        pairs = {rest[i : i + 2] for i in range(len(rest) - 1)}

        def priority(ref):
            return (ref not in self.titles, -sum(pair in ref for pair in pairs), ref)

        found = {}
        seen = set()
        for depth in (1, 2, 3, 4):
            # Reserve capacity for deeper paths even when a node has many backlinks.
            frontier = set()
            capacity = depth * 4
            for term in sorted(start - seen, key=priority):
                if len(found) >= capacity:
                    break
                seen.add(term)
                targets = self.titles.get(term)
                matches = targets or self.edges.get(term, {})
                if len(matches) > 12:
                    continue
                for doc, key in matches.items():
                    if not visible(key):
                        continue
                    # Keep the section containing the next citation, even late in a document.
                    if targets:
                        links = {
                            ref: k
                            for ref, k in self.outgoing[doc].items()
                            if ref not in seen
                            and visible(k)
                            and (ref in self.titles or len(self.edges[ref]) > 1)
                        }
                        if links:
                            link = min(links, key=priority)
                            witness = links[link]
                            found.setdefault(witness, depth)
                            frontier.update(links)
                    else:
                        frontier.update(self.keys[key])
                    if len(found) < capacity:
                        found.setdefault(key, depth)
                    if len(found) >= capacity:
                        break
            start = frontier
            if not start:
                break
        return found
