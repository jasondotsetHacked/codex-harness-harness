export interface Preferences {
  theme: "dark" | "light";
  collapsed: boolean;
}

const defaults: Preferences = { theme: "dark", collapsed: false };
const preferenceKey = (workspace: string) => "chh:command-center:v2:" + workspace;

export function preferences(workspace: string): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(preferenceKey(workspace)) ?? "{}");
    return {
      theme: stored?.theme === "light" ? "light" : "dark",
      collapsed: stored?.collapsed === true
    };
  } catch {
    return { ...defaults };
  }
}

export function savePreferences(workspace: string, value: Preferences) {
  try {
    localStorage.setItem(preferenceKey(workspace), JSON.stringify(value));
  } catch {
    // Preferences are optional when browser storage is disabled.
  }
}
