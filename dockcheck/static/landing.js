const themeSwitch = document.querySelector("#themeSwitch");
themeSwitch.setAttribute("aria-checked", String(document.documentElement.dataset.theme === "dark"));
/**
 * Переключает цветовую тему и сохраняет её выбор в браузере.
 * @returns {void}
 */
themeSwitch.addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  themeSwitch.setAttribute("aria-checked", String(dark));
  document.querySelector('meta[name="theme-color"]').content = dark ? "#101827" : "#f4f7fc";
  try { localStorage.setItem("dockcheck-theme", dark ? "dark" : "light"); } catch {}
});

// Reserve the complete heading layout while revealing characters.
/**
 * Настраивает поочерёдное появление букв с учётом настройки уменьшенной анимации.
 * @returns {void}
 */
function animateHeading() {
  const heading = document.querySelector(".type-heading");
  const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motionPreference.matches) return;
  const characters = [];
  heading.querySelectorAll(".type-line").forEach((line) => {
    const text = line.textContent;
    line.textContent = "";
    for (const letter of Array.from(text)) {
      const character = document.createElement("span");
      character.className = "type-character";
      character.textContent = letter;
      line.append(character);
      characters.push(character);
    }
  });
  let index = 0;
  let timer = 0;
  /**
   * Останавливает таймер и показывает заголовок целиком.
   * @returns {void}
   */
  const finish = () => {
    window.clearTimeout(timer);
    characters.forEach((character) => {
      character.classList.add("is-visible");
      character.classList.remove("has-caret");
    });
    motionPreference.removeEventListener("change", finish);
  };
  /**
   * Показывает следующую букву и планирует появление оставшихся.
   * @returns {void}
   */
  const typeNext = () => {
    characters[index - 1]?.classList.remove("has-caret");
    const character = characters[index++];
    character.classList.add("is-visible", "has-caret");
    if (index < characters.length) {
      timer = window.setTimeout(typeNext, character.textContent === " " ? 110 : 48);
    } else {
      timer = window.setTimeout(finish, 1400);
    }
  };
  motionPreference.addEventListener("change", finish);
  timer = window.setTimeout(typeNext, 280);
}
animateHeading();
