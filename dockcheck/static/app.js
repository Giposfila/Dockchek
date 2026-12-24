/**
 * Находит первый DOM-элемент по CSS-селектору.
 *
 * @param {string} q — CSS-селектор.
 * @returns {Element|null} Найденный элемент или null.
 */
const $ = (q) => document.querySelector(q),
  auth = $("#auth"),
  output = $("#output"),
  workspace = $("#workspace"),
  form = $("#login"),
  upload = $("#upload"),
  version = $("#version");
let selectedFile,
  profileVersion,
  previous = null,
  register = false,
  authenticated = false,
  timer,
  profiles = [];
const labels = {
  error: "Ошибки",
  warning: "Предупреждения",
  manual: "Вручную",
  ok: "Соответствия",
};
/**
 * Экранирует значение для вставки в HTML-разметку.
 *
 * @param {*} s — Значение для вывода.
 * @returns {string} Текст с заменёнными специальными символами.
 */
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
/**
 * Показывает сообщение и заменяет таймер его скрытия.
 *
 * @param {string} t — Текст уведомления.
 * @returns {void}
 */
function message(t) {
  clearTimeout(timer);
  $("#message").textContent = t;
  $("#message").hidden = false;
  timer = setTimeout(() => ($("#message").hidden = true), 5500);
}
/**
 * Переносит признак активного раздела на выбранную кнопку.
 *
 * @param {string} [id] — Идентификатор кнопки. Без него выделение снимается.
 * @returns {void}
 */
function setCurrentTab(id) {
  $("nav [aria-current]")?.removeAttribute("aria-current");
  if (id) $("#" + id).setAttribute("aria-current", "page");
}
const navToggle = $("#nav-toggle");
const navigation = $("#main-nav");
/**
 * Определяет состояние раскрывающегося меню.
 * @returns {boolean} Открыто ли меню.
 */
const navigationExpanded = () => navToggle.getAttribute("aria-expanded") === "true";
/**
 * Переключает видимость мобильной навигации.
 * @returns {void}
 */
navToggle.onclick = () => navToggle.setAttribute("aria-expanded", String(!navigationExpanded()));
/**
 * Закрывает меню после выбора раздела или щелчка вне меню.
 *
 * @param {MouseEvent} event — Щелчок в документе.
 * @returns {void}
 */
document.addEventListener("click", (event) => {
  if (!navigationExpanded() || navToggle.contains(event.target)) return;
  const selected = event.target.closest("#main-nav button");
  if (selected || !navigation.contains(event.target)) {
    navToggle.setAttribute("aria-expanded", "false");
    if (selected) navToggle.focus();
  }
});
/**
 * Закрывает открытое мобильное меню по Escape и возвращает фокус.
 *
 * @param {KeyboardEvent} event — Нажатие клавиши.
 * @returns {void}
 */
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && navigationExpanded() && navToggle.getClientRects().length) {
    navToggle.setAttribute("aria-expanded", "false");
    navToggle.focus();
  }
});
/**
 * Показывает в интерфейсе ошибку необработанного промиса.
 *
 * @param {PromiseRejectionEvent} e — Событие с причиной отказа.
 * @returns {void}
 */
window.onunhandledrejection = (e) => message(e.reason.message);
class ConnectionError extends Error {}

/**
 * Отправляет запрос к приложению и обрабатывает ошибки или ход загрузки.
 *
 * @param {string} url — Путь API.
 * @param {string} [method="GET"] — Метод HTTP.
 * @param {Object|FormData} [body] — Данные JSON или файл с полями формы.
 * @param {number} [timeout=12000] — Таймаут в миллисекундах.
 * @returns {Promise<*>} JSON-ответ сервера или null при успешном ответе без тела.
 */
function api(url, method = "GET", body, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const uploading = body instanceof FormData;
    request.open(method, url);
    request.timeout = timeout;
    request.responseType = "json";
    if (method === "GET") request.setRequestHeader("Cache-Control", "no-cache");
    if (uploading) {
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const percent = Math.floor((100 * event.loaded) / event.total);
          $("#progress").textContent =
            percent < 100
              ? "Загрузка документа · " + percent + "%"
              : "Файл передан. Ждём подтверждения сервера…";
        }
      };
    } else if (body !== undefined) {
      request.setRequestHeader("Content-Type", "application/json");
    }
    request.onerror = () =>
      reject(
        new ConnectionError(
          "Связь с DockCheck прервалась. Проверьте, запущен ли сервер.",
        ),
      );
    request.ontimeout = () =>
      reject(new ConnectionError("Сервер DockCheck не ответил вовремя."));
    request.onload = () => {
      const { status, response } = request;
      if (status === 401 && url !== "/login" && url !== "/me") session(null);
      if ([502, 503, 504].includes(status)) {
        reject(
          new ConnectionError(
            response?.detail || "Сервер временно недоступен.",
          ),
        );
      } else if (status < 200 || status >= 300) {
        reject(
          new Error(
            response?.detail || "Ошибка сервера (HTTP " + status + ").",
          ),
        );
      } else if (
        response === null &&
        (method === "GET" || uploading || url === "/checks")
      ) {
        reject(new ConnectionError("Ответ сервера получен не полностью."));
      } else {
        resolve(response);
      }
    };
    request.send(uploading ? body : JSON.stringify(body));
  });
}

// The upload has its own unique document ID. Never resubmit a check
// when only its response was lost.
/**
 * Запускает проверку и при потере ответа ищет тот же запуск в истории.
 *
 * @param {Object} payload — Данные запроса на проверку.
 * @param {string} payload.document_id — Идентификатор загруженного DOCX.
 * @param {string} payload.profile_id — Идентификатор профиля.
 * @param {number} payload.number — Номер версии профиля.
 * @param {string|null} payload.previous_id — Предыдущая проверка для сравнения.
 * @returns {Promise<Object>} Результат завершённой проверки.
 */
async function startCheck(payload) {
  try {
    return await api("/checks", "POST", payload, 10000);
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
  }
  const deadline = Date.now() + 60000;
  let misses = 0;
  $("#progress").textContent = "Ищем результат в истории…";
  while (Date.now() < deadline) {
    try {
      const rows = await api("/checks", "GET", undefined, 3500);
      const run = rows.find(
        (row) =>
          row.document_id === payload.document_id &&
          row.profile_id === payload.profile_id &&
          row.number === payload.number &&
          row.previous_id === payload.previous_id,
      );
      if (run?.state === "completed") {
        return await api("/checks/" + run.id, "GET", undefined, 5000);
      }
      if (run?.state === "failed")
        throw Error("Проверка завершилась сбоем. Повторите запуск.");
      if (run) {
        misses = 0;
        $("#progress").textContent = "Проверка ещё выполняется…";
      } else {
        misses++;
      }
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      misses++;
    }
    if (misses >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  throw Error(
    "Файл загружен. Не удалось получить результат. Проверьте «Историю» перед повторным запуском.",
  );
}
/**
 * Синхронизирует состояние страницы с текущей сессией.
 *
 * @param {Object|null} u — Вошедший пользователь с ролью или null после выхода.
 * @returns {Promise<void>} Подготовка страницы и загрузка профилей завершены, если был вход.
 */
async function session(u) {
  $("#message").hidden = true;
  authenticated = !!u;
  if (auth.open) auth.close();
  $("#sign-in").hidden = !!u;
  navigation.hidden = !u;
  navToggle.hidden = !u;
  navToggle.setAttribute("aria-expanded", "false");
  output.hidden = true;
  workspace.hidden = false;
  $("#check-options").hidden = !u || !selectedFile;
  output.replaceChildren();
  if (!u) {
    setCurrentTab();
    form.reset();
    profileVersion = null;
    clearFile();
    return;
  }
  $("#manage").hidden = u.role !== "admin";
  await prepare(null, !!selectedFile);
}
/**
 * Открывает форму входа и показывает подсказку при выбранном файле.
 * @returns {void}
 */
function showAuth() {
  $("#auth-hint").hidden = !selectedFile;
  $("#auth-message").hidden = true;
  if (!auth.open) auth.showModal();
}
$("#sign-in").onclick = showAuth;
$("#cancel-auth").onclick = () => auth.close();
/**
 * Возвращает пользователя к форме проверки.
 *
 * @param {MouseEvent} event — Щелчок по логотипу.
 * @returns {void}
 */
$("#home").onclick = (event) => {
  event.preventDefault();
  if ($("#fileInput").disabled) return;
  if (authenticated) prepare();
  else { output.hidden = true; workspace.hidden = false; clearFile(); }
};
/**
 * Переключает форму авторизации между входом и регистрацией.
 * @returns {void}
 */
function toggle() {
  register = !register;
  $("#login h2").textContent = register ? "Регистрация" : "Вход";
  $("#login .primary").textContent = register ? "Зарегистрироваться" : "Войти";
  $("#toggle").textContent = register ? "Уже есть аккаунт" : "Создать аккаунт";
  form.password.autocomplete = register ? "new-password" : "current-password";
}
$("#toggle").onclick = toggle;
/**
 * Отправляет форму учётной записи в выбранном режиме.
 *
 * @param {SubmitEvent} e — Отправка формы входа или регистрации.
 * @returns {Promise<void>} Завершена обработка ответа и показано состояние формы.
 */
form.onsubmit = async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const feedback = $("#auth-message");
  feedback.hidden = true;
  try {
    if (register) {
      await api("/register", "POST", data);
      toggle();
      form.password.value = "";
      feedback.textContent = "Аккаунт создан. Введите пароль для входа.";
      feedback.hidden = false;
      return;
    }
    await session(await api("/login", "POST", data));
  } catch (error) {
    if (auth.open) {
      feedback.textContent = error.message;
      feedback.hidden = false;
    } else message(error.message);
  }
};
/**
 * Завершает сессию на сервере и обновляет интерфейс.
 * @returns {Promise<void>} Ответ сервера получен, интерфейс сбрасывается до состояния гостя.
 */
$("#logout").onclick = async () => {
  await api("/logout", "POST");
  session(null);
};
$("#newCheck").onclick = () => prepare();
/**
 * Сбрасывает выбранный DOCX, форму и индикатор хода проверки.
 * @returns {void}
 */
function clearFile() {
  upload.reset();
  selectedFile = null;
  $("#file-name").textContent = "Перетащите DOCX сюда";
  $("#check-button").disabled = true;
  $("#check-options").hidden = true;
  $("#progress").textContent = "";
}
/**
 * Готовит форму запуска и загружает доступные версии профилей.
 *
 * @param {Object|null} [old] — Предыдущая проверка, если нужно сравнить результаты.
 * @param {boolean} [keepFile=false] — Нужно ли оставить уже выбранный файл.
 * @returns {Promise<void>} Список версий загружен и выбран подходящий вариант.
 */
async function prepare(old, keepFile = false) {
  setCurrentTab("newCheck");
  previous = old?.id || null;
  output.hidden = true;
  workspace.hidden = false;
  if (!keepFile) clearFile();
  profileVersion = null;
  $("#check-button").disabled = true;
  $("#progress").textContent = old
    ? "Сравним результат с проверкой файла «" + old.file_name + "»."
    : "";
  profiles = await api("/profiles");
  version.innerHTML = profiles
    .map(
      (p, i) => `<option value="${i}">${esc(p.name)} · v${p.number}</option>`,
    )
    .join("");
  version.selectedIndex = Math.max(
    0,
    profiles.findIndex(
      (p) => p.profile_id === old?.profile_id && p.number === old?.number,
    ),
  );
  version.onchange();
}
/**
 * Обновляет данные выбранного профиля и состояние кнопки проверки.
 * @returns {void}
 */
version.onchange = () => {
  profileVersion = profiles[version.value];
  $("#scope").textContent =
    profileVersion?.scope || "Нет опубликованных профилей";
  $("#check-button").disabled = !profileVersion || !selectedFile;
};
/**
 * Принимает DOCX из диалога или области перетаскивания.
 *
 * @param {File|undefined} file — Выбранный пользователем файл.
 * @returns {void}
 */
function selectFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".docx")) {
    message("Выберите документ DOCX");
    return;
  }
  $("#progress").textContent = "";
  selectedFile = file;
  $("#file-name").textContent = file.name;
  $("#check-button").disabled = !profileVersion;
  if (authenticated) $("#check-options").hidden = false;
  else showAuth();
}
const dropzone = $("#drop"), fileInput = $("#fileInput");
/**
 * Передаёт выбранный файл на проверку расширения и очищает поле.
 *
 * @param {Event} e — Изменение значения поля выбора файла.
 * @returns {void}
 */
fileInput.onchange = (e) => {
  selectFile(e.target.files[0]);
  fileInput.value = "";
};
/**
 * Открывает диалог выбора файлов при щелчке по области загрузки.
 *
 * @param {MouseEvent} event — Щелчок по зоне загрузки.
 * @returns {void}
 */
dropzone.onclick = (event) => {
  if (event.target !== fileInput && !fileInput.disabled) fileInput.click();
};
/**
 * Открывает выбор файлов при активации зоны с клавиатуры.
 *
 * @param {KeyboardEvent} event — Нажатие Enter или пробела.
 * @returns {void}
 */
dropzone.onkeydown = (event) => {
  if (event.target === dropzone && ["Enter", " "].includes(event.key) && !fileInput.disabled) {
    event.preventDefault();
    fileInput.click();
  }
};
/**
 * Разрешает сброс файла и включает подсветку области.
 *
 * @param {DragEvent} event — Перетаскивание над областью загрузки.
 * @returns {void}
 */
dropzone.ondragover = (event) => {
  event.preventDefault();
  if (!fileInput.disabled) dropzone.classList.add("dragging");
};
/**
 * Снимает подсветку, когда указатель покидает область целиком.
 *
 * @param {DragEvent} event — Выход указателя из области или её дочернего элемента.
 * @returns {void}
 */
dropzone.ondragleave = (event) => {
  if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("dragging");
};
/**
 * Берёт первый перетащенный файл и снимает подсветку.
 *
 * @param {DragEvent} event — Сброс файла в область загрузки.
 * @returns {void}
 */
dropzone.ondrop = (event) => {
  event.preventDefault();
  dropzone.classList.remove("dragging");
  if (!fileInput.disabled) selectFile(event.dataTransfer.files[0]);
};
/**
 * Загружает файл, запускает проверку и возвращает доступ к кнопкам формы.
 *
 * @param {SubmitEvent} e — Отправка формы проверки.
 * @returns {Promise<void>} Показан результат или сообщение об ошибке.
 */
upload.onsubmit = async (e) => {
  e.preventDefault();
  if (!profileVersion || !selectedFile) return;
  const controls = document.querySelectorAll(
    "nav button,#upload button,#upload input,#upload select",
  );
  controls.forEach((b) => (b.disabled = true));
  $("#message").hidden = true;
  try {
    const f = new FormData();
    f.append("file", selectedFile);
    $("#progress").textContent = "Загружаем документ…";
    const doc = await api("/documents", "POST", f, 30000);
    $("#progress").textContent = "Проверяем оформление…";
    const { profile_id, number } = profileVersion;
    show(
      await startCheck({
        document_id: doc.id,
        profile_id,
        number,
        previous_id: previous,
      }),
    );
    $("#progress").textContent = "";
  } catch (error) {
    $("#progress").textContent =
      error instanceof ConnectionError
        ? error.message +
          " Загрузка не подтверждена. Проверьте подключение и повторите попытку."
        : error.message;
  } finally {
    controls.forEach((b) => (b.disabled = false));
    $("#check-button").disabled = !profileVersion || !selectedFile;
  }
};
/**
 * Показывает содержимое раздела вместо формы загрузки.
 *
 * @param {string} html — Готовая разметка раздела.
 * @returns {void}
 */
function page(html) {
  workspace.hidden = true;
  output.hidden = false;
  output.innerHTML = html;
  scrollTo(0, 0);
}
/**
 * Формирует заголовок проверки с именем файла и данными профиля.
 *
 * @param {Object} c — Запись проверки с именем файла, профилем, номером версии и временем
 *   старта.
 * @returns {string} HTML заголовка.
 */
const title = (c) =>
  `<h2>${esc(c.file_name)}</h2><p>${esc(c.profile_name)} · v${c.number} · ${new Date(c.started_at).toLocaleString("ru")}</p>`;
/**
 * Формирует счётчики результатов по статусам.
 *
 * @param {Object} c — Запись проверки со сводкой summary.
 * @returns {string} HTML счётчиков.
 */
const badges = (c) =>
  Object.entries(c.summary)
    .map(([k, n]) => `<span class="badge ${k}">${labels[k]} · ${n}</span>`)
    .join("");
/**
 * Выбирает пояснение для проверки без ошибок и предупреждений.
 *
 * @param {Object<string, number>} summary — Количество результатов по статусам.
 * @returns {string} HTML пояснения или пустая строка.
 */
function successNotice(summary) {
  if (summary.error || summary.warning) return "";
  if (!summary.ok)
    return '<p class="check-notice manual">Все требования требуют ручной проверки.</p>';
  if (summary.manual)
    return '<p class="check-notice ok">Все автоматически проверенные требования выполнены. Оставшиеся пункты необходимо проверить вручную.</p>';
  return '<p class="check-notice ok">Все требования выбранного профиля выполнены. Ошибок и предупреждений нет.</p>';
}
/**
 * Открывает историю и привязывает кнопки перехода к результатам.
 * @returns {Promise<void>} История загружена и отображена.
 */
$("#history").onclick = async () => {
  const rows = await api("/checks");
  setCurrentTab("history");
  page(
    "<h1>История проверок</h1>" +
      (rows
        .map(
          (c) =>
            `<article>${title(c)}${c.summary ? badges(c) + '<button data-id="' + c.id + '">Открыть →</button>' : c.state === "running" ? "Выполняется" : "Сбой проверки"}</article>`,
        )
        .join("") || "Проверок пока нет."),
  );
  output
    .querySelectorAll("button")
    .forEach(
      (b) =>
        (b.onclick = async () => show(await api("/checks/" + b.dataset.id))),
    );
};
/**
 * Извлекает места замечаний из текущего или старого формата результата.
 *
 * @param {Object} item — Результат правила с occurrences или текстом location.
 * @returns {Object[]} Места, фактические значения и цитаты.
 */
function findings(item) {
  if (item.occurrences?.length) return item.occurrences;
  // A v1 API can still serve the readable locations of upgraded checks.
  if (!item.location?.includes(" — «")) return [];
  return item.location.split("\n").map((line) => {
    const [label, ...rest] = line.split(" — «");
    const at = label.lastIndexOf(" · ");
    return {
      location: label.slice(0, at),
      actual: label.slice(at + 3),
      quote: rest.join(" — «").slice(0, -1),
    };
  });
}
/**
 * Формирует строку замечания с доступными действиями навигации.
 *
 * @param {Object} place — Место, значение и необязательная цитата.
 * @param {string} key — Уникальный ключ замечания в интерфейсе.
 * @param {boolean} located — Удалось ли найти место в предпросмотре.
 * @returns {string} HTML одного замечания.
 */
function renderFinding(place, key, located) {
  const section =
    place.location.startsWith("Раздел Word") &&
    !place.location.includes("колонтитул");
  return `<li data-finding-row="${esc(key)}"><strong>${esc(place.location)}</strong> · Обнаружено ${esc(place.actual)}
    ${
      place.quote
        ? `${section ? "<p>Начало раздела</p>" : ""}<blockquote>${esc(place.quote)}</blockquote>
    <button class="copy-quote" type="button">Скопировать цитату</button>`
        : ""
    }<button class="find-in-document" data-finding="${esc(key)}" type="button" ${located ? "" : "disabled"}>${located ? "Показать в документе" : "Нет точной привязки"}</button></li>`;
}
/**
 * Формирует раскрываемую карточку результата одного правила.
 *
 * @param {Object} item — Результат правила с критерием, пояснением и замечаниями.
 * @param {Object} [documentPreview] — Предпросмотр с индексом найденных мест.
 * @returns {string} HTML карточки правила.
 */
function resultCard(item, documentPreview) {
  const places = findings(item);
  const criterion =
    typeof item.criterion === "object"
      ? JSON.stringify(item.criterion)
      : item.criterion;
  const preview = places[0];
  return `<details class="result"><summary><span class="${item.status}">${labels[item.status]}</span>${esc(item.section)} · ${esc(item.requirement)}
    ${preview ? `<div class="preview">${esc(preview.location)}${preview.quote ? ` · «${esc(preview.quote)}»` : ""}${places.length > 1 ? ` · ещё ${places.length - 1}` : ""}</div>` : ""}
    </summary>
    <p>Критерий · ${esc(criterion)}</p>
    ${!places.length && item.actual ? `<p>Обнаружено · ${esc(item.actual)}</p><p>${esc(item.location)}</p>` : ""}
    <p>${esc(item.explanation)}</p>${item.status !== "ok" ? esc(item.advice) : ""}
    ${
      places.length
        ? `<p>Чтобы найти фрагмент в Word, скопируйте цитату и вставьте её в поиск (Ctrl+F).</p>
    <ol class="places">${places.map((place, index) => {
      const key = item.code + ":" + index;
      return renderFinding(place, key, documentPreview?.locations.has(key));
    }).join("")}</ol>`
        : ""
    }
    </details>`;
}
/**
 * Копирует цитату замечания или выделяет её при недоступном буфере обмена.
 *
 * @param {MouseEvent} event — Щелчок по элементу панели результатов.
 * @returns {Promise<void>} Копирование или резервное выделение завершено.
 */
output.addEventListener("click", async (event) => {
  const button = event.target.closest(".copy-quote");
  if (!button) return;
  const quote = button.previousElementSibling;
  try {
    await navigator.clipboard.writeText(quote.textContent);
    button.textContent = "Цитата скопирована";
    setTimeout(() => (button.textContent = "Скопировать цитату"), 2000);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(quote);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    message("Цитата выделена. Нажмите Ctrl+C.");
  }
});

/**
 * Открывает результаты с фильтрами, отчётами и предпросмотром DOCX.
 *
 * @param {Object} c — Завершённая проверка с результатами, сводкой и сравнением.
 * @returns {void}
 */
function show(c) {
  let documentPreview;
  let selectedKeys = new Set();
  const openedForSelection = new Set();
  const sections = [...new Set(c.items.map((i) => i.section))].sort((a, b) =>
    a.localeCompare(b, "ru", { numeric: true }),
  );
  /**
   * Создаёт элементы option для значений фильтра.
   *
   * @param {string[]} arr — Подписи вариантов.
   * @returns {string} HTML пунктов списка.
   */
  const opts = (arr) => arr.map((x) => `<option>${esc(x)}</option>`).join("");
  page(
    title(c) +
      `<div class="row"><button id="repeat" class="primary">Проверить исправления</button><a href="/checks/${c.id}/report?format=docx" download>Скачать отчёт DOCX ↓</a><a href="/checks/${c.id}/report" download>JSON ↓</a></div>` +
      badges(c) +
      successNotice(c.summary) +
      (c.comparison
        ? `<details><summary>Сравнение с предыдущей проверкой</summary>${c.comparison.map((d) => `<p>${esc(d.code)} · ${labels[d.before] || "—"} → ${labels[d.after] || "—"} ${d.changed ? " · Условия изменились" : ""}</p>`).join("")}</details>`
        : "") +
      `<div class="review-layout"><section class="document-panel" aria-label="Предпросмотр документа"><div class="document-toolbar"><h3>Документ</h3><span id="preview-status" role="status">Загрузка оригинала…</span><button id="preview-zoom" type="button" disabled>100%</button></div><iframe id="document-frame" title="Страницы документа" sandbox="allow-same-origin"></iframe><p class="document-note">Подсветка показывает абзацы с замечаниями. Разбивка на страницы может отличаться от Word.</p></section><section class="findings-panel" aria-label="Замечания"><div class="row"><select aria-label="Статус"><option value="">Все статусы</option>${Object.keys(
        labels,
      )
        .map((k) => `<option value="${k}">${labels[k]}</option>`)
        .join(
          "",
      )}</select><select aria-label="Раздел"><option value="">Все разделы</option>${opts(sections)}</select><select aria-label="Важность"><option value="">Любая важность</option><option value="error">Ошибка</option><option value="warning">Предупреждение</option></select></div><div id="items"></div></section></div>`,
  );
  $("#repeat").onclick = () => prepare(c);
  const filters = [...output.querySelectorAll("select")];
  /**
   * Перерисовывает карточки по значениям фильтров и восстанавливает выделение.
   * @returns {void}
   */
  function draw() {
    const fields = ["status", "section", "severity"];
    $("#items").innerHTML =
      c.items
        .filter((i) =>
          filters.every((s, k) => !s.value || s.value === i[fields[k]]),
        )
        .sort(
          (a, b) =>
            Object.keys(labels).indexOf(a.status) -
            Object.keys(labels).indexOf(b.status),
        )
        .map((item) => resultCard(item, documentPreview))
        .join("") || "Нет результатов по выбранным фильтрам.";
    openedForSelection.clear();
    paintSelection();
  }
  filters.forEach((s) => (s.onchange = draw));
  draw();
  const frame = $("#document-frame");
  const status = $("#preview-status");
  /**
   * Связывает кнопку замечания с выделением абзаца в предпросмотре.
   *
   * @param {MouseEvent} event — Щелчок внутри карточек правил.
   * @returns {void}
   */
  $("#items").addEventListener("click", (event) => {
    const button = event.target.closest(".find-in-document");
    if (button && documentPreview) {
      selectedKeys = new Set([button.dataset.finding]);
      paintSelection();
      documentPreview.activate([...selectedKeys]);
    }
  });
  /**
   * Подсвечивает выбранные замечания и раскрывает их карточки.
   * @returns {Element[]} Подсвеченные строки замечаний.
   */
  function paintSelection() {
    const rows = [...output.querySelectorAll("[data-finding-row]")];
    const selected = rows.filter((row) => selectedKeys.has(row.dataset.findingRow));
    const cards = new Set(selected.map((row) => row.closest(".result")));
    for (const card of openedForSelection) {
      if (!cards.has(card)) {
        card.open = false;
        openedForSelection.delete(card);
      }
    }
    rows.forEach((row) => row.classList.toggle("finding-selected", selectedKeys.has(row.dataset.findingRow)));
    output.querySelectorAll(".result").forEach((card) => card.classList.toggle("result-selected", cards.has(card)));
    for (const card of cards) {
      if (!card.open) {
        card.open = true;
        openedForSelection.add(card);
      }
    }
    return selected;
  }
  /**
   * Синхронизирует выбор в предпросмотре со списком замечаний.
   *
   * @param {string[]} keys — Ключи замечаний, связанных с выбранным абзацем.
   * @returns {void}
   */
  function selectFindings(keys) {
    selectedKeys = new Set(keys);
    let rows = paintSelection();
    if (rows.length < selectedKeys.size) {
      filters.forEach((filter) => (filter.value = ""));
      draw();
      rows = paintSelection();
    }
    if (!rows.length) return;
    rows[0].scrollIntoView({block: "center", behavior: "smooth"});
    rows[0].querySelector(".find-in-document").focus({preventScroll: true});
  }
  loadDocumentPreview(c, frame, status, selectFindings)
    .then((preview) => {
      if (!frame.isConnected || !preview) return;
      documentPreview = preview;
      const zoom = $("#preview-zoom");
      zoom.disabled = false;
      /**
       * Переключает масштаб просмотра и обновляет подпись кнопки.
       * @returns {void}
       */
      zoom.onclick = () => {
        zoom.textContent = preview.toggleZoom() ? "По ширине" : "100%";
      };
      // Update the existing controls without closing expanded report cards.
      output.querySelectorAll(".find-in-document").forEach((button) => {
        if (preview.locations.has(button.dataset.finding)) {
          button.disabled = false;
          button.textContent = "Показать в документе";
        }
      });
    })
    .catch((error) => {
      if (!frame.isConnected) return;
      status.textContent = "Не удалось показать документ. Замечания доступны в отчёте.";
      frame.hidden = true;
      console.error(error);
    });
}
$("#manage").onclick = manage;
api("/me")
  .then(session)
  .catch((e) => {
    if (e.message !== "Войдите в аккаунт") message(e.message);
  });
