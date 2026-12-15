/// <reference types="vite/client" />

/** Default SPARQL endpoint used across the demo pages. */
export const DEMO_ENDPOINT = "https://sparql.dblp.org/sparql";

export type DevTheme = "light" | "dark";

/** Where the chosen theme is remembered, so it survives navigating between the demo pages. */
const THEME_STORAGE_KEY = "sparql-studio-demo-theme";

/**
 * Wire the demo page's light/dark switcher: start from the last chosen theme (else the OS
 * preference), and on toggle set the `[data-theme]` attribute (which drives the CSS), remember the
 * choice and call `onThemeChange` (e.g. editor.setTheme).
 */
export function setupThemeToggle(onThemeChange?: (theme: DevTheme) => void): DevTheme {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  let currentTheme: DevTheme =
    stored === "light" || stored === "dark"
      ? stored
      : window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  document.documentElement.dataset.theme = currentTheme;
  const button = document.getElementById("darkModeToggle");
  const render = () => {
    if (!button) return;
    button.textContent = currentTheme === "dark" ? "☀️" : "🌙";
    const title = currentTheme === "dark" ? "Switch to light theme" : "Switch to dark theme";
    button.setAttribute("title", title);
    button.setAttribute("aria-label", title);
  };
  render();
  button?.addEventListener("click", () => {
    currentTheme = currentTheme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = currentTheme;
    localStorage.setItem(THEME_STORAGE_KEY, currentTheme);
    render();
    onThemeChange?.(currentTheme);
  });
  return currentTheme;
}
