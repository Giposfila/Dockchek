import os
from pathlib import Path

import psycopg
from fastapi import HTTPException
from psycopg.rows import dict_row


def connect():
    return psycopg.connect(os.environ["DATABASE_URL"], row_factory=dict_row)


def required(row):
    if not row:
        raise HTTPException(404, "Запись недоступна")
    return row


def initialize():
    from .checks import recover_interrupted, upgrade_locations
    from .profiles import seed

    with connect() as db:
        db.execute("SELECT pg_advisory_xact_lock(719432)")
        db.execute(Path(__file__).with_name("schema.sql").read_text())
        seed(db)
        recover_interrupted(db)
        upgrade_locations(db)
