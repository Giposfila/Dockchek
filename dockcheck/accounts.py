import hashlib
import secrets
from dataclasses import dataclass
from uuid import UUID

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from fastapi import HTTPException
from psycopg.errors import UniqueViolation

from .database import connect

hasher = PasswordHasher()


@dataclass(frozen=True)
class Account:
    id: UUID
    email: str
    role: str

    def canManageProfiles(self):
        return self.role == "admin"


def register(email, password):
    try:
        with connect() as db:
            db.execute(
                "INSERT INTO accounts(email,password_hash) VALUES(%s,%s)",
                (email.lower(), hasher.hash(password)),
            )
    except UniqueViolation:
        raise HTTPException(409, "Адрес уже зарегистрирован")


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def sign_in(email, password):
    with connect() as db:
        row = db.execute(
            "SELECT * FROM accounts WHERE email=%s", (email.lower(),)
        ).fetchone()
        try:
            if not row or not hasher.verify(row["password_hash"], password):
                raise VerifyMismatchError()
        except VerifyMismatchError:
            raise HTTPException(401, "Проверьте адрес и пароль")
        token = secrets.token_urlsafe(32)
        db.execute("DELETE FROM sessions WHERE expires<=now()")
        db.execute(
            "INSERT INTO sessions VALUES(%s,%s,now()+interval '12 hours')",
            (digest(token), row["id"]),
        )
        return token


def resolve_session(token):
    if token:
        with connect() as db:
            row = db.execute(
                "SELECT id,email,role FROM accounts JOIN sessions ON account_id=id WHERE digest=%s AND expires>now()",
                (digest(token),),
            ).fetchone()
            if row:
                return Account(**row)
    raise HTTPException(401, "Войдите в аккаунт")


def logout(token):
    with connect() as db:
        db.execute("DELETE FROM sessions WHERE digest=%s", (digest(token),))
