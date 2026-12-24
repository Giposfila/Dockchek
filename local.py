"""Single-user development server, private PostgreSQL Unix socket."""

import os
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from dockcheck.server import serve


@contextmanager
def postgres(root):
    """Запускает локальную PostgreSQL и настраивает приложение для работы с ней.

    Args:
        root (str | Path): Каталог для базы, журнала и загружаемых документов.

    Yields:
        None: Внутри контекста база доступна через локальный Unix-сокет.
    """
    root = Path(root).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = root / "db"
    bin_dir = next(
        Path(sys.prefix).glob("lib/python*/site-packages/pgserver/pginstall/bin")
    )
    if not (db / "PG_VERSION").exists():
        subprocess.run(
            [
                bin_dir / "initdb",
                "-D",
                db,
                "-A",
                "trust",
                "--encoding=UTF8",
                "--locale=C",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )
    command = [bin_dir / "pg_ctl", "-D", db]
    subprocess.run(
        [
            *command,
            "-l",
            root / "postgres.log",
            "-o",
            f"-k '{db}' -c listen_addresses='' -c unix_socket_permissions=0700",
            "start",
        ],
        check=True,
    )
    try:
        os.environ.update(
            DATABASE_URL=f"host='{db}' dbname=postgres",
            UPLOADS_ROOT=str(root / "uploads"),
            SECURE_COOKIE="0",
        )
        yield
    finally:
        subprocess.run([*command, "stop", "-m", "fast"], check=True)


if __name__ == "__main__":
    with postgres(".local"):
        serve()
