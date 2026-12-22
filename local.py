"""Single-user development server, private PostgreSQL Unix socket."""

import os
import socket
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

import uvicorn


@contextmanager
def postgres(root):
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


def serve(port=8000):
    config = uvicorn.Config("dockcheck.api:app", host="127.0.0.1", port=port)
    with config.bind_socket() as listener:
        # Bound TCP segments on loopback to prevent stalled large uploads on
        # systems where the default loopback MSS causes packet loss.
        listener.setsockopt(socket.IPPROTO_TCP, socket.TCP_MAXSEG, 8192)
        uvicorn.Server(config).run(sockets=[listener])


if __name__ == "__main__":
    with postgres(".local"):
        serve()
