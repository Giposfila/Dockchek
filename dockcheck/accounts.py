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
        """Проверяет, может ли текущая учётная запись управлять профилями.

        Returns:
            bool: Признак роли администратора.
        """
        return self.role == "admin"


def register(email, password):
    """Создаёт учётную запись с нормализованным адресом и хешем пароля.

    Args:
        email (str): Адрес нового пользователя.
        password (str): Пароль для хеширования.

    Returns:
        None: При повторной регистрации адреса возникает ошибка HTTP 409.
    """
    try:
        with connect() as db:
            db.execute(
                "INSERT INTO accounts(email,password_hash) VALUES(%s,%s)",
                (email.lower(), hasher.hash(password)),
            )
    except UniqueViolation:
        raise HTTPException(409, "Адрес уже зарегистрирован")


def digest(token):
    """Вычисляет хеш токена для хранения и поиска сессии.

    Args:
        token (str): Исходный токен сессии.

    Returns:
        str: Шестнадцатеричное представление хеша SHA-256.
    """
    return hashlib.sha256(token.encode()).hexdigest()


def sign_in(email, password):
    """Проверяет пароль и открывает сессию на 12 часов.

    Args:
        email (str): Адрес пользователя.
        password (str): Пароль для проверки.

    Returns:
        str: Новый токен, который клиент получит в cookie.
    """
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
    """Находит учётную запись по действующей сессии.

    Args:
        token (str | None): Значение cookie с токеном.

    Returns:
        Account: Идентификатор, адрес и роль пользователя.
    """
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
    """Завершает сессию, удалив запись по хешу её токена.

    Args:
        token (str): Токен закрываемой сессии.

    Returns:
        None: Отсутствие такой сессии допустимо.
    """
    with connect() as db:
        db.execute("DELETE FROM sessions WHERE digest=%s", (digest(token),))
