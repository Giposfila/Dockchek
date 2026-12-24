const adminEndpoint = "/admin/profiles";
const adminCategories = {
  all: "Все правила",
  text: "Основной текст",
  page: "Страница и поля",
  pagination: "Нумерация страниц",
  headings: "Заголовки",
  tables: "Таблицы",
  figures: "Рисунки",
  bibliography: "Библиография",
  manual: "Ручные проверки",
  other: "Другие правила",
};
const versionStates = {draft: "Черновик", published: "Опубликована", archived: "Архив"};
const parameterByCode = new Map(adminParameterCatalog.map((p) => [p.code, p]));
const parameterOrder = new Map(adminParameterCatalog.map((p, index) => [p.code, index]));
const categoryOrder = Object.keys(adminCategories);
let adminNavigationGuard = null;
let adminUnloadGuard = null;

/**
 * Определяет категорию правила в конструкторе по способу проверки и параметру.
 *
 * @param {Object} rule — Правило с параметром и признаком автоматической проверки.
 * @returns {string} Ключ категории из adminCategories.
 */
function adminCategory(rule) {
  return rule.automatable ? parameterByCode.get(rule.parameter)?.category || "other" : "manual";
}
/**
 * Формирует видимую метку состояния версии.
 *
 * @param {Object} version — Версия профиля с полем state.
 * @returns {string} HTML метки.
 */
function adminVersionBadge(version) {
  return `<span class="admin-version-badge ${esc(version.state)}">${esc(versionStates[version.state])}</span>`;
}
/**
 * Подбирает иконку для стандарта СФУ или другого профиля.
 *
 * @param {Object} profile — Профиль с названием и областью применения.
 * @returns {string} HTML иконки стандарта.
 */
function adminStandardIcon(profile) {
  const sfu = /СФУ/i.test(profile.name + " " + profile.scope) || /СТУ\s*7\.5[–-]07[–-]2021/i.test(profile.name);
  return sfu
    ? `<div class="admin-standard-icon university" aria-label="СФУ"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 18 24 7l19 11M8 19h32M10 40h28M6 44h36M13 21v16m11-16v16m11-16v16"/><circle cx="24" cy="14" r="2"/></svg><strong>СФУ</strong></div>`
    : `<div class="admin-standard-icon" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5h17l8 8v29H12zM29 5v9h8M18 23h13M18 29h13M18 35h9"/></svg></div>`;
}

/**
 * Открывает диалог создания или редактирования профиля.
 *
 * @param {Object|null} profile — Редактируемый профиль или null для создания.
 * @param {Function} onSaved — Обработчик сохранённой записи, полученной из API.
 * @returns {Promise<void>} Диалог создан и открыт. Сохранение обрабатывается при отправке
 *   формы.
 */
async function editAdminProfile(profile, onSaved) {
  const dialog = document.createElement("dialog");
  dialog.className = "admin-dialog";
  dialog.innerHTML = `<form><div class="admin-dialog-heading"><h2>${profile ? "Изменить стандарт" : "Новый стандарт"}</h2><button type="button" class="admin-close" aria-label="Закрыть">×</button></div>
    <label>Название<input name="name" required value="${esc(profile?.name || "")}"></label>
    <label>Область применения<textarea name="scope" required rows="3">${esc(profile?.scope || "")}</textarea></label>
    <p role="alert" class="admin-form-error" hidden></p>
    <div class="admin-dialog-actions"><button type="button" class="admin-cancel">Отмена</button><button type="submit" class="primary">Сохранить</button></div></form>`;
  output.append(dialog);
  /**
   * Закрывает диалог профиля.
   * @returns {void}
   */
  const close = () => dialog.close();
  dialog.querySelector(".admin-close").onclick = close;
  dialog.querySelector(".admin-cancel").onclick = close;
  dialog.addEventListener("close", () => dialog.remove(), {once: true});
  /**
   * Отправляет данные профиля и сообщает о результате сохранения.
   *
   * @param {SubmitEvent} event — Отправка диалога редактирования профиля.
   * @returns {Promise<void>} Сохранение обработано, диалог закрыт или показана ошибка.
   */
  dialog.querySelector("form").onsubmit = async (event) => {
    event.preventDefault();
    const form = event.target;
    const data = Object.fromEntries(new FormData(form));
    const submit = form.querySelector('[type="submit"]');
    const error = form.querySelector('[role="alert"]');
    submit.disabled = true;
    try {
      const result = await api(adminEndpoint + (profile ? "/" + profile.id : ""), profile ? "PUT" : "POST", data);
      close();
      await onSaved(result);
    } catch (e) {
      if (dialog.isConnected) {
        error.textContent = e.message;
        error.hidden = false;
      } else message(e.message);
    } finally { submit.disabled = false; }
  };
  dialog.showModal();
}

/**
 * Загружает каталог стандартов из административного API.
 * @returns {Promise<void>} Каталог загружен и открыт.
 */
async function manage() {
  const rows = await api(adminEndpoint);
  renderAdminCatalog(rows);
}

/**
 * Показывает карточки профилей с опубликованными версиями и черновиками.
 *
 * @param {Object[]} rows — Профили с метаданными и списками версий.
 * @returns {void}
 */
function renderAdminCatalog(rows) {
  adminNavigationGuard = null;
  adminUnloadGuard = null;
  setCurrentTab("manage");
  page(`<section class="admin-page admin-catalog"><div class="admin-heading"><div><p class="admin-kicker">Профили требований</p><h1>Стандарты оформления</h1><p>Выберите стандарт, чтобы открыть его версии и правила проверки.</p></div><button id="admin-create-standard" class="primary">+ Новый стандарт</button></div>
    <div class="admin-standard-grid">${rows.map((p, index) => {
      const published = p.versions.filter((v) => v.state === "published").sort((a,b) => b.number-a.number)[0];
      const drafts = p.versions.filter((v) => v.state === "draft").length;
      return `<button class="admin-standard-card" data-profile-index="${index}">${adminStandardIcon(p)}
        <div class="admin-standard-title"><h2>${esc(p.name)}</h2><p>${esc(p.scope)}</p></div>
        <div class="admin-standard-meta">${published ? `<span class="admin-version-badge published">v${published.number} · Опубликована</span>` : `<span class="admin-version-badge archived">Нет опубликованных версий</span>`}
        ${drafts ? `<span class="admin-version-badge draft">Черновики · ${drafts}</span>` : ""}</div>
        <div class="admin-standard-footer"><span>Версий: ${p.versions.length}</span><strong>Открыть →</strong></div></button>`;
    }).join("") || `<p class="admin-empty">Стандартов пока нет. Создайте первый.</p>`}</div></section>`);
  $("#admin-create-standard").onclick = () => editAdminProfile(null, async (result) => {
    const next = await api(adminEndpoint);
    openAdminProfile(next.find((p) => p.id === result.id));
  });
  output.querySelectorAll("[data-profile-index]").forEach((button) => {
    button.onclick = () => openAdminProfile(rows[Number(button.dataset.profileIndex)]);
  });
}

/**
 * Определяет вид редактора по форме критерия.
 *
 * @param {string|number|Array|Object} criterion — Точное значение, список или диапазон.
 * @returns {string} Вид критерия: exact, list или range.
 */
function adminCriterionType(criterion) {
  return Array.isArray(criterion) ? "list" : typeof criterion === "object" && criterion !== null ? "range" : "exact";
}

/**
 * Форматирует критерий для короткой подписи в списке правил.
 *
 * @param {Object} rule — Правило с критерием, параметром и способом проверки.
 * @returns {string} Читаемое значение или подпись о ручной оценке.
 */
function adminCriterionText(rule) {
  if (!rule.automatable) return "Ручная оценка";
  const c = rule.criterion;
  /**
   * Форматирует одно значение критерия.
   *
   * @param {*} v — Значение для вывода.
   * @returns {string} Число с локальным форматом или строковое представление.
   */
  const format = (v) => typeof v === "number" ? v.toLocaleString("ru-RU", {maximumFractionDigits: 10}) : String(v ?? "—");
  const unit = /,\s*(мм|пт)$/.exec(parameterByCode.get(rule.parameter)?.label || "")?.[1];
  const value = Array.isArray(c) ? c.map(format).join(" или ") || "Не задано"
    : typeof c === "object" && c !== null ? format(c.min) + " – " + format(c.max) : format(c);
  return value + (unit ? " " + unit : "");
}

/**
 * Готовит новое правило на основе настройки шрифта с уникальным кодом.
 *
 * @param {Object[]} rules — Текущий список правил для проверки уникальности кода.
 * @returns {Object} Начальные поля нового правила.
 */
function adminNewRule(rules) {
  const p = parameterByCode.get("FONT");
  let code = p.code + "_NEW", index = 2;
  while (rules.some((r) => r.code === code)) code = p.code + "_NEW_" + index++;
  return {code, section: p.section, requirement: p.label, parameter: p.code,
    criterion: structuredClone(p.criterion), severity: "error", automatable: true, enabled: true, advice: p.advice};
}

/**
 * Проверяет обязательные поля, коды и допустимость критериев.
 *
 * @param {Object[]} rules — Правила, подготовленные к сохранению.
 * @returns {void}
 */
function validateAdminRules(rules) {
  const codes = new Set();
  for (const rule of rules) {
    const name = rule.requirement || rule.code || "Новое правило";
    for (const key of ["code", "section", "requirement", "parameter", "advice"]) {
      if (!String(rule[key] ?? "").trim()) throw Error(name + " — заполните все поля.");
    }
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(rule.code))
      throw Error(name + " — код должен начинаться с латинской буквы и содержать только A–Z, цифры и подчёркивания.");
    if (codes.has(rule.code)) throw Error("Код " + rule.code + " уже используется.");
    codes.add(rule.code);
    if (!rule.automatable) continue;
    const parameter = parameterByCode.get(rule.parameter);
    if (!parameter) throw Error(name + " — выберите поддерживаемый параметр.");
    const c = rule.criterion;
    /**
     * Проверяет тип одного значения критерия для выбранного параметра.
     *
     * @param {*} value — Значение из формы.
     * @returns {boolean} Допустимо ли указанное значение.
     */
    const valid = (value) => parameter.type === "number"
      ? typeof value === "number" && Number.isFinite(value)
      : typeof value === "string" && value.trim() !== "";
    if (Array.isArray(c)) {
      if (!c.length || !c.every(valid)) throw Error(name + " — заполните допустимые значения.");
    } else if (typeof c === "object" && c !== null) {
      if (parameter.type !== "number" || !valid(c.min) || !valid(c.max) || c.min > c.max)
        throw Error(name + " — задайте корректный диапазон.");
    } else if (!valid(c)) throw Error(name + " — задайте корректное значение критерия.");
  }
}

/**
 * Открывает конструктор и восстанавливает выбор версии профиля.
 *
 * @param {Object} profile — Профиль с версиями и их правилами.
 * @param {number} [preferredNumber] — Номер версии, которую нужно открыть первой.
 * @returns {void}
 */
function openAdminProfile(profile, preferredNumber) {
  let selectedVersion = profile.versions.find((v) => v.number === preferredNumber)
    || profile.versions.find((v) => v.state === "published") || profile.versions[0] || null;
  let rules = structuredClone(selectedVersion?.rules || []);
  /**
   * Определяет правило, которое редактор выберет первым.
   * @returns {number} Индекс правила шрифта, первого правила или -1 для пустого списка.
   */
  const firstRuleIndex = () => {
    const first = rules.findIndex((r) => r.parameter === "FONT");
    return first >= 0 ? first : rules.length ? 0 : -1;
  };
  let baseline = JSON.stringify(rules), selected = firstRuleIndex();
  let category = "all", search = "", busy = false;
  const base = adminEndpoint + "/" + profile.id;
  /**
   * Сравнивает изменённые правила с последней сохранённой версией.
   * @returns {boolean} Есть ли несохранённые изменения.
   */
  const dirty = () => JSON.stringify(rules) !== baseline;
  page(`<section class="admin-page admin-builder">
    <div class="admin-breadcrumb"><button id="admin-back">← Стандарты</button><span>/</span><span id="admin-profile-name">${esc(profile.name)}</span><span>/</span><span id="admin-breadcrumb-version"></span></div>
    <div class="admin-heading admin-builder-heading"><div><div class="admin-heading-title"><h1>Конструктор правил</h1><span id="admin-current-state"></span></div><p id="admin-profile-scope">${esc(profile.name)} · ${esc(profile.scope)}</p></div>
      <div class="admin-heading-actions"><button id="admin-edit-profile" class="admin-outline">Изменить стандарт</button><button id="admin-new-draft" class="admin-outline">Новый черновик</button><button id="admin-delete-draft" class="admin-danger" hidden>Удалить черновик</button><button id="admin-save" class="primary" hidden>Сохранить в черновик</button><button id="admin-publish" class="primary" hidden>Опубликовать</button><button id="admin-archive" class="admin-outline" hidden>В архив</button></div></div>
    <p id="admin-notice" class="admin-notice" role="status" hidden></p>
    <div class="admin-builder-grid">
      <aside class="admin-panel admin-sidebar"><h2>Категории</h2><div id="admin-categories"></div><div class="admin-sidebar-divider"></div><h3>Версии профиля</h3><div id="admin-versions" class="admin-versions"></div><div class="admin-sidebar-divider"></div><h3>Состояние профиля</h3><div id="admin-counts"></div></aside>
      <section class="admin-panel admin-list-panel"><div class="admin-panel-heading"><h2>Правила</h2><button id="admin-add-rule" class="primary">+ Новое правило</button></div><label class="admin-search"><span aria-hidden="true">⌕</span><input id="admin-search" type="search" placeholder="Поиск по названию или коду" aria-label="Поиск правил"></label><p id="admin-list-count"></p><div id="admin-rule-list" class="admin-rule-list"></div></section>
      <section class="admin-panel admin-inspector" id="admin-inspector" aria-label="Редактор правила"></section>
    </div></section>`);
  const root = output.querySelector(".admin-builder");
  /**
   * Находит элемент внутри открытого конструктора по идентификатору.
   *
   * @param {string} id — Идентификатор DOM-элемента.
   * @returns {Element|null} Элемент конструктора или null.
   */
  const el = (id) => root.querySelector("#" + id);
  /**
   * Проверяет возможность ухода из редактора и при необходимости запрашивает подтверждение.
   * @returns {boolean} Разрешён ли переход.
   */
  const allowLeave = () => !busy && (!dirty() || confirm("Есть несохранённые изменения. Выйти без сохранения?"));
  /**
   * Проверяет, нужно ли остановить переход на другой экран.
   * @returns {boolean} Разрешено ли продолжить навигацию.
   */
  adminNavigationGuard = () => !root.isConnected || output.hidden || allowLeave();
  /**
   * Проверяет, нужно ли предупреждение перед закрытием страницы.
   * @returns {boolean} Выполняется ли операция или есть ли несохранённые правки.
   */
  adminUnloadGuard = () => root.isConnected && !output.hidden && (busy || dirty());
  /**
   * Обновляет уведомление о результате операции в конструкторе.
   *
   * @param {string} text — Текст уведомления. Пустая строка скрывает его.
   * @param {boolean} [error=false] — Нужно ли выделить сообщение как ошибку.
   * @returns {void}
   */
  function notify(text, error = false) {
    const notice = el("admin-notice");
    notice.hidden = !text;
    notice.textContent = text;
    notice.classList.toggle("admin-notice-error", error);
  }
  /**
   * Обновляет заголовок, видимость и подписи действий для текущей версии.
   * @returns {void}
   */
  function updateHeader() {
    el("admin-profile-name").textContent = profile.name;
    el("admin-profile-scope").textContent = profile.name + " · " + profile.scope;
    el("admin-breadcrumb-version").textContent = selectedVersion ? "v" + selectedVersion.number + " · " + versionStates[selectedVersion.state] : "Без версии";
    el("admin-current-state").innerHTML = selectedVersion
      ? adminVersionBadge(selectedVersion) + `<span class="admin-version-number">v${selectedVersion.number}</span>`
      : '<span class="admin-version-badge draft">Новый профиль</span>';
    el("admin-save").hidden = !dirty();
    el("admin-save").textContent = "Сохранить в черновик";
    el("admin-new-draft").hidden = dirty() || selectedVersion?.state === "draft";
    el("admin-delete-draft").hidden = selectedVersion?.state !== "draft";
    el("admin-publish").hidden = selectedVersion?.state !== "draft";
    el("admin-publish").textContent = selectedVersion ? "Опубликовать v" + selectedVersion.number : "Опубликовать";
    el("admin-archive").hidden = selectedVersion?.state !== "published" || dirty();
  }
  /**
   * Перерисовывает список версий и выделяет текущую.
   * @returns {void}
   */
  function renderVersions() {
    const versions = [...profile.versions].sort((a, b) => b.number - a.number);
    el("admin-versions").innerHTML = versions.map((v) =>
      `<button class="admin-version-option ${esc(v.state)} ${selectedVersion?.number === v.number ? "is-current" : ""}" data-version="${v.number}" aria-pressed="${selectedVersion?.number === v.number}"><strong>v${v.number}</strong>${adminVersionBadge(v)}<span class="admin-version-rule-count">${v.rules?.length || 0} правил</span></button>`
    ).join("") || '<p class="admin-empty">Версий пока нет.</p>';
    el("admin-versions").querySelectorAll("[data-version]").forEach((button) => {
      button.onclick = () => {
        const version = versions.find((v) => v.number === Number(button.dataset.version));
        if (version.number === selectedVersion?.number || !allowLeave()) return;
        selectVersion(version);
      };
    });
  }
  /**
   * Загружает правила выбранной версии в редактор и сбрасывает поиск.
   *
   * @param {Object|null} version — Версия профиля или null для пустого редактора.
   * @param {string} [preferredCode] — Код правила, которое нужно выделить.
   * @returns {void}
   */
  function selectVersion(version, preferredCode) {
    selectedVersion = version;
    rules = structuredClone(version?.rules || []);
    baseline = JSON.stringify(rules);
    selected = preferredCode ? rules.findIndex((r) => r.code === preferredCode) : -1;
    if (selected < 0) selected = firstRuleIndex();
    category = "all";
    search = "";
    el("admin-search").value = "";
    notify("");
    renderAll();
  }
  /**
   * Обновляет категории и количество правил для текущей версии.
   * @returns {void}
   */
  function renderCategories() {
    const counts = {};
    for (const r of rules) counts[adminCategory(r)] = (counts[adminCategory(r)] || 0) + 1;
    el("admin-categories").innerHTML = Object.entries(adminCategories).filter(([key]) => key !== "other" || counts.other).map(([key, name]) =>
      `<button class="admin-category ${category === key ? "is-current" : ""}" data-category="${key}" aria-pressed="${category === key}"><span>${name}</span><span>${key === "all" ? rules.length : counts[key] || 0}</span></button>`
    ).join("");
    el("admin-categories").querySelectorAll("[data-category]").forEach((button) => {
      button.onclick = () => { category = button.dataset.category; renderCategories(); renderList(); };
    });
    const auto = rules.filter((r) => r.automatable).length;
    el("admin-counts").innerHTML = `<div><strong>${auto}</strong><span>Автоматические</span></div><div><strong>${rules.length-auto}</strong><span>Ручные</span></div><div><strong>${rules.filter((r) => r.enabled).length}</strong><span>Включено</span></div>`;
  }
  /**
   * Показывает правила выбранной категории с учётом строки поиска.
   * @returns {void}
   */
  function renderList() {
    const q = search.trim().toLocaleLowerCase("ru");
    const list = rules.map((rule, index) => ({rule, index})).filter(({rule}) =>
      (category === "all" || adminCategory(rule) === category) &&
      (!q || [rule.code, rule.requirement, rule.parameter, rule.section].some((v) => String(v).toLocaleLowerCase("ru").includes(q))))
      .sort((a,b) => categoryOrder.indexOf(adminCategory(a.rule)) - categoryOrder.indexOf(adminCategory(b.rule)) ||
        (parameterOrder.get(a.rule.parameter) ?? 999) - (parameterOrder.get(b.rule.parameter) ?? 999));
    el("admin-list-count").textContent = "Правил: " + list.length + " из " + rules.length;
    el("admin-rule-list").innerHTML = list.map(({rule, index}) =>
      `<button class="admin-rule-row ${selected === index ? "is-current" : ""}" data-rule-index="${index}" aria-pressed="${selected === index}">
        <span class="admin-rule-row-title">${esc(rule.requirement || "Новое правило")}</span><span class="admin-rule-row-code">${esc(rule.section)} · ${esc(rule.code)}</span>
        <span class="admin-rule-row-value">${esc(adminCriterionText(rule))}</span><span class="admin-rule-dot ${rule.enabled ? "on" : ""}" aria-label="${rule.enabled ? "Включено" : "Отключено"}" title="${rule.enabled ? "Включено" : "Отключено"}"></span></button>`
    ).join("") || '<p class="admin-empty">Подходящих правил нет.</p>';
    el("admin-rule-list").querySelectorAll("[data-rule-index]").forEach((button) => {
      button.onclick = () => {
        selected = Number(button.dataset.ruleIndex);
        renderList();
        renderInspector();
        if (matchMedia("(max-width: 760px)").matches) el("admin-inspector").scrollIntoView({block: "start"});
      };
    });
  }
  /**
   * Применяет правку к правилу и обновляет зависимые части конструктора.
   *
   * @param {Object} rule — Изменяемое правило.
   * @param {Object} patch — Поля и новые значения.
   * @param {boolean} [rebuild=false] — Нужно ли полностью перерисовать редактор.
   * @returns {void}
   */
  function changeRule(rule, patch, rebuild = false) {
    Object.assign(rule, patch);
    notify("");
    updateHeader();
    renderCategories();
    renderList();
    if (rebuild) renderInspector();
    else {
      el("admin-rule-title").textContent = rule.requirement || "Новое правило";
      el("admin-rule-meta").textContent = rule.code + " · Пункт " + rule.section + " СТУ";
    }
  }
  /**
   * Создаёт сгруппированные варианты доступных параметров проверок.
   *
   * @param {Object} rule — Правило с текущим параметром.
   * @returns {string} HTML групп и пунктов списка.
   */
  function parameterOptions(rule) {
    const groups = Object.entries(adminCategories).filter(([key]) => adminParameterCatalog.some((p) => p.category === key));
    return (parameterByCode.has(rule.parameter) ? "" : `<option value="${esc(rule.parameter)}" selected>Не поддерживается · ${esc(rule.parameter)}</option>`) +
      groups.map(([key, label]) => `<optgroup label="${label}">${adminParameterCatalog.filter((p) => p.category === key).map((p) =>
        `<option value="${esc(p.code)}" ${p.code === rule.parameter ? "selected" : ""}>${esc(p.label)} · ${esc(p.code)}</option>`
      ).join("")}</optgroup>`).join("");
  }
  /**
   * Формирует поля редактирования критерия по типу параметра и правила.
   *
   * @param {Object} rule — Правило со способом проверки, параметром и критерием.
   * @returns {string} HTML редактора критерия.
   */
  function criterionMarkup(rule) {
    if (!rule.automatable) return '<div class="admin-manual-note"><strong>Ручная оценка</strong><p>В отчёте будет пункт для самостоятельной проверки.</p></div>';
    const parameter = parameterByCode.get(rule.parameter);
    const numeric = parameter?.type === "number";
    const unit = /,\s*(мм|пт)$/.exec(parameter?.label || "")?.[1];
    const unitLabel = unit ? ", " + unit : "";
    const type = adminCriterionType(rule.criterion);
    /**
     * Создаёт поле для одного значения критерия.
     *
     * @param {string} name — Ключ значения в редакторе.
     * @param {string|number} value — Текущее значение.
     * @param {string} label — Подпись для вспомогательных технологий.
     * @returns {string} HTML поля ввода.
     */
    const valueInput = (name, value, label) => `<input data-criterion="${name}" type="${numeric ? "number" : "text"}" ${numeric ? 'step="any"' : ""} value="${esc(value ?? "")}" aria-label="${label}">`;
    return `<div><label>Тип критерия</label><div class="admin-criterion-tabs" role="group" aria-label="Тип критерия">
      ${[["exact","Точное значение"],["list","Список значений"],["range","Диапазон"]].map(([key, label]) => `<button type="button" data-criterion-type="${key}" aria-pressed="${type === key}" class="${type === key ? "is-current" : ""}" ${key === "range" && !numeric ? "disabled" : ""}>${label}</button>`).join("")}</div></div>
      ${type === "range" ? `<div class="admin-field-grid"><label>Минимум${unitLabel}${valueInput("min",rule.criterion.min,"Минимум")}</label><label>Максимум${unitLabel}${valueInput("max",rule.criterion.max,"Максимум")}</label></div>`
      : type === "list" ? `<div><label>Допустимые значения${unitLabel}</label><div class="admin-list-values">${rule.criterion.map((value, i) => `<div class="admin-list-value">${valueInput(i,value,"Допустимое значение "+(i+1))}<button type="button" data-remove-value="${i}" aria-label="Удалить значение ${i+1}">×</button></div>`).join("")}<button type="button" id="admin-add-value" class="admin-outline">+ Добавить значение</button></div></div>`
      : `<label>Ожидаемое значение${unitLabel}${valueInput("exact",rule.criterion,"Ожидаемое значение")}</label>`}
      <p class="admin-field-hint">${numeric ? "Числовой параметр. Единицы указаны в названии параметра." : "Текстовый параметр. Введите значение в точном формате движка."}</p>`;
  }
  /**
   * Отображает редактор выбранного правила или состояние пустого списка.
   * @returns {void}
   */
  function renderInspector() {
    const rule = rules[selected];
    const panel = el("admin-inspector");
    if (!rule) {
      panel.innerHTML = '<div class="admin-inspector-empty"><h2>Выберите правило</h2><p>Откройте правило из списка или создайте новое.</p></div>';
      return;
    }
    panel.innerHTML = `<div class="admin-inspector-heading"><div><h2 id="admin-rule-title">${esc(rule.requirement || "Новое правило")}</h2><p id="admin-rule-meta">${esc(rule.code)} · Пункт ${esc(rule.section)} СТУ</p></div><label class="admin-toggle-label">Включено<input type="checkbox" class="admin-switch" data-field="enabled" ${rule.enabled ? "checked" : ""}></label></div>
      <div class="admin-editor-fields">
        <label>Название требования<input data-field="requirement" value="${esc(rule.requirement)}"></label>
        <div class="admin-field-grid"><label>Код правила<input data-field="code" value="${esc(rule.code)}" spellcheck="false"></label><label>Раздел стандарта<input data-field="section" value="${esc(rule.section)}"></label></div>
        ${rule.automatable ? `<label>Проверяемый параметр<select id="admin-parameter">${parameterOptions(rule)}</select></label>` : `<label>Код параметра<input data-field="parameter" value="${esc(rule.parameter)}" spellcheck="false"></label>`}
        ${criterionMarkup(rule)}
        <div class="admin-field-grid"><label>Важность<select data-field="severity"><option value="error" ${rule.severity === "error" ? "selected" : ""}>Ошибка</option><option value="warning" ${rule.severity === "warning" ? "selected" : ""}>Предупреждение</option></select></label><label>Способ проверки<select id="admin-automatable"><option value="true" ${rule.automatable ? "selected" : ""}>Автоматическая</option><option value="false" ${!rule.automatable ? "selected" : ""}>Ручная проверка</option></select></label></div>
        <label>Рекомендация по исправлению<textarea rows="3" data-field="advice">${esc(rule.advice)}</textarea></label>
      </div>
      <div class="admin-inspector-footer"><button id="admin-delete-rule" class="admin-danger">Удалить правило</button><span class="admin-field-hint">Изменения вступят в силу после публикации версии.</span></div>`;
    panel.querySelectorAll("[data-field]").forEach((input) => {
      const event = input.type === "checkbox" || input.tagName === "SELECT" ? "change" : "input";
      input.addEventListener(event, () => changeRule(rule, {[input.dataset.field]: input.type === "checkbox" ? input.checked : input.value}));
    });
    const parameterInput = el("admin-parameter");
    if (parameterInput) parameterInput.onchange = () => {
      const p = parameterByCode.get(parameterInput.value);
      if (p) changeRule(rule, {parameter: p.code, criterion: structuredClone(p.criterion)}, true);
    };
    el("admin-automatable").onchange = (event) => {
      const automatable = event.target.value === "true";
      const p = parameterByCode.get(rule.parameter) || adminParameterCatalog[0];
      changeRule(rule, automatable ? {automatable, parameter: p.code, criterion: structuredClone(p.criterion)}
        : {automatable, criterion: "ручная оценка"}, true);
    };
    panel.querySelectorAll("[data-criterion-type]").forEach((button) => {
      button.onclick = () => {
        const mode = button.dataset.criterionType;
        const old = rule.criterion;
        if (mode === adminCriterionType(old)) return;
        const first = Array.isArray(old) ? old[0] : typeof old === "object" ? old.min : old;
        const value = first ?? "";
        changeRule(rule, {criterion: mode === "list" ? [value] : mode === "range" ? {min: value, max: value} : value}, true);
      };
    });
    panel.querySelectorAll("[data-criterion]").forEach((input) => {
      input.oninput = () => {
        const key = input.dataset.criterion;
        const value = input.type === "number" && input.value !== "" ? input.valueAsNumber : input.value;
        const c = structuredClone(rule.criterion);
        if (key === "exact") changeRule(rule, {criterion: value});
        else { c[key] = value; changeRule(rule, {criterion: c}); }
      };
    });
    panel.querySelectorAll("[data-remove-value]").forEach((button) => {
      button.onclick = () => changeRule(rule, {criterion: rule.criterion.filter((_, i) => i !== Number(button.dataset.removeValue))}, true);
    });
    if (el("admin-add-value")) el("admin-add-value").onclick = () => changeRule(rule, {criterion: [...rule.criterion, ""]}, true);
    el("admin-delete-rule").onclick = () => {
      if (!confirm("Удалить правило «" + rule.requirement + "» из редактируемой версии?")) return;
      rules.splice(selected, 1);
      selected = Math.min(selected, rules.length - 1);
      category = "all";
      search = "";
      el("admin-search").value = "";
      renderAll();
    };
  }
  /**
   * Обновляет все панели конструктора после смены версии или операции.
   * @returns {void}
   */
  function renderAll() {
    updateHeader(); renderVersions(); renderCategories(); renderList(); renderInspector();
  }
  /**
   * Блокирует редактор на время операции и отображает возможную ошибку.
   *
   * @param {function(): Promise<void>} action — Асинхронная административная операция.
   * @returns {Promise<void>} Редактор снова доступен, результат операции показан.
   */
  async function perform(action) {
    if (busy) return;
    busy = true;
    root.inert = true;
    notify("");
    try { await action(); }
    catch (e) { notify(e.message, true); }
    finally { busy = false; root.inert = false; renderAll(); }
  }
  /**
   * Проверяет правила и сохраняет их в существующий или новый черновик.
   * @returns {Promise<Object>} Черновая версия с сохранённым набором правил.
   */
  async function persistDraft() {
    validateAdminRules(rules);
    if (selectedVersion?.state !== "draft") {
      const draft = await api(base + "/draft", "POST");
      selectedVersion = {...draft, state: "draft", rules: []};
      profile.versions.unshift(selectedVersion);
      baseline = JSON.stringify([]);
    }
    await api(base + "/" + selectedVersion.number + "/rules", "PUT", rules);
    selectedVersion.rules = structuredClone(rules);
    baseline = JSON.stringify(rules);
    return selectedVersion;
  }
  el("admin-save").onclick = () => perform(async () => {
    const v = await persistDraft();
    notify("Черновик v" + v.number + " сохранён.");
  });
  el("admin-new-draft").onclick = () => perform(async () => {
    const v = await persistDraft();
    notify("Создан черновик v" + v.number + ".");
  });
  /**
   * Запрашивает подтверждение и публикует выбранный черновик.
   * @returns {void}
   */
  el("admin-publish").onclick = () => {
    if (selectedVersion?.state !== "draft") return;
    if (!confirm("Опубликовать версию v" + selectedVersion.number + "? После публикации пользователи смогут выбрать её для проверки документов.")) return;
    perform(async () => {
      if (dirty()) await persistDraft();
      await api(base + "/" + selectedVersion.number + "/publish", "POST");
      selectedVersion.state = "published";
      notify("Версия v" + selectedVersion.number + " опубликована.");
    });
  };
  /**
   * Запрашивает подтверждение удаления черновика и его правил.
   * @returns {void}
   */
  el("admin-delete-draft").onclick = () => {
    if (selectedVersion?.state !== "draft") return;
    const number = selectedVersion.number;
    const warning = "Удалить черновик v" + number + "? Все его правила" +
      (dirty() ? " и несохранённые изменения" : "") + " будут удалены.";
    if (!confirm(warning)) return;
    perform(async () => {
      await api(base + "/" + number, "DELETE");
      profile.versions = profile.versions.filter((v) => v.number !== number);
      selectVersion(profile.versions.find((v) => v.state === "published") || profile.versions[0] || null);
      notify("Черновик v" + number + " удалён.");
    });
  };
  /**
   * Подтверждает переход опубликованной версии в архив.
   * @returns {void}
   */
  el("admin-archive").onclick = () => {
    if (!confirm("Архивировать версию v" + selectedVersion.number + "?")) return;
    perform(async () => {
      await api(base + "/" + selectedVersion.number + "/archive", "POST");
      selectedVersion.state = "archived";
      notify("Версия v" + selectedVersion.number + " архивирована.");
    });
  };
  el("admin-back").onclick = () => { if (allowLeave()) manage(); };
  el("admin-edit-profile").onclick = () => editAdminProfile(profile, async (result) => {
    Object.assign(profile, {name: result.name, scope: result.scope});
    updateHeader();
  });
  /**
   * Обновляет поисковый запрос и перерисовывает список правил.
   *
   * @param {Event} event — Изменение значения поля поиска.
   * @returns {void}
   */
  el("admin-search").oninput = (event) => { search = event.target.value; renderList(); };
  /**
   * Добавляет правило и переводит фокус в поле его названия.
   * @returns {void}
   */
  el("admin-add-rule").onclick = () => {
    rules.push(adminNewRule(rules));
    selected = rules.length - 1;
    category = "all"; search = ""; el("admin-search").value = "";
    renderAll();
    el("admin-rule-list").querySelector('[data-rule-index="' + selected + '"]')?.scrollIntoView({block: "nearest"});
    el("admin-inspector").querySelector('[data-field="requirement"]')?.focus({preventScroll: true});
  };
  renderAll();
}

/**
 * Останавливает навигацию при отказе уйти с несохранёнными правками.
 *
 * @param {MouseEvent} event — Щелчок по кнопке верхней панели или другой части страницы.
 * @returns {void}
 */
document.addEventListener("click", (event) => {
  if (adminNavigationGuard && event.target.closest("#home, #newCheck, #history, #manage, #logout") && !adminNavigationGuard()) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);
/**
 * Просит браузер предупредить о несохранённых изменениях при выходе.
 *
 * @param {BeforeUnloadEvent} event — Попытка закрыть или перезагрузить страницу.
 * @returns {void}
 */
window.addEventListener("beforeunload", (event) => {
  if (adminUnloadGuard?.()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
