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
    initialize()
    yield


app = FastAPI(title="DockCheck", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=4)


@app.exception_handler(RequestValidationError)
def invalid(request, exc):
    return JSONResponse({"detail": "Проверьте поля формы и формат данных"}, 422)


@app.exception_handler(Error)
@app.exception_handler(OSError)
def unavailable(request, exc):
    return JSONResponse({"detail": "Хранилище недоступно. Повторите позже."}, 503)


def current(request: Request):
    return accounts.resolve_session(request.cookies.get("session"))


User = Annotated[accounts.Account, Depends(current)]


def admin(user: User):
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
    accounts.register(body.email, body.password)


@app.post("/login")
def login(body: Credentials, response: Response):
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
    accounts.logout(request.cookies.get("session", ""))
    response.delete_cookie("session")


@app.get("/me")
def me(user: User):
    return user


@app.get("/profiles")
def published(user: User):
    with connect() as db:
        return profiles.list_published(db)


@app.post("/documents", status_code=201)
def upload(user: User, file: UploadFile):
    return checks.upload(user.id, file)


@app.post("/checks", status_code=201)
def start(user: User, body: Start):
    return checks.start(user.id, body.document_id, body, body.previous_id)


@app.get("/checks")
def history(user: User):
    return checks.history(user.id)


@app.get("/checks/{id}")
def completed(user: User, id: UUID):
    return checks.get_completed(user.id, id)


@app.get("/checks/{id}/report")
def report(user: User, id: UUID, format: Literal["json", "docx"] = "json"):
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
    with connect() as db:
        return profiles.catalog(db)


@app.post("/admin/profiles", dependencies=[Depends(admin)])
def create(info: profiles.ProfileInfo):
    with connect() as db:
        return profiles.save_profile(db, info)


@app.put("/admin/profiles/{id}", dependencies=[Depends(admin)])
def edit(id: UUID, info: profiles.ProfileInfo):
    with connect() as db:
        return profiles.save_profile(db, info, id)


@app.post("/admin/profiles/{id}/draft", dependencies=[Depends(admin)])
def draft(id: UUID):
    with connect() as db:
        return profiles.draft(db, id)


@app.put("/admin/profiles/{id}/{number}/rules", dependencies=[Depends(admin)])
def rules(id: UUID, number: int, body: list[profiles.Rule]):
    with connect() as db:
        profiles.version(db, id, number, True).setRules(db, body)


@app.delete("/admin/profiles/{id}/{number}", dependencies=[Depends(admin)])
def delete_draft(id: UUID, number: int):
    with connect() as db:
        profiles.version(db, id, number, True).deleteDraft(db)


@app.post("/admin/profiles/{id}/{number}/{action}", dependencies=[Depends(admin)])
def transition(id: UUID, number: int, action: Literal["publish", "archive"]):
    with connect() as db:
        v = profiles.version(db, id, number, True)
        if action == "publish":
            v.publish(db)
        else:
            v.archive(db)


app.mount("/", StaticFiles(directory=Path(__file__).with_name("static"), html=True))
