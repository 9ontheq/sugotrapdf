// Every user action is a Command. The palette, the keyboard, the toolbar
// buttons and menus all run commands by id, so an action exists once.
//
// Shortcuts follow SumatraPDF's defaults. They're written as
// "Mod+Shift+=": Mod is Ctrl (Cmd on macOS); punctuation and digits name
// the physical key (US layout), so Ctrl+; on a JP keyboard is SumatraPDF's
// VK_OEM_PLUS just as Ctrl+= is on a US one.

import { IconName } from "./icons";

export interface Command {
  id: string;
  title: string;
  keys?: string[];
  shortcut?: string; // how to show the shortcut; default: keys[0]
  icon?: IconName;
  enabled?: () => boolean;
  run: () => void;
  // its keys work while another app is in front (registered with the OS)
  global?: boolean;
}

const registry = new Map<string, Command>();
const isMac = navigator.platform.toUpperCase().includes("MAC");

// e.code of keys we name by position, not by the character they type
const CODE_NAMES: Record<string, string> = {
  Equal: "=",
  Minus: "-",
  Semicolon: ";",
  NumpadAdd: "Num+",
  NumpadSubtract: "Num-",
  Backslash: "\\",
  Comma: ",",
  Period: ".",
};

// each command's own keys, before the settings' overrides
const defaultKeys = new Map<string, string[] | undefined>();

// command ids an administrator's policy.json turns off (exact or prefix)
let disabledByPolicy: string[] = [];
export function setPolicyDisabled(ids: string[]) {
  disabledByPolicy = ids;
  for (const id of [...registry.keys()]) {
    if (disabledByPolicy.some((d) => id === d || id.startsWith(d + "."))) registry.delete(id);
  }
}

export const policyBlocks = (id: string) => disabledByPolicy.some((d) => id === d || id.startsWith(d + "."));

export function register(cmds: Command[]) {
  for (const c of cmds) {
    registry.set(c.id, c);
    defaultKeys.set(c.id, c.keys);
  }
}

// the settings' shortcuts: command id -> keys ([] removes its keys). A key
// given to one command is taken from any other that had it by default.
export function applyShortcuts(overrides: Record<string, string[]>) {
  const taken = new Set(Object.values(overrides).flat());
  for (const c of registry.values()) {
    const own = overrides[c.id];
    if (own) {
      c.keys = own;
      c.shortcut = undefined;
      continue;
    }
    const def = defaultKeys.get(c.id);
    c.keys = def?.filter((k) => !taken.has(k));
  }
}

export function defaultKeysOf(id: string): string[] {
  return defaultKeys.get(id) ?? [];
}

// which command a key runs now, if any
export function commandForKey(key: string): Command | undefined {
  for (const c of registry.values()) {
    if (c.keys?.includes(key)) return c;
  }
  return undefined;
}

export function getCommand(id: string): Command | undefined {
  return registry.get(id);
}

export function isEnabled(c: Command) {
  return !c.enabled || c.enabled();
}

export function allCommands(): Command[] {
  return [...registry.values()];
}

export function runCommand(id: string) {
  const c = registry.get(id);
  if (c && isEnabled(c)) {
    c.run();
  }
}

// a keydown as "Mod+Shift+=", comparable with Command.keys; "" for a lone
// modifier (still being pressed)
export function keyString(e: KeyboardEvent): string {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return "";
  let k = CODE_NAMES[e.code];
  if (!k && /^Digit\d$/.test(e.code)) k = e.code.slice(5);
  if (!k && /^Key[A-Z]$/.test(e.code)) k = e.code.slice(3);
  if (!k) k = e.key.length === 1 ? e.key.toUpperCase() : e.key;

  const parts: string[] = [];
  if (isMac ? e.metaKey : e.ctrlKey) parts.push("Mod");
  if (isMac && e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(k);
  return parts.join("+");
}

function inTextField(e: KeyboardEvent) {
  const t = e.target as HTMLElement;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable;
}

export function handleKey(e: KeyboardEvent): boolean {
  if (e.isComposing) {
    return false;
  }
  const ks = keyString(e);
  // in a text field only modifier and function-key shortcuts apply, so typing still works
  if (inTextField(e) && !/^(Mod|Alt)\+|^(Shift\+)?F\d+$|^Escape$/.test(ks)) {
    return false;
  }
  for (const c of registry.values()) {
    if (!c.global && c.keys?.includes(ks) && isEnabled(c)) {
      e.preventDefault();
      c.run();
      return true;
    }
  }
  return false;
}

// "Mod+Shift+=" -> "Ctrl+Shift+=" (or "⌘⇧=" on macOS)
export function displayKey(c: Command | undefined): string {
  if (!c) return "";
  return keyText(c.shortcut ?? c.keys?.[0] ?? "");
}

export function keyText(k: string): string {
  if (!k) {
    return "";
  }
  if (!isMac) {
    return k.replace("Mod", "Ctrl");
  }
  return k.replace("Mod+", "⌘").replace("Shift+", "⇧").replace("Alt+", "⌥").replace("Ctrl+", "⌃");
}
