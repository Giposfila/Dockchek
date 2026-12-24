"""Grant profile management to an existing account from the server console."""

import argparse
import os
from pathlib import Path

from .database import connect

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("email")
    parser.add_argument(
        "--local", action="store_true", help="Use the running local.py server"
    )
    args = parser.parse_args()
    if args.local:
        os.environ["DATABASE_URL"] = (
            f"host='{Path('.local/db').resolve()}' dbname=postgres"
        )
    with connect() as db:
        if not db.execute(
            "UPDATE accounts SET role='admin' WHERE email=%s", (args.email.lower(),)
        ).rowcount:
            raise SystemExit("Адрес не зарегистрирован")
    print("Права администратора выданы")
