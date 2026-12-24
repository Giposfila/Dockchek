// The renderer is isolated from the application styles and document scripts.
const previewMarkup = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:;">
<style>
html,body{margin:0;background:#e8edf5}
.docx-wrapper{padding:16px!important;background:#e8edf5!important;min-width:max-content}
.docx-wrapper section.docx{margin-bottom:16px!important}
.docx p.dc-warning{background-color:#ffecab!important;outline:1px solid #d5a430;cursor:pointer}
.docx p.dc-error{background-color:#ffd9d4!important;outline:1px solid #d66b5e;cursor:pointer}
.docx p.dc-active{outline:3px solid #2457d7!important;outline-offset:2px}
.docx p[tabindex]:focus-visible{outline:3px solid #2457d7!important;outline-offset:2px}
</style></head><body></body></html>`;

/**
 * Сводит пробельные символы к одному пробелу для поиска цитат.
 *
 * @param {string|null|undefined} text — Текст из OOXML или DOM предпросмотра.
 * @returns {string} Нормализованный текст без пробелов по краям.
 */
const normalizeDocText = (text) => String(text || "").replace(/\s+/gu, " ").trim();

/**
 * Подготавливает модель DOCX с исходной нумерацией абзацев для привязки замечаний.
 *
 * @param {ArrayBuffer} data — Байты исходного файла Word.
 * @param {Object} options — Настройки разбора и отображения docx-preview.
 * @returns {Promise<Object>} Модель DOCX с CSS-классами номеров абзацев и разделов.
 */
async function parseWithParagraphNumbers(data, options) {
  // Insert temporary bookmarks in an in-memory copy. The renderer flattens
  // content controls, so counting its HTML paragraphs can shift Word ordinals.
  const archive = await JSZip.loadAsync(data);
  const part = "word/document.xml";
  const xml = new DOMParser().parseFromString(
    await archive.file(part).async("string"), "application/xml");
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const body = xml.getElementsByTagNameNS(ns, "body")[0];
  const paragraphs = [...body.children].filter((el) => el.namespaceURI === ns && el.localName === "p");
  const prefix = "dc" + Array.from(crypto.getRandomValues(new Uint32Array(2))).join("_") + "_";
  const markers = new Map();
  let section = 1;
  const usedIds = new Set([...xml.getElementsByTagNameNS(ns, "bookmarkStart")].map((el) => el.getAttributeNS(ns, "id")));
  let nextId = 2147483647;
  paragraphs.forEach((p, index) => {
    const start = xml.createElementNS(ns, "w:bookmarkStart");
    const end = xml.createElementNS(ns, "w:bookmarkEnd");
    const name = prefix + (index + 1);
    while (usedIds.has(String(nextId))) nextId--;
    const id = String(nextId--);
    start.setAttributeNS(ns, "w:id", id);
    start.setAttributeNS(ns, "w:name", name);
    end.setAttributeNS(ns, "w:id", id);
    const properties = [...p.children].find((el) => el.namespaceURI === ns && el.localName === "pPr");
    p.insertBefore(start, properties ? properties.nextSibling : p.firstChild);
    start.after(end);
    markers.set(name, {id, number: index + 1, section});
    if (properties?.getElementsByTagNameNS(ns, "sectPr").length) section++;
  });
  archive.file(part, new XMLSerializer().serializeToString(xml));
  const model = await docx.parseAsync(await archive.generateAsync({type: "arraybuffer"}), options);
  for (const p of model.documentPart.body.children) {
    if (p.type !== "paragraph") continue;
    const mark = (p.children || []).find((el) => el.type === "bookmarkStart" && markers.has(el.name));
    if (!mark) continue;
    const marker = markers.get(mark.name);
    p.className = [p.className, "dc-paragraph-" + marker.number, "dc-section-" + marker.section].filter(Boolean).join(" ");
    p.children = p.children.filter((el) => el !== mark && !(el.type === "bookmarkEnd" && el.id === marker.id));
  }
  return model;
}

/**
 * Находит абзац по месту и цитате, исключая неоднозначные совпадения.
 *
 * @param {Document} doc — Документ внутри iframe.
 * @param {Object} place — Метаданные места из результата правила.
 * @param {string} place.location — Метка абзаца, раздела или колонтитула.
 * @param {string|null} [place.quote] — Цитата для проверки привязки.
 * @returns {Element[]} Найденные абзацы или пустой массив.
 */
function locateFinding(doc, place) {
  const quote = normalizeDocText(place.quote);
  const number = /^Абзац (\d+)$/.exec(place.location);
  if (number) {
    const indexed = [...doc.querySelectorAll(".dc-paragraph-" + number[1])];
    if (indexed.length && (!quote || normalizeDocText(indexed.map((p) => p.textContent).join("")).includes(quote))) {
      return indexed;
    }
  }
  const section = /^Раздел Word (\d+)(?: · колонтитул)?$/.exec(place.location);
  if (section) {
    const paragraphs = [...doc.querySelectorAll(".dc-section-" + section[1])];
    if (place.location.includes("колонтитул")) {
      const pages = new Set(paragraphs.map((p) => p.closest("section.docx")));
      // A repeated footer belongs to every rendered page of the Word section.
      const matches = [...pages].flatMap((page) => page ? [...page.querySelectorAll("footer p")] : [])
        .filter((p) => quote && normalizeDocText(p.textContent).includes(quote));
      if (matches.length) return matches;
    } else {
      const start = paragraphs.find((p) => normalizeDocText(p.textContent));
      if (start && (!quote || normalizeDocText(start.textContent).includes(quote))) return [start];
    }
  }
  if (!quote) return [];
  const selector = place.location.includes("колонтитул") ? "footer p" : "section.docx > article p";
  const matches = [...doc.querySelectorAll(selector)].filter((el) =>
    normalizeDocText(el.textContent).includes(quote));
  // An ambiguous quote is kept in the report without guessing its position.
  return matches.length === 1 ? matches : [];
}

/**
 * Загружает оригинал, отображает его в iframe и привязывает замечания к абзацам.
 *
 * @param {Object} check — Завершённая проверка с идентификатором и результатами.
 * @param {HTMLIFrameElement} frame — Контейнер предпросмотра.
 * @param {HTMLElement} status — Элемент со статусом загрузки и счётчиком привязок.
 * @param {function(string[]): void} onSelect — Обработчик выбора замечаний по абзацу.
 * @returns {Promise<Object|null>} Индекс мест и действия предпросмотра или null, если экран уже
 *   закрыт.
 */
async function loadDocumentPreview(check, frame, status, onSelect) {
  const ready = new Promise((resolve) => frame.addEventListener("load", resolve, {once: true}));
  frame.srcdoc = previewMarkup;
  const response = await fetch("/checks/" + check.id + "/document", {
    credentials: "same-origin", cache: "no-store",
  });
  if (!response.ok) throw Error("Оригинал документа недоступен.");
  const data = await response.arrayBuffer();
  const options = {renderAltChunks: false, useBase64URL: true, ignoreLastRenderedPageBreak: false};
  const model = await parseWithParagraphNumbers(data, options);
  const nodes = await docx.renderDocument(model, options);
  await ready;
  if (!frame.isConnected) return null;
  const doc = frame.contentDocument;
  doc.body.append(...nodes);
  // Keep the preview in place even when the document contains external links.
  doc.querySelectorAll("a[href]").forEach((link) => link.removeAttribute("href"));

  const locations = new Map(), paragraphFindings = new Map();
  let total = 0;
  for (const item of check.items) {
    if (!["error", "warning"].includes(item.status)) continue;
    findings(item).forEach((place, index) => {
      total++;
      const key = item.code + ":" + index;
      const matches = locateFinding(doc, place);
      if (!matches.length) return;
      locations.set(key, matches);
      for (const p of matches) {
        p.classList.add("dc-" + item.status);
        if (!paragraphFindings.has(p)) paragraphFindings.set(p, []);
        paragraphFindings.get(p).push(key);
        p.tabIndex = 0;
      }
    });
  }
  let active = [];
  let activeAnchor;
  /**
   * Выделяет абзацы для выбранных замечаний и при необходимости прокручивает к ним.
   *
   * @param {string[]} keys — Ключи замечаний.
   * @param {boolean} [scroll=true] — Нужно ли прокрутить к выделенному месту.
   * @param {Element} [anchor] — Предпочтительный абзац для прокрутки.
   * @returns {void}
   */
  function activate(keys, scroll = true, anchor) {
    const matches = [...new Set(keys.flatMap((key) => locations.get(key) || []))];
    active.forEach((p) => p.classList.remove("dc-active"));
    active = matches;
    activeAnchor = anchor || active[0];
    active.forEach((p) => p.classList.add("dc-active"));
    if (scroll) activeAnchor?.scrollIntoView({block:"center", behavior:"smooth"});
  }
  /**
   * Выбирает замечания, привязанные к нажатому абзацу.
   *
   * @param {MouseEvent|KeyboardEvent} event — Действие пользователя внутри предпросмотра.
   * @returns {void}
   */
  function selectParagraph(event) {
    const p = event.target.closest("p");
    const keys = paragraphFindings.get(p);
    if (keys) {
      activate(keys, false, p);
      onSelect(keys);
    }
  }
  doc.addEventListener("click", selectParagraph);
  doc.addEventListener("keydown", (event) => {
    if (!["Enter", " "].includes(event.key) || !paragraphFindings.has(event.target)) return;
    event.preventDefault();
    selectParagraph(event);
  });
  const wrapper = doc.querySelector(".docx-wrapper");
  let actualSize = false;
  /**
   * Подбирает масштаб предпросмотра по ширине страницы и iframe.
   * @returns {void}
   */
  function fit() {
    if (!wrapper || !frame.isConnected) return;
    const pages = [...wrapper.querySelectorAll("section.docx")];
    const width = Math.max(1, ...pages.map((p) => p.offsetWidth)) + 32;
    wrapper.style.zoom = actualSize ? 1 : Math.max(0.35, Math.min(1, frame.clientWidth / width));
  }
  fit();
  const observer = new ResizeObserver(() => {
    if (frame.isConnected) fit();
    else observer.disconnect();
  });
  observer.observe(frame);
  status.textContent = total
    ? "Отмечено " + locations.size + " из " + total + " замечаний"
    : "Замечаний для подсветки нет";
  return {
    locations,
    activate,
    /**
     * Переключает масштаб между подгонкой по ширине и фактическим размером.
     * @returns {boolean} Включён ли фактический размер.
     */
    toggleZoom() {
      actualSize = !actualSize;
      fit();
      activeAnchor?.scrollIntoView({block: "center"});
      return actualSize;
    },
  };
}
