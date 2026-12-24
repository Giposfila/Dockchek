import logging
import os
from collections import Counter
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from . import file_storage, profiles
from .analyzer import DocumentAnalyzer, validate
from .database import connect, required


@dataclass(frozen=True)
class Document:
    id: UUID
    owner_id: UUID
    file_name: str
    storage_key: UUID
    uploaded_at: datetime
    format: str

    def openStream(self):
        return file_storage.open_read(self.storage_key)


def upload(owner_id, file):
    name = (file.filename or "").replace(chr(92), "/").split("/")[-1]
    if not name.lower().endswith(".docx") or chr(0) in name:
        raise HTTPException(415, "Выберите документ DOCX")
    limit = int(os.getenv("MAX_UPLOAD_MB", "20")) * 1024**2
    data = file.file.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(413, "Превышен лимит размера файла")
    try:
        validate(data)
    except Exception:  # noqa: BLE001 - untrusted archive boundary
        raise HTTPException(
            422, "Повреждённый или неподдерживаемый DOCX. Выберите другой файл."
        )
    key = file_storage.save(data)
    try:
        with connect() as db:
            return db.execute(
                "INSERT INTO documents(owner_id,file_name,storage_key) VALUES(%s,%s,%s) RETURNING id,file_name,uploaded_at",
                (owner_id, name, key),
            ).fetchone()
    except Exception:
        file_storage.path(key).unlink(missing_ok=True)
        raise


@dataclass
class DocumentCheck:
    id: UUID
    document: Document
    rules: list

    def complete(self, items):
        if not items or Counter(i.code for i in items) != Counter(
            r.code for r in self.rules
        ):
            raise ValueError("Incomplete results")
        with connect() as db:
            row = required(
                db.execute(
                    "UPDATE checks SET state='completed',result_version=2 WHERE id=%s AND state='running' RETURNING profile_id,number",
                    (self.id,),
                ).fetchone()
            )
            with db.cursor() as cur:
                cur.executemany(
                    "INSERT INTO rule_results(check_id,profile_id,number,code,status,actual,location,explanation,occurrences) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    [
                        (
                            self.id,
                            row["profile_id"],
                            row["number"],
                            i.code,
                            i.status,
                            i.actual,
                            i.location,
                            i.explanation,
                            Jsonb([o.model_dump() for o in i.occurrences]),
                        )
                        for i in items
                    ],
                )

    def fail(self):
        with connect() as db:
            db.execute(
                "UPDATE checks SET state='failed' WHERE id=%s AND state='running'",
                (self.id,),
            )

    @staticmethod
    def summarize(items):
        counts = Counter(i["status"] for i in items)
        return {s: counts[s] for s in ("error", "warning", "manual", "ok")}

    @staticmethod
    def comparePrevious(old, new):
        a, b = ({i["code"]: i for i in c["items"]} for c in (old, new))
        return [
            {
                "code": k,
                "before": a.get(k, {}).get("status"),
                "after": b.get(k, {}).get("status"),
                "changed": old["profile_id"] != new["profile_id"]
                or k not in a
                or k not in b
                or any(
                    a[k][f] != b[k][f]
                    for f in (
                        "criterion",
                        "parameter",
                        "requirement",
                        "severity",
                        "automatable",
                    )
                ),
            }
            for k in sorted(a.keys() | b.keys())
        ]


BASE = "SELECT c.*,d.file_name FROM checks c JOIN documents d ON c.document_id=d.id WHERE d.owner_id=%s"


def recover_interrupted(db):
    # A running worker holds a session-level advisory lock until it finishes.
    # A disconnected worker releases it automatically, including after a crash.
    db.execute("""
        UPDATE checks SET state='failed'
        WHERE state='running'
          AND pg_try_advisory_xact_lock(hashtextextended('dockcheck:' || id::text, 0))
        """)


def start(owner_id, document_id, version_ref, previous_id=None):
    with connect() as db:
        doc = Document(
            **required(
                db.execute(
                    "SELECT * FROM documents WHERE owner_id=%s AND id=%s",
                    (owner_id, document_id),
                ).fetchone()
            )
        )
        v = profiles.get_published(db, version_ref.profile_id, version_ref.number)
        rules = [r for r in v.rules(db) if r.enabled]
        if not rules:
            raise HTTPException(409, "Выберите другой профиль")
        if previous_id:
            required(
                db.execute(
                    BASE + " AND c.id=%s AND state='completed'", (owner_id, previous_id)
                ).fetchone()
            )
        row = db.execute(
            "INSERT INTO checks(document_id,number,previous_id,profile_id,profile_name) SELECT %s,%s,%s,id,name FROM profiles WHERE id=%s RETURNING id",
            (doc.id, v.number, previous_id, v.profile_id),
        ).fetchone()
        # Acquire the lock before the new running check becomes visible to recovery.
        db.execute(
            "SELECT pg_advisory_lock(hashtextextended('dockcheck:' || %s::text, 0))",
            (row["id"],),
        )
        db.commit()
        check = DocumentCheck(row["id"], doc, rules)
        if not DocumentAnalyzer().run(check):
            raise HTTPException(500, "Проверка не завершена. Повторите запуск.")
    return get_completed(owner_id, check.id)


def history(owner_id):
    with connect() as db:
        rows = db.execute(BASE + " ORDER BY started_at DESC", (owner_id,)).fetchall()
        counts = db.execute(
            "SELECT check_id,status,count(*) AS n FROM rule_results JOIN checks c ON check_id=c.id JOIN documents d ON document_id=d.id WHERE owner_id=%s GROUP BY check_id,status",
            (owner_id,),
        ).fetchall()
        summaries = {}
        for r in counts:
            summaries.setdefault(r["check_id"], DocumentCheck.summarize([]))[
                r["status"]
            ] = r["n"]
        for row in rows:
            row["summary"] = summaries.get(row["id"])
        return rows


def read(db, owner_id, id):
    row = required(
        db.execute(
            BASE + " AND c.id=%s AND state='completed'", (owner_id, id)
        ).fetchone()
    )
    items = []
    for r in db.execute(
        "SELECT spec,code,status,actual,location,explanation,occurrences FROM rule_results JOIN rules USING(profile_id,number,code) WHERE check_id=%s ORDER BY code",
        (id,),
    ):
        rule = profiles.Rule(**r.pop("spec"))
        items.append(profiles.RuleResult(**r).details(rule))
    return dict(row, items=items, summary=DocumentCheck.summarize(items))


def get_completed(owner_id, check_id):
    with connect() as db:
        row = read(db, owner_id, check_id)
        if row["previous_id"]:
            row["comparison"] = DocumentCheck.comparePrevious(
                read(db, owner_id, row["previous_id"]), row
            )
        return row


def get_original(owner_id, check_id):
    with connect() as db:
        return Document(
            **required(
                db.execute(
                    "SELECT d.* FROM documents d JOIN checks c ON c.document_id=d.id "
                    "WHERE c.id=%s AND d.owner_id=%s AND c.state='completed'",
                    (check_id, owner_id),
                ).fetchone()
            )
        )


def upgrade_locations(db):
    """Enrich v1 findings only when the saved status, places and values agree."""
    rows = db.execute("""SELECT c.id AS check_id,d.* FROM checks c JOIN documents d ON d.id=c.document_id
      WHERE c.result_version=1 AND c.state='completed' FOR UPDATE OF c""").fetchall()
    upgraded = 0
    for row in rows:
        check_id = row.pop("check_id")
        try:
            data = DocumentAnalyzer().extract(Document(**row))
        except Exception:  # noqa: BLE001 - unavailable source must not block startup
            logging.getLogger(__name__).warning(
                "Could not read source for check %s", check_id
            )
            continue
        updates = []
        for item in db.execute(
            """SELECT code,spec,status,actual,location FROM rule_results
           JOIN rules USING(profile_id,number,code) WHERE check_id=%s AND status IN ('error','warning')""",
            (check_id,),
        ):
            rule = profiles.Rule(**item["spec"])
            result = rule.evaluate(data)
            if any(
                item[k] != getattr(result, k) for k in ("status", "actual", "location")
            ):
                break
            # Keep older API clients able to display quotes while the server is upgraded.
            readable = "\n".join(
                f"{o.location} · {o.actual}" + (f" — «{o.quote}»" if o.quote else "")
                for o in result.occurrences
            )
            updates.append(
                (
                    Jsonb([o.model_dump() for o in result.occurrences]),
                    readable,
                    result.explanation,
                    check_id,
                    result.code,
                )
            )
        else:
            for params in updates:
                db.execute(
                    "UPDATE rule_results SET occurrences=%s,location=%s,explanation=%s WHERE check_id=%s AND code=%s",
                    params,
                )
            db.execute("UPDATE checks SET result_version=2 WHERE id=%s", (check_id,))
            upgraded += 1
    return upgraded
