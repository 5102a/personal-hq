"""Conservative reference resolution from authorized, ordered evidence only."""

import re

_POINTER = r"(?:这|那|上次|刚才|之前|刚刚|它|(?<!应)该)(?:的)?(?:这|那)?一?[个次份场条项篇]?\s*"
_MR = r"(?:MR(?![a-z])|PR(?![a-z])|合并请求|拉取请求)"
_OBJECT = re.compile(
    _POINTER + "(" + _MR + r"|需求|任务|工单|文档|方案|会议|分支|模型)", re.IGNORECASE
)
_CHANGE = re.compile(
    r"(?<![A-Za-z])(?:MR|PR|合并请求|拉取请求)\s*[!#]?\s*(\d{1,12})(?!\d)|/(?:merge_requests|pull)/(\d{1,12})(?!\d)",
    re.IGNORECASE,
)
_HEAD = re.compile(r"(?i)(?:\bhead|提交|commit)\s*[:：=]?\s*[\x60*]*([a-f0-9]{7,40})\b")
_DIFF = re.compile(r"\d{1,5}\s*(?:个)?文件\s*[+＋]\d{1,7}\s*[/,，]\s*[-−]\d{1,7}")
_NAME = r"([\w][\w .+/-]{0,45})"
_CLIENT = re.compile(
    r"(?i)(?<![a-z0-9])(?:codex|claude code|gemini cli|antigravity)(?![a-z0-9])"
)
_ROUTE = re.compile(r"(?:请求首选|首选模型)\s*[:：]?\s*[\x60]?([a-zA-Z][\w./-]{1,63})")
_DOC = re.compile(
    r"[\[《「“]([\w .+-]{2,38}(?:设计稿|文档|设计|方案|手册|PRD))[\]》」”]"
)
_MEETING = re.compile(
    r"[「《“\[]((?:需求|设计|技术|方案)评审\s*[-—：:]\s*[\w .+-]{2,38})[」》”\]]"
)


def unique(values):
    return list(dict.fromkeys(v.strip().casefold() for v in values if v.strip()))


def document_titles(text):
    for title in _DOC.findall(text):
        # A numbered section or a generic link label cannot identify the document.
        if not re.match(
            r"^\s*(?:\d+(?:\.\d+)*\s|(?:参考|当前|打开|原始|相关)文档$)", title
        ):
            yield title


def evidence_anchor_depth(query, resolution, anchors, texts):
    """Last position needed to see each explicit or resolved object, first row is 1."""
    if resolution not in {"explicit", "change", "document", "meeting", "inferred"}:
        return 0
    if resolution != "explicit" and not anchors:
        return None
    target = query if resolution == "explicit" else anchors[0]

    def objects(text):
        return {a or b for a, b in _CHANGE.findall(text)}

    def compact(s):
        return re.sub(r"\s+", "", s.casefold())

    changes = objects(target)
    names = [*document_titles(target), *_MEETING.findall(target)]
    if resolution != "explicit" and not changes:
        names = [target]
    names = {compact(name) for name in names}
    for pos, text in enumerate(texts, 1):
        changes -= objects(text)
        content = compact(text)
        names = {n for n in names if n not in content}
        if not changes and not names:
            return pos
    return None


def resolve(query, context):
    """Return a resolution state and bounded search terms, never a proposed action."""
    match = _OBJECT.search(query)
    if _CHANGE.search(query):
        return "explicit", []
    if any(document_titles(query)) or _MEETING.search(query):
        return "explicit", []
    if match and re.fullmatch(_MR, match[1], re.IGNORECASE):
        relevant = [
            s for s in context if re.search(_MR, s, re.IGNORECASE) or _CHANGE.search(s)
        ]
        ids = unique(a or b for s in relevant for a, b in _CHANGE.findall(s))
        heads = unique(x for s in relevant for x in _HEAD.findall(s))
        stats = unique(x for s in relevant for x in _DIFF.findall(s))
        if ids:
            ids = unique(
                ids
                + [
                    v
                    for s in relevant
                    for v in re.findall(r"[,、和与或]\s*[!#](\d{1,12})(?!\d)", s)
                ]
            )
        if len(ids) > 1 or (not ids and (len(heads) > 1 or len(stats) > 1)):
            return "ambiguous", []
        if ids or heads or stats:
            prefix = "PR #" if match[1].lower() in ("pr", "拉取请求") else "MR !"
            terms = [prefix + ids[0]] if ids else [*heads, *stats]
            if re.search(r"冒烟|走查|测试|部署|验证", query):
                terms.extend(
                    unique(
                        x
                        for s in relevant
                        for x in re.findall(r"走查|冒烟|泳道|部署|测试环境", s)
                    )[:3]
                )
            return ("change" if ids else "change_hint"), terms
        return "unresolved", []
    # An explicit client can refer back to the way its last session was run.
    client = _CLIENT.search(query)
    if client and re.search(_POINTER, query) and "会话" in query:
        for entry in reversed(context):
            if unique(_CLIENT.findall(entry)) == [client[0].casefold()]:
                cues = unique(
                    re.findall(
                        r"会话\s*ID|后台|异步|回调|前台|同步等待", entry, re.IGNORECASE
                    )
                )
                if cues:
                    return "session", cues[:3]
    if re.fullmatch(
        r"(?:现在|当前)?(?:用的)?(?:是)?(?:什么|哪个)?模型[呢吗?？\s]*|fast(?:模式)?(?:开了|启用|打开)?[了吗?？\s]*",
        query.strip(),
        re.IGNORECASE,
    ):
        names = unique(x for s in context for x in _CLIENT.findall(s))
        kind = "client"
        if not names and "模型" in query:
            names = unique(x for s in context for x in _ROUTE.findall(s))
            kind = "route_hint"
    elif re.search(r"会议纪要|会议.*字幕|妙记|会议记录|评审会", query):
        kind = "meeting"
        names = unique(x for s in context for x in _MEETING.findall(s))
    elif re.search(r"画板|文档中|文档里|缺失.{0,20}(?:配置|字段|信息)|技术方案", query):
        kind = "document"
        names = unique(x for s in context for x in document_titles(s))
    elif match:
        kind = match[1]
        label = re.compile(
            re.escape(kind)
            + r"\s*(?:名称|标题)?\s*(?:[:：]\s*|[「《“\x60])"
            + _NAME
            + r"(?=[」》”\x60，。；\n]|$)"
        )
        names = unique(v for s in context for v in label.findall(s))
    else:
        return "none", []
    if len(names) > 1:
        return "ambiguous", []
    if not names:
        return "unresolved", []
    return kind, names
