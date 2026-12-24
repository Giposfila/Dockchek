from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient
from lxml import etree

from dockcheck.analyzer import DocumentAnalyzer
from dockcheck.api import app
from dockcheck.database import connect, initialize
from dockcheck.stu import RULES
from local import postgres


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    """Предоставляет HTTP-клиент приложения с отдельной тестовой PostgreSQL.

    Args:
        tmp_path_factory (TempPathFactory): Фабрика временных каталогов pytest.

    Yields:
        TestClient: Клиент, работающий до завершения тестового модуля.
    """
    with postgres(tmp_path_factory.mktemp("dc")), TestClient(app) as c:
        yield c


def login(c, email):
    """Регистрирует тестового пользователя и входит в его учётную запись.

    Args:
        c (TestClient): HTTP-клиент тестового приложения.
        email (str): Адрес тестового пользователя.

    Returns:
        None: Тест сверяет коды регистрации, повторной регистрации и входа.
    """
    body = {"email": email, "password": "test-password"}
    assert c.post("/register", json=body).status_code == 201
    assert c.post("/register", json=body).status_code == 409
    assert c.post("/login", json=body).status_code == 200


def test_workflow(client, monkeypatch):
    """Проверяет сценарий от загрузки DOCX до отчёта и повторной проверки.

    Args:
        client (TestClient): Клиент с отдельной тестовой базой.
        monkeypatch (MonkeyPatch): Фикстура для подмены работы анализатора.

    Returns:
        None: Тест также сверяет права доступа и восстановление после сбоя.
    """
    c = client
    assert c.get("/checks").status_code == 401
    login(c, "first@example.org")
    assert c.get("/admin/profiles").status_code == 403
    profile = c.get("/profiles").json()[0]
    assert (
        c.delete("/admin/profiles/" + profile["profile_id"] + "/1").status_code == 403
    )
    assert c.post("/documents", files={"file": ("a.docx", b"wrong")}).status_code == 422
    assert c.post("/documents", files={"file": ("a.pdf", b"wrong")}).status_code == 415
    previous = None
    for f in [
        *sorted(Path("reports").glob("*.docx")),
        *sorted(Path(".").glob("*.docx")),
    ]:
        doc = c.post("/documents", files={"file": (f.name, f.read_bytes())})
        assert doc.status_code == 201, doc.text
        body = {
            "document_id": doc.json()["id"],
            "profile_id": profile["profile_id"],
            "number": 1,
            "previous_id": previous,
        }
        response = c.post("/checks", json=body)
        assert response.status_code == 201, response.text
        assert response.headers["content-encoding"] == "gzip"
        row = response.json()
        original = c.get(f"/checks/{row['id']}/document")
        assert original.status_code == 200
        assert original.content == f.read_bytes()
        assert original.headers["cache-control"] == "private, no-store"
        print(f.name, row["summary"])
        if previous:
            assert len(row["comparison"]) == len(RULES)
        assert sum(row["summary"].values()) == len(row["items"]) == len(RULES)
        items = {i["code"]: i for i in row["items"]}
        assert items["PAGE_SIZE"]["status"] == "ok"
        assert row["result_version"] == 2
        for item in row["items"]:
            if item["status"] in ("error", "warning"):
                assert item["occurrences"]
                assert all(place["quote"] for place in item["occurrences"])
            else:
                assert not item["occurrences"]
        if f.name == "Пример1.docx":
            assert items["TABLE_NUM"]["status"] == "ok"
        if f.name == "Пример2.docx":
            assert items["FOOTER_SIZE"]["actual"] == "12.0"
        previous = row["id"]
    assert len(c.get("/checks").json()) >= 8
    # Upgrade a legacy result without changing its outcome or requiring another run.
    with connect() as db:
        legacy = db.execute(
            "SELECT id FROM checks ORDER BY started_at LIMIT 1"
        ).fetchone()["id"]
        db.execute("UPDATE checks SET result_version=1 WHERE id=%s", (legacy,))
        db.execute(
            "UPDATE rule_results SET occurrences='[]' WHERE check_id=%s", (legacy,)
        )
    before = c.get(f"/checks/{legacy}").json()
    initialize()
    migrated = c.get(f"/checks/{legacy}").json()
    assert migrated["summary"] == before["summary"]
    assert migrated["result_version"] == 2
    assert any(i["occurrences"] for i in migrated["items"])
    initialize()
    assert c.get(f"/checks/{legacy}").json() == migrated
    path = "/checks/" + previous
    assert c.get(path + "/report").json()["items"] == row["items"]
    report = c.get(path + "/report?format=docx")
    assert report.status_code == 200
    assert (
        report.headers["content-type"]
        == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
    assert report.headers["content-disposition"].endswith('.docx"')
    with ZipFile(BytesIO(report.content)) as archive:
        assert archive.testzip() is None
        document = etree.fromstring(archive.read("word/document.xml"))
        text = "\n".join(
            document.xpath("//w:t/text()", namespaces={"w": document.nsmap["w"]})
        )
        assert row["file_name"] in text
        assert row["profile_name"] in text
        assert "Сводка" in text
        assert all(item["requirement"] in text for item in row["items"])
        assert "Сравнение с предыдущей проверкой" in text
    assert c.get(path + "/report?format=pdf").status_code == 422
    assert c.get(path).json() == row

    # Simulate a check abandoned by an older process before it saved results.
    with connect() as db:
        abandoned = db.execute(
            """
            INSERT INTO checks(document_id,profile_id,number,profile_name)
            SELECT document_id,profile_id,number,profile_name FROM checks WHERE id=%s
            RETURNING id
            """,
            (previous,),
        ).fetchone()["id"]

    original_run = DocumentAnalyzer.run

    def run_with_recovery(analyzer, check):
        """Запускает восстановление в момент обработки текущей проверки.

        Args:
            analyzer (DocumentAnalyzer): Экземпляр анализатора.
            check (DocumentCheck): Проверка с активной блокировкой.

        Returns:
            bool: Результат исходного запуска анализатора.
        """
        initialize()
        with connect() as db:
            state = db.execute(
                "SELECT state FROM checks WHERE id=%s", (check.id,)
            ).fetchone()
            assert state["state"] == "running"
            old = db.execute(
                "SELECT state FROM checks WHERE id=%s", (abandoned,)
            ).fetchone()
            assert old["state"] == "failed"
        return original_run(analyzer, check)

    with monkeypatch.context() as patch:
        patch.setattr(DocumentAnalyzer, "run", run_with_recovery)
        assert c.post("/checks", json=body).status_code == 201
    initialize()
    assert c.get(path).json() == row
    assert c.get(f"/checks/{abandoned}/report?format=docx").status_code == 404
    c.post("/logout")
    login(c, "admin@example.org")
    with connect() as db:
        db.execute("UPDATE accounts SET role='admin' WHERE email='admin@example.org'")
    assert c.get("/checks").json() == []
    assert c.post("/checks", json=body).status_code == 404
    for suffix in ("", "/report", "/report?format=docx", "/document"):
        assert c.get(path + suffix).status_code == 404
    base = "/admin/profiles/" + profile["profile_id"]
    assert c.delete(base + "/1").status_code == 409
    assert c.post(base + "/draft").json()["number"] == 2
    assert c.post(base + "/2/publish").status_code == 422
    specs = [r.model_dump() for r in RULES[:3]]
    specs[0]["enabled"] = False
    assert c.put(base + "/2/rules", json=specs).status_code == 200
    assert c.post(base + "/2/publish").status_code == 200
    assert c.put(base + "/2/rules", json=[]).status_code == 409
    assert c.post(base + "/1/archive").status_code == 200
    assert c.delete(base + "/1").status_code == 409
    assert c.delete(base + "/2").status_code == 409
    assert c.post(base + "/draft").json()["number"] == 3
    assert c.put(base + "/3/rules", json=specs).status_code == 200
    assert c.delete(base + "/3").status_code == 200
    assert c.delete(base + "/3").status_code == 404
    versions = next(
        p["versions"]
        for p in c.get("/admin/profiles").json()
        if p["id"] == profile["profile_id"]
    )
    assert [(v["number"], v["state"]) for v in versions] == [
        (2, "published"),
        (1, "archived"),
    ]
    with connect() as db:
        assert (
            db.execute(
                "SELECT count(*) AS n FROM rules WHERE profile_id=%s AND number=3",
                (profile["profile_id"],),
            ).fetchone()["n"]
            == 0
        )
    c.post("/login", json={"email": "first@example.org", "password": "test-password"})
    assert c.post("/checks", json=body).status_code == 409
    assert c.get(path).json() == row
    body.update(number=2, previous_id=previous)
    repeat = c.post("/checks", json=body).json()
    assert len(repeat["items"]) == 2 and any(d["changed"] for d in repeat["comparison"])
    with connect() as db:
        db.execute(
            "ALTER TABLE rule_results ADD CONSTRAINT simulate_failure CHECK (false) NOT VALID"
        )
    assert c.post("/checks", json=body).status_code == 500
    failed = c.get("/checks").json()[0]
    assert failed["state"] == "failed" and failed["summary"] is None
    assert c.get("/checks/" + failed["id"]).status_code == 404
