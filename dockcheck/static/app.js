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
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
function message(t) {
  clearTimeout(timer);
  $("#message").textContent = t;
  $("#message").hidden = false;
  timer = setTimeout(() => ($("#message").hidden = true), 5500);
}
window.onunhandledrejection = (e) => message(e.reason.message);
class ConnectionError extends Error {}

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
async function session(u) {
  $("#message").hidden = true;
  authenticated = !!u;
  if (auth.open) auth.close();
  $("#sign-in").hidden = !!u;
  $("nav").hidden = !u;
  output.hidden = true;
  workspace.hidden = false;
  $("#check-options").hidden = !u || !selectedFile;
  output.replaceChildren();
  if (!u) {
    form.reset();
    profileVersion = null;
    clearFile();
    return;
  }
  $("#manage").hidden = u.role !== "admin";
  await prepare(null, !!selectedFile);
}
function showAuth() {
  $("#auth-hint").hidden = !selectedFile;
  $("#auth-message").hidden = true;
  if (!auth.open) auth.showModal();
}
$("#sign-in").onclick = showAuth;
$("#cancel-auth").onclick = () => auth.close();
$("#home").onclick = (event) => {
  event.preventDefault();
  if ($("#fileInput").disabled) return;
  if (authenticated) prepare();
  else { output.hidden = true; workspace.hidden = false; clearFile(); }
};
function toggle() {
  register = !register;
  $("#login h2").textContent = register ? "Регистрация" : "Вход";
  $("#login .primary").textContent = register ? "Зарегистрироваться" : "Войти";
  $("#toggle").textContent = register ? "Уже есть аккаунт" : "Создать аккаунт";
  form.password.autocomplete = register ? "new-password" : "current-password";
}
$("#toggle").onclick = toggle;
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
$("#logout").onclick = async () => {
  await api("/logout", "POST");
  session(null);
};
$("#newCheck").onclick = () => prepare();
function clearFile() {
  upload.reset();
  selectedFile = null;
  $("#file-name").textContent = "Перетащите DOCX сюда";
  $("#check-button").disabled = true;
  $("#check-options").hidden = true;
  $("#progress").textContent = "";
}
async function prepare(old, keepFile = false) {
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
version.onchange = () => {
  profileVersion = profiles[version.value];
  $("#scope").textContent =
    profileVersion?.scope || "Нет опубликованных профилей";
  $("#check-button").disabled = !profileVersion || !selectedFile;
};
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
fileInput.onchange = (e) => {
  selectFile(e.target.files[0]);
  fileInput.value = "";
};
dropzone.onclick = (event) => {
  if (event.target !== fileInput && !fileInput.disabled) fileInput.click();
};
dropzone.onkeydown = (event) => {
  if (event.target === dropzone && ["Enter", " "].includes(event.key) && !fileInput.disabled) {
    event.preventDefault();
    fileInput.click();
  }
};
dropzone.ondragover = (event) => {
  event.preventDefault();
  if (!fileInput.disabled) dropzone.classList.add("dragging");
};
dropzone.ondragleave = (event) => {
  if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("dragging");
};
dropzone.ondrop = (event) => {
  event.preventDefault();
  dropzone.classList.remove("dragging");
  if (!fileInput.disabled) selectFile(event.dataTransfer.files[0]);
};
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
function page(html) {
  workspace.hidden = true;
  output.hidden = false;
  output.innerHTML = html;
  scrollTo(0, 0);
}
const title = (c) =>
  `<h2>${esc(c.file_name)}</h2><p>${esc(c.profile_name)} · v${c.number} · ${new Date(c.started_at).toLocaleString("ru")}</p>`;
const badges = (c) =>
  Object.entries(c.summary)
    .map(([k, n]) => `<span class="badge ${k}">${labels[k]} · ${n}</span>`)
    .join("");
$("#history").onclick = async () => {
  const rows = await api("/checks");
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

function show(c) {
  let documentPreview;
  let selectedKeys = new Set();
  const openedForSelection = new Set();
  const sections = [...new Set(c.items.map((i) => i.section))].sort((a, b) =>
    a.localeCompare(b, "ru", { numeric: true }),
  );
  const opts = (arr) => arr.map((x) => `<option>${esc(x)}</option>`).join("");
  page(
    title(c) +
      `<div class="row"><button id="repeat" class="primary">Проверить исправления</button><a href="/checks/${c.id}/report" download>Скачать отчёт JSON ↓</a></div>` +
      badges(c) +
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
  $("#items").addEventListener("click", (event) => {
    const button = event.target.closest(".find-in-document");
    if (button && documentPreview) {
      selectedKeys = new Set([button.dataset.finding]);
      paintSelection();
      documentPreview.activate([...selectedKeys]);
    }
  });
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
const admin = "/admin/profiles";
async function manage() {
  const rows = await api(admin);
  page(
    '<h1>Профили требований</h1><button class="primary" id="create">Создать профиль</button>' +
      rows
        .map(
          (p) =>
            `<article id="p${p.id}"><h2>${esc(p.name)}</h2><p>${esc(p.scope)}</p><button class="edit">Изменить</button><button class="draft">Новый черновик</button>${p.versions.map((v) => `<details><summary>v${v.number} · ${{ draft: "Черновик", published: "Опубликована", archived: "Архив" }[v.state]}</summary><textarea aria-label="Правила JSON" ${v.state === "draft" ? "" : "readonly"}>${esc(JSON.stringify(v.rules, null, 2))}</textarea>${v.state === "draft" ? '<button class="save">Сохранить</button><button class="publish">Сохранить и опубликовать</button>' : v.state === "published" ? '<button class="archive">В архив</button>' : ""}</details>`).join("")}</article>`,
        )
        .join(""),
  );
  async function edit(p) {
    const name = prompt("Название", p?.name || "");
    if (!name) return;
    const scope = prompt("Область применения", p?.scope || "");
    if (scope) {
      await api(admin + (p ? "/" + p.id : ""), p ? "PUT" : "POST", {
        name,
        scope,
      });
      await manage();
    }
  }
  $("#create").onclick = () => edit();
  for (const p of rows) {
    const el = $("#p" + p.id),
      base = admin + "/" + p.id;
    el.querySelector(".edit").onclick = () => edit(p);
    el.querySelector(".draft").onclick = async () => {
      const v = await api(base + "/draft", "POST");
      if (p.versions.length)
        await api(base + "/" + v.number + "/rules", "PUT", p.versions[0].rules);
      await manage();
    };
    el.querySelectorAll("details").forEach((d, i) =>
      d.querySelectorAll("button").forEach(
        (b) =>
          (b.onclick = async () => {
            const path = base + "/" + p.versions[i].number + "/";
            if (b.className !== "archive")
              await api(
                path + "rules",
                "PUT",
                JSON.parse(d.querySelector("textarea").value),
              );
            if (b.className !== "save" && confirm(b.textContent + "?"))
              await api(path + b.className, "POST");
            await manage();
          }),
      ),
    );
  }
}
$("#manage").onclick = manage;
api("/me")
  .then(session)
  .catch((e) => {
    if (e.message !== "Войдите в аккаунт") message(e.message);
  });
