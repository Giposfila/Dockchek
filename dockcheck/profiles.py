from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

from .database import required


class Model(BaseModel):
    model_config = ConfigDict(
        extra="forbid", str_strip_whitespace=True, str_min_length=1, allow_inf_nan=False
    )


class ProfileInfo(Model):
    name: str
    scope: str


class Reference(Model):
    profile_id: UUID
    number: int = Field(gt=0)


class Occurrence(Model):
    location: str
    actual: str
    quote: str | None = None


class RuleResult(Model):
    occurrences: list[Occurrence] = Field(default_factory=list)
    code: str
    status: Literal["manual", "ok", "error", "warning"]
    actual: str | None = None
    location: str | None = None
    explanation: str

    def details(self, rule):
        return {**rule.model_dump(), **self.model_dump()}


class Rule(Model):
    code: str = Field(pattern="^[A-Z][A-Z0-9_]{0,63}$")
    requirement: str
    section: str
    parameter: str
    criterion: str | float | list[str | float] | dict[Literal["min", "max"], float]
    severity: Literal["error", "warning"] = "error"
    automatable: bool = True
    enabled: bool = True
    advice: str

    def valid_type(self, parameters):
        if self.parameter not in parameters:
            return False
        numeric = parameters[self.parameter]
        if isinstance(self.criterion, dict):
            return numeric
        choices = (
            self.criterion if isinstance(self.criterion, list) else [self.criterion]
        )
        return all(isinstance(x, float) == numeric for x in choices)

    def matches(self, value):
        c = self.criterion
        if isinstance(c, dict):
            return c["min"] <= value <= c["max"]
        return value in c if isinstance(c, list) else value == c

    def manual(self, reason):
        return RuleResult(
            code=self.code, status="manual", explanation=reason + " Проверьте вручную."
        )

    def evaluate(self, data):
        if not self.automatable:
            return self.manual("Нужна экспертная оценка.")
        samples = data.get(self.parameter, [])
        bad = [(loc, v) for loc, v in samples if v is not None and not self.matches(v)]
        if not bad and (not samples or any(v is None for _, v in samples)):
            return self.manual("Недостаточно данных или элемент отсутствует.")
        selected = bad or samples
        occurrences = [
            Occurrence(
                location=loc,
                actual=str(v),
                quote=data.excerpt(self.parameter, loc, v)
                if hasattr(data, "excerpt")
                else None,
            )
            for loc, v in bad
        ]
        return RuleResult(
            code=self.code,
            status=self.severity if bad else "ok",
            occurrences=occurrences,
            location=" · ".join(loc for loc, _ in selected[:8]),
            actual=" · ".join(str(v) for _, v in selected[:8]),
            explanation=f"Найдено отклонений: {len(bad)}."
            if bad
            else f"Требование выполнено. Проверено значений: {len(samples)}.",
        )


class ProfileVersion(Reference):
    state: str

    def args(self):
        return self.profile_id, self.number

    def expect(self, state):
        if self.state != state:
            raise HTTPException(409, "Операция недоступна для этой версии")

    def rules(self, db):
        return [
            Rule(**r["spec"])
            for r in db.execute(
                "SELECT spec FROM rules WHERE profile_id=%s AND number=%s ORDER BY code",
                self.args(),
            )
        ]

    def setRules(self, db, rules):
        self.expect("draft")
        if len({r.code for r in rules}) != len(rules):
            raise HTTPException(422, "Коды правил должны быть уникальными")
        db.execute("DELETE FROM rules WHERE profile_id=%s AND number=%s", self.args())
        for r in rules:
            db.execute(
                "INSERT INTO rules VALUES(%s,%s,%s,%s)",
                (*self.args(), r.code, Jsonb(r.model_dump())),
            )

    def publish(self, db):
        self.expect("draft")
        from .stu import PARAMETERS

        rules = self.rules(db)
        if not any(r.enabled for r in rules):
            raise HTTPException(422, "Включите хотя бы одно правило")
        for r in rules:
            c = r.criterion
            if (
                (r.automatable and not r.valid_type(PARAMETERS))
                or (isinstance(c, list) and not c)
                or (isinstance(c, dict) and (len(c) != 2 or c["min"] > c["max"]))
            ):
                raise HTTPException(422, "Проверьте параметр и критерий " + r.code)
        db.execute(
            "UPDATE profile_versions SET state='published' WHERE profile_id=%s AND number=%s",
            self.args(),
        )

    def archive(self, db):
        self.expect("published")
        db.execute(
            "UPDATE profile_versions SET state='archived' WHERE profile_id=%s AND number=%s",
            self.args(),
        )

    def deleteDraft(self, db):
        self.expect("draft")
        db.execute("DELETE FROM rules WHERE profile_id=%s AND number=%s", self.args())
        db.execute(
            "DELETE FROM profile_versions WHERE profile_id=%s AND number=%s",
            self.args(),
        )


class RequirementProfile(ProfileInfo):
    id: UUID

    def createDraft(self, db):
        required(
            db.execute(
                "SELECT id FROM profiles WHERE id=%s FOR UPDATE", (self.id,)
            ).fetchone()
        )
        return ProfileVersion(
            **db.execute(
                "INSERT INTO profile_versions SELECT %s,coalesce(max(number),0)+1 FROM profile_versions WHERE profile_id=%s RETURNING *",
                (self.id, self.id),
            ).fetchone()
        )


def version(db, profile_id, number, edit=False):
    return ProfileVersion(
        **required(
            db.execute(
                "SELECT * FROM profile_versions WHERE profile_id=%s AND number=%s "
                + ("FOR UPDATE" if edit else "FOR SHARE"),
                (profile_id, number),
            ).fetchone()
        )
    )


def get_published(db, profile_id, number):
    v = version(db, profile_id, number)
    v.expect("published")
    return v


def list_published(db):
    return db.execute(
        "SELECT name,scope,v.* FROM profiles JOIN profile_versions v ON id=profile_id WHERE state='published' ORDER BY name,number DESC"
    ).fetchall()


def catalog(db):
    rows = db.execute("SELECT * FROM profiles ORDER BY name").fetchall()
    for row in rows:
        row["versions"] = db.execute(
            "SELECT * FROM profile_versions WHERE profile_id=%s ORDER BY number DESC",
            (row["id"],),
        ).fetchall()
        for v in row["versions"]:
            v["rules"] = ProfileVersion(**v).rules(db)
    return rows


def save_profile(db, info, id=None):
    if id:
        return required(
            db.execute(
                "UPDATE profiles SET name=%s,scope=%s WHERE id=%s RETURNING *",
                (info.name, info.scope, id),
            ).fetchone()
        )
    return db.execute(
        "INSERT INTO profiles(name,scope) VALUES(%s,%s) RETURNING *",
        (info.name, info.scope),
    ).fetchone()


def draft(db, id):
    return RequirementProfile(
        **required(db.execute("SELECT * FROM profiles WHERE id=%s", (id,)).fetchone())
    ).createDraft(db)


def seed(db):
    if db.execute("SELECT 1 FROM profiles LIMIT 1").fetchone():
        return
    from .stu import RULES

    p = save_profile(
        db, ProfileInfo(name="СТУ 7.5–07–2021", scope="Учебные отчёты без рамки · СФУ")
    )
    v = draft(db, p["id"])
    v.setRules(db, RULES)
    v.publish(db)
