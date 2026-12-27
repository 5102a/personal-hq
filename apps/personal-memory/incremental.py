"""Patch a private copy of the pinned SAG2 SQLite positional index."""

import hashlib
import json
import shutil

from sqlalchemy import delete, func, insert, select, update
from zleap.sag2 import SQLiteIndex
from zleap.sag2 import persistent as p
from zleap.sag2.lance import normalize_passage
from zleap.sag2.lexical import index_tokens
from zleap.sag2.sqlite import SQLITE_SCHEMA_VERSION, completion

from snapshot import MemoryErrorCode, lifecycle, sections


def revise(path, staged, snap, keep, meta, digest):
    if SQLITE_SCHEMA_VERSION != 1:
        raise MemoryErrorCode("REINDEX_REQUIRED")
    shutil.copyfile(path, staged)
    hidden = lifecycle(snap)
    with SQLiteIndex.open(staged) as index, index.engine.begin() as conn:
        conn.exec_driver_sql("PRAGMA secure_delete=ON")
        stored = json.loads(conn.scalar(select(completion.c.payload)))
        rows = conn.execute(select(p.entries.c.chunk_id, p.entries.c.payload)).all()
        previous = {}
        for chunk, raw in rows:
            obj = json.loads(raw)
            source = obj["source_id"]
            if source.partition(":")[0] in keep:
                previous[source] = chunk, obj
            else:
                ref = obj["document_ref"]
                conn.execute(delete(p.postings).where(p.postings.c.chunk_id == chunk))
                conn.execute(delete(p.entries).where(p.entries.c.chunk_id == chunk))
                conn.execute(delete(p.terms).where(p.terms.c.document_ref == ref))
                conn.execute(delete(p.lex_documents).where(p.lex_documents.c.id == ref))

        total = rebuilt = 0
        provenance = hashlib.sha256(b"[")
        for doc in snap.documents:
            if doc.id in hidden:
                list(sections(doc))
                continue
            for block, path_parts, _ in sections(doc):
                total += 1
                source = f"{doc.id}:{block.id}"
                if doc.id in keep:
                    chunk, payload = previous.pop(source)
                    if payload["benchmark_position"] != total:
                        payload.update(
                            benchmark_position=total, document_key=str(total)
                        )
                        conn.execute(
                            update(p.entries)
                            .where(p.entries.c.chunk_id == chunk)
                            .values(
                                position=total, rank=total, payload=json.dumps(payload)
                            )
                        )
                    del payload["source_type"], payload["data_source_id"]
                else:
                    rebuilt += 1
                    # Physical keys survive ordinal changes. SAG2 assigns visible IDs by position.
                    ref = p.key(["document", digest, source])
                    title = " / ".join(
                        [doc.title] + [h.text for h in path_parts]
                    ).strip()
                    body = normalize_passage(block.text)
                    if not title:
                        raise MemoryErrorCode("EMPTY_SOURCE")
                    document, words = p.document_records(
                        ref,
                        "standalone",
                        {
                            "title": title,
                            "document_body": body,
                            "full_doc": f"{title}\n{body}",
                        },
                    )
                    payload = {
                        "document_ref": ref,
                        "document_key": str(total),
                        "heading": "",
                        "content": body,
                        "raw_content": None if block.text == body else block.text,
                        "raw_content_is_content": block.text == body,
                        "benchmark_position": total,
                        "metadata": {},
                        "source_id": source,
                    }
                    entry, postings = p.chunk_records(
                        {
                            "id": p.key(["chunk", digest, source]),
                            "version_id": "standalone",
                            "rank": total,
                            "payload": json.dumps(payload),
                            "tokens": json.dumps(
                                [index_tokens(title), [], index_tokens(body)]
                            ),
                        },
                        {
                            "data_source_id": "",
                            "source_id": source,
                            "source_type": "text",
                        },
                        None,
                    )
                    conn.execute(insert(p.lex_documents), document)
                    conn.execute(insert(p.entries), entry)
                    if words:
                        conn.execute(insert(p.terms), words)
                    if postings:
                        conn.execute(insert(p.postings), postings)
                if total > 1:
                    provenance.update(b",")
                provenance.update(
                    json.dumps(
                        payload,
                        ensure_ascii=False,
                        sort_keys=True,
                        separators=(",", ":"),
                    ).encode()
                )
        provenance.update(b"]")
        count, length = conn.execute(
            select(func.count(), func.sum(p.entries.c.length))
        ).one()
        if previous or count != total:
            raise MemoryErrorCode("INVALID_INDEX")
        stored.update(
            metadata=meta,
            corpus_digest=digest,
            total=total,
            avgdl=length / total if total else 0,
            provenance_digest=provenance.hexdigest(),
            alias_max_chars=conn.scalar(
                select(func.max(p.lex_documents.c.alias_length))
            )
            or 0,
        )
        conn.execute(update(completion).values(payload=json.dumps(stored)))
    return rebuilt
