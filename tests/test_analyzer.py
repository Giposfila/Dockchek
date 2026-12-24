from io import BytesIO
from types import SimpleNamespace
from unittest.mock import Mock
from zipfile import ZipFile

import pytest

from dockcheck.analyzer import MAIN, DocumentAnalyzer, W, validate
from dockcheck.profiles import Rule
from dockcheck.stu import RULES


def sample():
    """Формирует минимальный DOCX с наследуемыми стилями и альбомной страницей.

    Returns:
        bytes: Байты тестового DOCX.
    """
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr(
            "[Content_Types].xml",
            f'<Types><Override PartName="/word/document.xml" ContentType="{MAIN}"/></Types>',
        )
        archive.writestr(
            "word/styles.xml",
            f'''<w:styles xmlns:w="{W[1:-1]}">
   <w:style w:styleId="base"><w:pPr><w:jc w:val="both"/><w:ind w:firstLine="709"/><w:spacing w:line="360"/></w:pPr><w:rPr><w:sz w:val="28"/><w:rFonts w:hAnsi="Times New Roman"/></w:rPr></w:style>
   <w:style w:styleId="body"><w:basedOn w:val="base"/></w:style></w:styles>''',
        )
        archive.writestr(
            "word/document.xml",
            f'''<w:document xmlns:w="{W[1:-1]}"><w:body>
   <w:p><w:pPr><w:pStyle w:val="body"/></w:pPr><w:r><w:t>Основной текст</w:t></w:r>
   <w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>мелкий текст</w:t></w:r></w:p>
   <w:p><w:r><w:t>Таблица 1 - Данные</w:t></w:r></w:p>
   <w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>
   <w:pgMar w:left="1134" w:right="1134" w:top="1701" w:bottom="567"/></w:sectPr>
  </w:body></w:document>''',
        )
    return stream.getvalue()


def test_inheritance_and_orientation():
    """Проверяет извлечение наследуемого оформления и альбомных полей.

    Returns:
        None: Несовпадение параметров или цитат приводит к падению теста.
    """
    raw = sample()
    validate(raw)
    doc = SimpleNamespace(openStream=lambda: BytesIO(raw))
    data = DocumentAnalyzer().extract(doc)
    results = {r.code: r.evaluate(data) for r in RULES}
    for key in (
        "LAND_TOP_MARGIN",
        "LAND_LEFT_MARGIN",
        "LAND_RIGHT_MARGIN",
        "LAND_BOTTOM_MARGIN",
        "PAGE_SIZE",
        "FONT",
        "LINE",
        "INDENT",
        "ALIGN",
    ):
        assert results[key].status == "ok", key
    assert results["SIZE"].status == "error"
    assert results["SIZE"].actual == "10.0"
    assert results["SIZE"].location == "Абзац 1"
    assert "мелкий текст" in results["SIZE"].occurrences[0].quote
    assert results["TABLE_LABEL"].occurrences[0].quote == "Таблица 1 - Данные"
    assert not results["FONT"].occurrences
    assert results["TABLE_LABEL"].status == "warning"
    assert results["LEFT_MARGIN"].status == "manual"
    assert results["TITLE"].status == "manual"
    assert data == DocumentAnalyzer().extract(doc)


def test_rule_isolation():
    """Проверяет изоляцию ошибки правила от сбоя всего анализа.

    Returns:
        None: Тест проверяет вызовы завершения и фиксации сбоя.
    """
    doc = SimpleNamespace(openStream=lambda: BytesIO(sample()))
    broken = Mock()
    broken.evaluate.side_effect = ValueError
    check = Mock(document=doc, rules=[broken, RULES[0]])
    assert DocumentAnalyzer().run(check)
    assert len(check.complete.call_args.args[0]) == 2
    broken.manual.assert_called_once()
    check.document = SimpleNamespace(openStream=lambda: BytesIO(b"invalid"))
    assert not DocumentAnalyzer().run(check)
    check.fail.assert_called_once()
    check.complete.assert_called_once()


@pytest.mark.parametrize(
    ("value", "status"), [(10, "ok"), (12, "ok"), (13, "error"), (None, "manual")]
)
def test_range(value, status):
    """Проверяет включённые границы диапазона и отсутствие измерения.

    Args:
        value (int | None): Тестовое измерение.
        status (str): Ожидаемый статус результата.

    Returns:
        None: Тест сравнивает вычисленный и ожидаемый статусы.
    """
    spec = next(r for r in RULES if r.code == "SIZE").model_dump()
    spec["criterion"] = {"min": 10, "max": 12}
    assert Rule(**spec).evaluate({"SIZE": [("p1", value)]}).status == status


def test_all_locations_and_long_paragraph():
    """Проверяет сохранение всех замечаний и выбор цитаты из длинного абзаца.

    Returns:
        None: Тест сверяет количество мест и текст последней цитаты.
    """
    from dockcheck.analyzer import Parameters

    data = Parameters()
    for i in range(12):
        loc = f"Абзац {i + 1}"
        data.add("SIZE", loc, 10)
        data.quotes[loc] = "начало " * 50 + f"ошибка {i}"
        data.fragments["SIZE", loc, 10] = f"ошибка {i}"
    result = next(r for r in RULES if r.code == "SIZE").evaluate(data)
    assert len(result.occurrences) == 12
    assert result.occurrences[-1].quote.endswith("ошибка 11")
