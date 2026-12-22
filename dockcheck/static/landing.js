const themeSwitch = document.querySelector("#themeSwitch");
themeSwitch.setAttribute("aria-checked", String(document.documentElement.dataset.theme === "dark"));
themeSwitch.addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  themeSwitch.setAttribute("aria-checked", String(dark));
  document.querySelector('meta[name="theme-color"]').content = dark ? "#101827" : "#f4f7fc";
  try { localStorage.setItem("dockcheck-theme", dark ? "dark" : "light"); } catch {}
});

// Reserve the complete heading layout while revealing characters.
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
  const finish = () => {
    window.clearTimeout(timer);
    characters.forEach((character) => {
      character.classList.add("is-visible");
      character.classList.remove("has-caret");
    });
    motionPreference.removeEventListener("change", finish);
  };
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
