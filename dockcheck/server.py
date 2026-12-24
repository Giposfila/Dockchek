"""Uvicorn entry point with a bounded TCP MSS for local connections."""

import os
import socket

import uvicorn


def serve(port=8000, host="127.0.0.1"):
    """Запускает Uvicorn на TCP-сокете с ограниченным MSS.

    Args:
        port (int): Порт, на котором слушает приложение.
        host (str): Адрес интерфейса для прослушивания.

    Returns:
        None: Вызов блокируется до остановки сервера.
    """
    config = uvicorn.Config("dockcheck.api:app", host=host, port=port)
    with config.bind_socket() as listener:
        # Prevent stalled large requests on affected Linux loopback interfaces.
        listener.setsockopt(socket.IPPROTO_TCP, socket.TCP_MAXSEG, 8192)
        uvicorn.Server(config).run(sockets=[listener])


if __name__ == "__main__":
    serve(
        port=int(os.getenv("DOCKCHECK_BIND_PORT", "8000")),
        host=os.getenv("DOCKCHECK_BIND_HOST", "127.0.0.1"),
    )
