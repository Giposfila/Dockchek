import logging
import posixpath
import re
from collections import defaultdict
from io import BytesIO
from zipfile import ZipFile

from lxml import etree as ET

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
MAIN = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
)
STRUCT = {
    "РЕФЕРАТ",
    "АННОТАЦИЯ",
    "СОДЕРЖАНИЕ",
    "ВВЕДЕНИЕ",
    "ЗАКЛЮЧЕНИЕ",
    "СПИСОК СОКРАЩЕНИЙ",
    "СПИСОК ИСПОЛЬЗОВАННЫХ ИСТОЧНИКОВ",
    "ПРИЛОЖЕНИЕ",
}


def xml(z, name):
    """Читает XML-часть DOCX без разрешения внешних сущностей.

    Args:
        z (ZipFile): Открытый архив документа.
        name (str): Путь к XML-файлу внутри архива.

    Returns:
        Element: Корневой элемент XML. Объявление DTD вызывает исключение.
    """
    root = ET.fromstring(
        z.read(name), ET.XMLParser(resolve_entities=False, no_network=True)
    )
    if root.getroottree().docinfo.doctype:
        raise ValueError("DTD")
    return root


def validate(data):
    """Проверяет, что загруженные байты образуют поддерживаемый DOCX.

    Args:
        data (bytes): Загруженный файл целиком.

    Returns:
        None: Недопустимый формат, структура или размер приводят к исключению.
    """
    with ZipFile(BytesIO(data)) as z:
        files = z.infolist()
        if (
            len(files) > 3000
            or len(set(z.namelist())) != len(files)
            or sum(f.file_size for f in files) > 120 * 1024**2
            or z.getinfo("word/document.xml").file_size > 20 * 1024**2
        ):
            raise ValueError("Archive limits")
        if any(
            f.flag_bits & 1 or f.filename.lower().endswith("vbaproject.bin")
            for f in files
        ):
            raise ValueError("Unsupported archive")
        if not any(
            n.get("PartName") == "/word/document.xml" and n.get("ContentType") == MAIN
            for n in xml(z, "[Content_Types].xml")
        ):
            raise ValueError("Content type")
        doc = xml(z, "word/document.xml")
        if doc.tag != W + "document" or doc.find(W + "body") is None or z.testzip():
            raise ValueError("Invalid document")


def attr(node, key="val", default=None):
    """Читает атрибут из пространства имён WordprocessingML.

    Args:
        node (Element | None): Элемент, в котором ищется атрибут.
        key (str): Локальное имя атрибута.
        default (str | None): Значение, если атрибут отсутствует.

    Returns:
        str | None: Значение атрибута или переданное значение по умолчанию.
    """
    return node.get(W + key, default) if node is not None else default


def value(nodes, tag, key="val", default=None):
    """Находит первое заданное свойство в порядке приоритета.

    Args:
        nodes (list): Узлы свойств в порядке от прямых настроек к наследуемым.
        tag (str): Имя дочернего элемента свойства.
        key (str): Имя атрибута в этом элементе.
        default (str | None): Запасное значение.

    Returns:
        str | None: Найденное значение, признак включения или запасное значение.
    """
    for n in nodes:
        if n is None:
            continue
        child = n.find(W + tag)
        if child is None:
            continue
        v = attr(child, key)
        if v is not None:
            return v
        if tag in ("b", "u"):
            return "1"
    return default


def scale(x, factor):
    """Переводит числовое значение в другую единицу измерения.

    Args:
        x (str | float | None): Исходное число или строковое значение из XML.
        factor (float): Множитель для перевода.

    Returns:
        float | None: Число с точностью до сотых или None при ошибке преобразования.
    """
    try:
        return round(float(x) * factor, 2)
    except (TypeError, ValueError):
        return None


def mm(x):
    """Переводит твипы Word в миллиметры.

    Args:
        x (str | float | None): Размер или отступ в твипах.

    Returns:
        float | None: Размер в миллиметрах с точностью до десятых.
    """
    n = scale(x, 25.4 / 1440)
    return round(n, 1) if n is not None else None


class Styles:
    def __init__(self, z):
        """Загружает стили документа и свойства по умолчанию.

        Args:
            z (ZipFile): Открытый архив DOCX.

        Returns:
            None: Таблица стилей и значения по умолчанию сохраняются в экземпляре.
        """
        root = (
            xml(z, "word/styles.xml")
            if "word/styles.xml" in z.namelist()
            else ET.Element("empty")
        )
        self.styles = {attr(n, "styleId"): n for n in root.findall(W + "style")}
        self.default = next(
            (
                k
                for k, n in self.styles.items()
                if attr(n, "default") == "1" and attr(n, "type") == "paragraph"
            ),
            "Normal",
        )
        self.defaults = {
            t: root.find(f"{W}docDefaults/{W}{t}Default/{W}{t}") for t in ("pPr", "rPr")
        }

    def chain(self, key):
        """Перебирает базовые стили, ограничивая глубину и исключая циклы.

        Args:
            key (str | None): Идентификатор начального стиля.

        Yields:
            Element: Стиль из цепочки наследования, начиная с запрошенного.
        """
        seen = set()
        while key in self.styles and key not in seen and len(seen) < 32:
            seen.add(key)
            style = self.styles[key]
            yield style
            key = attr(style.find(W + "basedOn"))

    def paragraph(self, p):
        """Собирает прямые и наследуемые свойства абзаца.

        Args:
            p (Element): Абзац WordprocessingML.

        Returns:
            tuple: Идентификатор стиля, узлы свойств абзаца и узлы оформления текста.
        """
        direct = p.find(W + "pPr")
        key = value([direct], "pStyle", default=self.default)
        chain = list(self.chain(key))
        return (
            key,
            [direct, *[s.find(W + "pPr") for s in chain], self.defaults["pPr"]],
            [s.find(W + "rPr") for s in chain],
        )

    def runs(self, p, base):
        """Извлекает оформление текстовых фрагментов в абзаце.

        Args:
            p (Element): Абзац, содержащий текстовые фрагменты.
            base (list): Узлы оформления текста, наследуемые от стиля абзаца.

        Yields:
            dict: Текст фрагмента, шрифт, размер, начертание и подчёркивание.
        """
        for r in p.iter(W + "r"):
            text = "".join(t.text or "" for t in r.findall(W + "t")).strip()
            if not text:
                continue
            direct = r.find(W + "rPr")
            nodes = [
                direct,
                *[s.find(W + "rPr") for s in self.chain(value([direct], "rStyle"))],
                *base,
                self.defaults["rPr"],
            ]
            font = None
            key = "hAnsi" if not text.isascii() else "ascii"
            for node in nodes:
                if node is None:
                    continue
                fonts = node.find(W + "rFonts")
                if attr(fonts, key + "Theme"):
                    break
                font = attr(fonts, key, attr(fonts, "ascii"))
                if font:
                    break
            yield {
                "fragment": text,
                "FONT": font,
                "SIZE": scale(value(nodes, "sz"), 0.5),
                "BOLD": "обычное"
                if value(nodes, "b") in (None, "false", "0", "off")
                else "полужирное",
                "UNDER": "нет"
                if value(nodes, "u") in (None, "none", "0", "false")
                else "есть",
            }


def paragraph_values(nodes):
    """Вычисляет форматирование на уровне всего абзаца.

    Args:
        nodes (list): Свойства абзаца в порядке приоритета.

    Returns:
        dict: Выравнивание, отступ первой строки и межстрочный интервал.
    """
    align = value(nodes, "jc", default="left")
    indent = 0
    for n in nodes:
        if n is None:
            continue
        ind = n.find(W + "ind")
        if ind is None:
            continue
        if attr(ind, "firstLineChars") or attr(ind, "hangingChars"):
            indent = None
            break
        if attr(ind, "hanging"):
            indent = scale(attr(ind, "hanging"), -25.4 / 1440)
            break
        if attr(ind, "firstLine"):
            indent = mm(attr(ind, "firstLine"))
            break
    line = value(nodes, "spacing", "line")
    mode = value(nodes, "spacing", "lineRule", "auto")
    return {
        "ALIGN": {
            "left": "слева",
            "start": "слева",
            "both": "по ширине",
            "center": "центр",
        }.get(align, align),
        "INDENT": indent,
        "LINE": scale(line, 1 / 240) if mode == "auto" else mode,
    }


def has_page(p):
    """Определяет, содержит ли абзац поле номера страницы PAGE.

    Args:
        p (Element): Абзац колонтитула.

    Returns:
        bool: Найдено ли поле в простой форме или в инструкции Word.
    """
    return bool(
        re.search(
            r"\bPAGE\b",
            "".join(n.text or "" for n in p.iter(W + "instrText"))
            + " "
            + " ".join(attr(n, "instr", "") for n in p.iter(W + "fldSimple")),
            re.IGNORECASE,
        )
    )


class Parameters(defaultdict):
    def __init__(self):
        """Подготавливает хранилище измерений и связанных с ними цитат.

        Returns:
            None: Создаются списки значений и индексы фрагментов по месту.
        """
        super().__init__(list)
        self.quotes = {}
        self.fragments = {}

    def excerpt(self, key, loc, value):
        """Выбирает цитату до 160 символов вокруг проблемного фрагмента.

        Args:
            key (str): Код измеренного параметра.
            loc (str): Метка места в документе.
            value (str | float): Фактическое значение параметра.

        Returns:
            str | None: Текст для поиска в Word, если его удалось извлечь.
        """
        paragraph = self.quotes.get(loc, "")
        fragment = self.fragments.get((key, loc, value), "")
        # Keep the affected run in view even near the end of a long paragraph.
        offset = max(0, paragraph.find(fragment) - 48)
        quote = paragraph[offset : offset + 160].strip()
        if fragment and fragment not in quote:
            quote = fragment[:160]
        return quote or None

    def add(self, key, loc, x):
        """Добавляет измерение параметра вместе с указанием места.

        Args:
            key (str): Код параметра.
            loc (str): Метка места в документе.
            x (str | float | None): Измеренное значение или признак отсутствия данных.

        Returns:
            None: Пара добавляется в список измерений параметра.
        """
        self[key].append((loc, x))

    def formatting(self, styles, p, loc, prefix, keys):
        """Сохраняет измерения абзаца и первого фрагмента для каждого значения.

        Args:
            styles (Styles): Стили, используемые при извлечении.
            p (Element): Проверяемый абзац.
            loc (str): Метка места в документе.
            prefix (str): Префикс кодов для типа абзаца.
            keys (str): Коды параметров через пробел.

        Returns:
            None: Измерения и цитаты записываются в текущий экземпляр.
        """
        _, nodes, base = styles.paragraph(p)
        para = paragraph_values(nodes)
        runs = list(styles.runs(p, base))
        for key in keys.split():
            if key in para:
                self.add(prefix + key, loc, para[key])
                continue
            fragments = {}
            for run in runs:
                fragments.setdefault(run[key], " ".join(run["fragment"].split()))
            for x in fragments or [None]:
                self.add(prefix + key, loc, x)
                if x is not None:
                    self.fragments.setdefault((prefix + key, loc, x), fragments[x])


def sections(z, body, styles, data):
    """Извлекает размеры страниц, поля и оформление номеров страниц.

    Args:
        z (ZipFile): Архив DOCX с колонтитулами и связями.
        body (Element): Тело документа WordprocessingML.
        styles (Styles): Стили документа.
        data (Parameters): Хранилище измерений и цитат.

    Returns:
        None: Данные добавляются для каждого раздела Word.
    """
    rel = "word/_rels/document.xml.rels"
    links = (
        {
            n.get("Id"): posixpath.normpath(
                posixpath.join("word", n.get("Target", ""))
            ).lstrip("/")
            for n in xml(z, rel)
            if n.get("TargetMode") != "External"
        }
        if rel in z.namelist()
        else {}
    )
    footers = {}
    cache = {}
    # A paragraph-level sectPr ends its section. Use its first text as a landmark.
    starts = []
    first_text = ""
    for p in body.findall(W + "p"):
        if not first_text:
            first_text = text(p)[:160]
        if p.find(W + "pPr/" + W + "sectPr") is not None:
            starts.append(first_text)
            first_text = ""
    starts.append(first_text)
    for i, s in enumerate(body.iter(W + "sectPr"), 1):
        loc = f"Раздел Word {i}"
        if i <= len(starts):
            data.quotes[loc] = starts[i - 1]
        size = s.find(W + "pgSz")
        w, h = mm(attr(size, "w")), mm(attr(size, "h"))
        data.add(
            "PAGE_SIZE",
            loc,
            " × ".join(f"{v:g}" for v in sorted([w, h])) if w and h else None,
        )
        land = attr(size, "orient") == "landscape" or (w and h and w > h)
        for side in ("left", "right", "top", "bottom"):
            data.add(
                ("LAND_" if land else "") + side.upper() + "_MARGIN",
                loc,
                mm(attr(s.find(W + "pgMar"), side)),
            )
        for ref in s.findall(W + "footerReference"):
            path = links.get(ref.get(RID))
            if path not in cache:
                cache[path] = (
                    [p for p in xml(z, path).iter(W + "p") if has_page(p)]
                    if path in z.NameToInfo
                    else []
                )
            footers[attr(ref, "type")] = cache[path]
        for p in footers.get("default", []):
            data.quotes[loc + " · колонтитул"] = text(p)
            data.formatting(
                styles, p, loc + " · колонтитул", "PAGE_", "ALIGN INDENT FONT"
            )
            data.formatting(styles, p, loc + " · колонтитул", "FOOTER_", "SIZE")
        if i == 1:
            special = s.find(W + "titlePg")
            first = (
                "first"
                if special is not None
                and attr(special, "val") not in ("0", "false", "off")
                else "default"
            )
            if footers.get("default"):
                data.add("TITLE_PAGE", loc, "видно" if footers.get(first) else "скрыто")


def text(p):
    """Собирает текст элемента Word и нормализуйте пробелы.

    Args:
        p (Element): Элемент, содержащий текстовые узлы.

    Returns:
        str: Объединённый текст без повторяющихся и крайних пробелов.
    """
    return " ".join("".join(n.text or "" for n in p.iter(W + "t")).split())


def paragraphs(body, styles, data):
    """Распознаёт виды абзацев и измеряет их оформление.

    Args:
        body (Element): Тело документа с абзацами.
        styles (Styles): Стили документа.
        data (Parameters): Хранилище измерений и цитат.

    Returns:
        None: Результаты добавляются с номерами абзацев исходного документа.
    """
    rows = [(p, text(p)) for p in body.findall(W + "p")]
    has_university = any("университет" in s.lower() for _, s in rows[:8])
    start = next(
        (
            i + 1
            for i, (_, t) in enumerate(rows[:80])
            if has_university
            and re.fullmatch(r"[А-ЯЁа-яё .–-]+(?:19|20)\d\d(?: г\.?)?", t)
        ),
        0,
    )
    counts = defaultdict(int)
    bib = False
    for i, (p, t) in enumerate(rows, start=1):
        if i <= start or not t:
            continue
        key, nodes, _ = styles.paragraph(p)
        if (
            re.match("toc|оглавление", key, re.IGNORECASE)
            or p.find(".//" + W + "instrText") is not None
            and "PAGEREF" in "".join(p.itertext())
        ):
            continue
        loc = f"Абзац {i}"
        data.quotes[loc] = t
        upper = t.upper()
        if upper in STRUCT or re.fullmatch("ПРИЛОЖЕНИЕ [А-ЯA-Z]", upper):
            bib = upper.startswith("СПИСОК ИСПОЛЬЗОВАННЫХ")
            data.add("STRUCT_CASE", loc, "прописные" if t == upper else "смешанный")
            data.formatting(styles, p, loc, "STRUCT_", "ALIGN INDENT BOLD UNDER")
            continue
        if bib:
            counts["bib"] += 1
            m = re.match(r"(\d{1,6})[.) ]", t)
            data.add(
                "BIB_NUM",
                loc,
                ("последовательно" if int(m[1]) == counts["bib"] else m[1])
                if m
                else None,
            )
            if m:
                data.formatting(styles, p, loc, "BIB_", "INDENT")
            continue
        cap = re.match(
            r"^(Таблица|Рисунок)\s+((?:[А-ЯA-Z]|\d{1,6})\.)?(\d{1,6})\b(.*)",
            t,
            re.IGNORECASE,
        )
        if cap and re.match(r"^\s*[-–—:]", cap[4]):
            table = cap[1].lower() == "таблица"
            prefix = "TABLE_" if table else "FIG_"
            group = (prefix, cap[2])
            counts[group] += 1
            data.add(
                prefix + "NUM",
                loc,
                "последовательно" if int(cap[3]) == counts[group] else cap[3],
            )
            good = (
                cap[1].istitle()
                and re.match(r" – [А-ЯЁA-Z0-9]", cap[4])
                and not (table and t.endswith("."))
            )
            data.add(
                prefix + "LABEL",
                loc,
                "по образцу" if good else "проверьте тире, регистр и пунктуацию",
            )
            data.formatting(
                styles, p, loc, prefix, "ALIGN SIZE " + ("INDENT" if table else "FONT")
            )
            continue
        head = re.match(r"^(?:\d+\.)*\d+\.?\s+([А-ЯЁA-Za-zа-яё])", t)
        if (
            head
            or re.match("heading|заголовок", key, re.IGNORECASE)
            or value(nodes, "outlineLvl") in ("0", "1", "2", "3")
        ):
            data.formatting(
                styles, p, loc, "HEAD_", "BOLD UNDER" + (" INDENT" if head else "")
            )
            data.add(
                "HEAD_CASE",
                loc,
                "прописная" if (head[1] if head else t[0]).isupper() else "строчная",
            )
            data.add("HEAD_END", loc, "есть" if t.endswith(".") else "нет")
            continue
        if (
            any(n is not None and n.find(W + "numPr") is not None for n in nodes)
            or p.find(".//{*}oMath") is not None
        ):
            continue
        if not start and i <= 40 and has_university:
            continue
        data.formatting(styles, p, loc, "", "FONT SIZE LINE INDENT ALIGN")


class DocumentAnalyzer:
    def extract(self, doc):
        """Разбирает исходный DOCX и собирает параметры для правил.

        Args:
            doc (Document): Документ, предоставляющий поток чтения оригинала.

        Returns:
            Parameters: Измерения разделов и абзацев с текстовыми ориентирами.
        """
        with doc.openStream() as stream, ZipFile(stream) as z:
            body = xml(z, "word/document.xml").find(W + "body")
            styles = Styles(z)
            data = Parameters()
            sections(z, body, styles, data)
            paragraphs(body, styles, data)
            return data

    def run(self, check):
        """Применяет правила и сохраняет итоговое состояние проверки.

        Args:
            check (DocumentCheck): Текущая проверка с документом и правилами.

        Returns:
            bool: Удалось ли выполнить анализ и сохранить результаты.
        """
        try:
            data = self.extract(check.document)
            items = []
            for rule in check.rules:
                try:
                    items.append(rule.evaluate(data))
                except Exception:  # noqa: BLE001 - isolate individual rule failures
                    items.append(rule.manual("Не удалось оценить параметр."))
            check.complete(items)
            return True
        except Exception as exc:  # noqa: BLE001 - persist failed state without document data
            logging.getLogger(__name__).error(
                "Check %s failed (%s)", check.id, type(exc).__name__
            )
            check.fail()
            return False
