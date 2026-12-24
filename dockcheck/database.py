import os
from pathlib import Path

import psycopg
from fastapi import HTTPException
from psycopg.rows import dict_row


def connect():
    """Открывает соединение с PostgreSQL по настройке DATABASE_URL.

    Returns:
        Connection: Соединение, которое возвращает строки таблиц в виде словарей.
    """
    return psycopg.connect(os.environ["DATABASE_URL"], row_factory=dict_row)


def required(row):
    """Проверяет наличие записи в результате запроса к базе.

    Args:
        row (dict | None): Строка, полученная из PostgreSQL.

    Returns:
        dict: Найденная строка. Если её нет, возникает ошибка HTTP 404.
    """
    if not row:
        raise HTTPException(404, "Запись недоступна")
    return row


def initialize():
    """Подготавливает схему и восстанавливает состояние проверок при запуске.

    Returns:
        None: Изменения выполняются в одной транзакции под блокировкой.
    """
    from .checks import recover_interrupted, upgrade_locations
    from .profiles import seed

    with connect() as db:
        db.execute("SELECT pg_advisory_xact_lock(719432)")
        db.execute(Path(__file__).with_name("schema.sql").read_text())
        seed(db)
        recover_interrupted(db)
        upgrade_locations(db)
