import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

from lxml import etree

from .checks import get_completed

STATUS = {
    "error": "Ошибка",
    "warning": "Предупреждение",
    "manual": "Требуется ручная проверка",
    "ok": "Соответствие",
}
WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
W = f"{{{WORD}}}"
INVALID_XML = re.compile(
    r"[^\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]"
)


def readable_criterion(value):
    if isinstance(value, dict):
        return f"от {value['min']:g} до {value['max']:g} включительно"
    if isinstance(value, list):
        return ", ".join(map(str, value))
    return str(value)


def docx_report(check, generated_at):
    document = etree.Element(W + "document", nsmap={"w": WORD})
    body = etree.SubElement(document, W + "body")

    def paragraph(text, *, size=22, heading=False):
        for line in str(text).splitlines() or [""]:
            p = etree.SubElement(body, W + "p")
            props = etree.SubElement(p, W + "pPr")
            if heading:
                etree.SubElement(props, W + "keepNext")
            etree.SubElement(
                props,
                W + "spacing",
                {W + "before": "120" if heading else "0", W + "after": "80"},
            )
            run = etree.SubElement(p, W + "r")
            style = etree.SubElement(run, W + "rPr")
            etree.SubElement(
                style,
                W + "rFonts",
                {W + "ascii": "Arial", W + "hAnsi": "Arial", W + "cs": "Arial"},
            )
            if heading:
                etree.SubElement(style, W + "b")
            etree.SubElement(style, W + "sz", {W + "val": str(size)})
            t = etree.SubElement(
                run,
                W + "t",
                {"{http://www.w3.org/XML/1998/namespace}space": "preserve"},
            )
            t.text = INVALID_XML.sub("�", line)

    def date(value):
        return value.astimezone(UTC).strftime("%d.%m.%Y %H:%M UTC")

    paragraph("DockCheck · Отчёт о проверке", size=36, heading=True)
    paragraph(f"Документ: {check['file_name']}")
    paragraph(f"Профиль: {check['profile_name']} · версия {check['number']}")
    paragraph(f"Проверка: {date(check['started_at'])}")
    paragraph(f"Отчёт сформирован: {date(generated_at)}")
    paragraph("Сводка", size=28, heading=True)
    summary = check["summary"]
    paragraph(
        f"Ошибки: {summary['error']}   Предупреждения: {summary['warning']}   Вручную: {summary['manual']}   Соответствия: {summary['ok']}"
    )
    if summary["manual"]:
        paragraph(
            "Пункты со статусом «Требуется ручная проверка» необходимо оценить отдельно."
        )

    for status, label in STATUS.items():
        items = [item for item in check["items"] if item["status"] == status]
        if not items:
            continue
        paragraph(f"{label} · {len(items)}", size=28, heading=True)
        for item in items:
            paragraph(
                f"{item['section']} · {item['requirement']} ({item['code']})",
                size=24,
                heading=True,
            )
            paragraph(f"Критерий: {readable_criterion(item['criterion'])}")
            paragraph(item["explanation"])
            if status != "ok":
                paragraph(f"Рекомендация: {item['advice']}")
            if item.get("occurrences"):
                for place in item["occurrences"]:
                    paragraph(f"{place['location']} · Обнаружено: {place['actual']}")
                    if place.get("quote"):
                        paragraph(f"Цитата: «{place['quote']}»")
            else:
                if item.get("actual"):
                    paragraph(f"Обнаружено: {item['actual']}")
                if item.get("location"):
                    paragraph(f"Место: {item['location']}")

    if check.get("comparison"):
        paragraph("Сравнение с предыдущей проверкой", size=28, heading=True)
        for item in check["comparison"]:
            before = STATUS.get(item["before"], "—")
            after = STATUS.get(item["after"], "—")
            changed = " · Условия изменились" if item["changed"] else ""
            paragraph(f"{item['code']}: {before} → {after}{changed}")

    section = etree.SubElement(body, W + "sectPr")
    etree.SubElement(section, W + "pgSz", {W + "w": "11906", W + "h": "16838"})
    etree.SubElement(
        section,
        W + "pgMar",
        {
            **{W + side: "1134" for side in ("top", "right", "bottom", "left")},
            W + "header": "567",
            W + "footer": "567",
            W + "gutter": "0",
        },
    )
    result = BytesIO()
    with ZipFile(result, "w", ZIP_DEFLATED) as archive:
        archive.writestr(
            "[Content_Types].xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>""",
        )
        archive.writestr(
            "_rels/.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>""",
        )
        archive.writestr(
            "word/document.xml",
            etree.tostring(
                document, encoding="UTF-8", xml_declaration=True, standalone=True
            ),
        )
    return result.getvalue()


@dataclass
class CheckReport:
    generatedAt: datetime
    content: bytes

    @classmethod
    def build(cls, check, report_format="json"):
        now = datetime.now(UTC)
        if report_format == "docx":
            return cls(now, docx_report(check, now))
        return cls(
            now,
            json.dumps(
                dict(check, generatedAt=now), ensure_ascii=False, indent=2, default=str
            ).encode(),
        )


def export(owner_id, check_id, report_format="json"):
    return CheckReport.build(get_completed(owner_id, check_id), report_format)
