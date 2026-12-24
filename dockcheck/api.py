import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Request, Response, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from psycopg import Error
from pydantic import BaseModel, EmailStr, Field

from . import accounts, checks, file_storage, profiles, reporting
from .database import connect, initialize


@asynccontextmanager
async def lifespan(app):
    """Инициализирует PostgreSQL до приёма HTTP-запросов.

    Args:
        app (FastAPI): Приложение, для которого FastAPI запускает контекст.

    Yields:
        None: Инициализация завершена, можно принимать запросы.
    """
    initialize()
    yield


app = FastAPI(title="DockCheck", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=4)


@app.exception_handler(RequestValidationError)
def invalid(request, exc):
    """Формирует единый ответ на ошибку валидации запроса.

    Args:
        request (Request): Запрос с недопустимыми полями.
        exc (RequestValidationError): Исходная ошибка FastAPI.

    Returns:
        JSONResponse: Ответ HTTP 422 с подсказкой пользователю.
    """
    return JSONResponse({"detail": "Проверьте поля формы и формат данных"}, 422)


@app.exception_handler(Error)
@app.exception_handler(OSError)
def unavailable(request, exc):
    """Сообщает о временной недоступности базы или файлового хранилища.

    Args:
        request (Request): Запрос, при выполнении которого возник сбой.
        exc (Error | OSError): Ошибка PostgreSQL или файловой системы.

    Returns:
        JSONResponse: Ответ HTTP 503 с предложением повторить запрос.
    """
    return JSONResponse({"detail": "Хранилище недоступно. Повторите позже."}, 503)


def current(request: Request):
    """Получает пользователя по токену из cookie текущего запроса.

    Args:
        request (Request): Входящий HTTP-запрос.

    Returns:
        Account: Учётная запись с действующей сессией.
    """
    return accounts.resolve_session(request.cookies.get("session"))


User = Annotated[accounts.Account, Depends(current)]


def admin(user: User):
    """Ограничивает доступ к запросам управления профилями.

    Args:
        user (Account): Текущий авторизованный пользователь.

    Returns:
        None: Если роли администратора нет, возникает ошибка HTTP 403.
    """
    if not user.canManageProfiles():
        raise HTTPException(403, "Нужны права администратора")


class Credentials(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=256)


class Start(profiles.Reference):
    document_id: UUID
    previous_id: UUID | None = None


@app.post("/register", status_code=201)
def register(body: Credentials):
    """Регистрирует пользователя по данным из тела запроса.

    Args:
        body (Credentials): Адрес и пароль будущей учётной записи.

    Returns:
        None: Успешная регистрация возвращает HTTP 201.
    """
    accounts.register(body.email, body.password)


@app.post("/login")
def login(body: Credentials, response: Response):
    """Проверяет данные для входа и записывает cookie сессии.

    Args:
        body (Credentials): Адрес и пароль пользователя.
        response (Response): Ответ, в который записывается cookie.

    Returns:
        Account: Идентификатор, адрес и роль вошедшего пользователя.
    """
    token = accounts.sign_in(body.email, body.password)
    response.set_cookie(
        "session",
        token,
        max_age=43200,
        httponly=True,
        samesite="strict",
        secure=os.getenv("SECURE_COOKIE", "1") == "1",
    )
    return accounts.resolve_session(token)


@app.post("/logout")
def logout(request: Request, response: Response):
    """Закрывает сессию и удаляет cookie в браузере.

    Args:
        request (Request): Запрос с cookie текущей сессии.
        response (Response): Ответ с инструкцией удалить cookie.

    Returns:
        None: Результат передаётся через заголовки ответа.
    """
    accounts.logout(request.cookies.get("session", ""))
    response.delete_cookie("session")


@app.get("/me")
def me(user: User):
    """Возвращает данные текущей учётной записи.

    Args:
        user (Account): Пользователь, определённый по сессии.

    Returns:
        Account: Идентификатор, адрес и роль пользователя.
    """
    return user


@app.get("/profiles")
def published(user: User):
    """Предоставляет версии профилей, доступные для запуска проверок.

    Args:
        user (Account): Авторизованный пользователь, запрашивающий список.

    Returns:
        list[dict]: Опубликованные версии с названием и областью применения.
    """
    with connect() as db:
        return profiles.list_published(db)


@app.post("/documents", status_code=201)
def upload(user: User, file: UploadFile):
    """Принимает DOCX от авторизованного пользователя.

    Args:
        user (Account): Владелец оригинала.
        file (UploadFile): Документ из multipart-запроса.

    Returns:
        dict: Идентификатор, имя файла и дата загрузки.
    """
    return checks.upload(user.id, file)


@app.post("/checks", status_code=201)
def start(user: User, body: Start):
    """Запускает новую проверку или сравнение с предыдущей.

    Args:
        user (Account): Владелец документа и его проверок.
        body (Start): Документ, версия профиля и идентификатор предыдущей проверки, если она
            указана.

    Returns:
        dict: Результат завершённой проверки.
    """
    return checks.start(user.id, body.document_id, body, body.previous_id)


@app.get("/checks")
def history(user: User):
    """Возвращает историю проверок пользователя.

    Args:
        user (Account): Владелец запрашиваемой истории.

    Returns:
        list[dict]: История в обратном порядке времени со сводками готовых проверок.
    """
    return checks.history(user.id)


@app.get("/checks/{id}")
def completed(user: User, id: UUID):
    """Возвращает готовые результаты конкретной проверки.

    Args:
        user (Account): Владелец проверки.
        id (UUID): Идентификатор проверки.

    Returns:
        dict: Результаты правил, сводка и сравнение при наличии предыдущей проверки.
    """
    return checks.get_completed(user.id, id)


@app.get("/checks/{id}/report")
def report(user: User, id: UUID, format: Literal["json", "docx"] = "json"):
    """Подготавливает файл отчёта для скачивания.

    Args:
        user (Account): Владелец проверки.
        id (UUID): Идентификатор завершённой проверки.
        format (str): Формат отчёта, json или docx.

    Returns:
        Response: Содержимое отчёта с типом файла и именем вложения.
    """
    return Response(
        reporting.export(user.id, id, format).content,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        if format == "docx"
        else "application/json",
        headers={
            "Content-Disposition": f'attachment; filename="dockcheck-{id}.{format}"'
        },
    )


@app.get("/checks/{id}/document")
def original(user: User, id: UUID):
    """Отдаёт владельцу оригинал документа после проверки.

    Args:
        user (Account): Владелец документа.
        id (UUID): Идентификатор завершённой проверки.

    Returns:
        FileResponse: Исходный DOCX с именем файла и запретом кеширования.
    """
    doc = checks.get_original(user.id, id)
    path = file_storage.path(doc.storage_key)
    if not path.is_file():
        raise HTTPException(404, "Оригинал документа недоступен")
    return FileResponse(
        path,
        filename=doc.file_name,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.get("/admin/profiles", dependencies=[Depends(admin)])
def catalog():
    """Возвращает администратору полный каталог профилей.

    Returns:
        list[dict]: Профили со списками всех версий и их правил.
    """
    with connect() as db:
        return profiles.catalog(db)


@app.post("/admin/profiles", dependencies=[Depends(admin)])
def create(info: profiles.ProfileInfo):
    """Создаёт профиль по названию и области применения.

    Args:
        info (ProfileInfo): Данные нового профиля.

    Returns:
        dict: Сохранённая запись с присвоенным идентификатором.
    """
    with connect() as db:
        return profiles.save_profile(db, info)


@app.put("/admin/profiles/{id}", dependencies=[Depends(admin)])
def edit(id: UUID, info: profiles.ProfileInfo):
    """Изменяет название и область применения профиля.

    Args:
        id (UUID): Идентификатор существующего профиля.
        info (ProfileInfo): Новые сведения о профиле.

    Returns:
        dict: Обновлённая запись каталога.
    """
    with connect() as db:
        return profiles.save_profile(db, info, id)


@app.post("/admin/profiles/{id}/draft", dependencies=[Depends(admin)])
def draft(id: UUID):
    """Открывает черновую версию профиля.

    Args:
        id (UUID): Идентификатор профиля.

    Returns:
        ProfileVersion: Новый черновик с присвоенным номером.
    """
    with connect() as db:
        return profiles.draft(db, id)


@app.put("/admin/profiles/{id}/{number}/rules", dependencies=[Depends(admin)])
def rules(id: UUID, number: int, body: list[profiles.Rule]):
    """Заменяет правила выбранного черновика одним запросом.

    Args:
        id (UUID): Идентификатор профиля.
        number (int): Номер черновой версии.
        body (list[Rule]): Полный новый набор правил.

    Returns:
        None: Изменения сохраняются в транзакции.
    """
    with connect() as db:
        profiles.version(db, id, number, True).setRules(db, body)


@app.delete("/admin/profiles/{id}/{number}", dependencies=[Depends(admin)])
def delete_draft(id: UUID, number: int):
    """Удаляет черновую версию вместе с её правилами.

    Args:
        id (UUID): Идентификатор профиля.
        number (int): Номер черновой версии.

    Returns:
        None: Успешный запрос завершается без полезной нагрузки.
    """
    with connect() as db:
        profiles.version(db, id, number, True).deleteDraft(db)


@app.post("/admin/profiles/{id}/{number}/{action}", dependencies=[Depends(admin)])
def transition(id: UUID, number: int, action: Literal["publish", "archive"]):
    """Публикует версию или переносит её в архив.

    Args:
        id (UUID): Идентификатор профиля.
        number (int): Номер версии.
        action (str): Действие publish или archive.

    Returns:
        None: Новое состояние сохраняется в PostgreSQL.
    """
    with connect() as db:
        v = profiles.version(db, id, number, True)
        if action == "publish":
            v.publish(db)
        else:
            v.archive(db)


app.mount("/", StaticFiles(directory=Path(__file__).with_name("static"), html=True))
