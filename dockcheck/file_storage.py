import os
import uuid
from pathlib import Path


def path(key):
    """Строит путь к оригиналу по допустимому UUID.

    Args:
        key (UUID | str): Ключ файла в хранилище.

    Returns:
        Path: Путь к файлу внутри каталога загруженных документов.
    """
    return Path(os.getenv("UPLOADS_ROOT", "/srv/dockcheck/uploads")) / str(
        uuid.UUID(str(key))
    )


def save(file):
    """Записывает оригинал в новый файл и синхронизирует запись с диском.

    Args:
        file (bytes): Байты сохраняемого файла.

    Returns:
        UUID: Ключ, по которому можно открыть оригинал.
    """
    key = uuid.uuid4()
    target = path(key)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with target.open("xb") as stream:
        try:
            stream.write(file)
            stream.flush()
            os.fsync(stream.fileno())
        except OSError:
            target.unlink(missing_ok=True)
            raise
    return key


def open_read(storage_key):
    """Открывает сохранённый оригинал для чтения.

    Args:
        storage_key (UUID | str): Ключ файла в хранилище.

    Returns:
        BinaryIO: Открытый поток, который закрывает вызывающая сторона.
    """
    return path(storage_key).open("rb")
