// The settings dialog (design system: Settings).
//
//   ┌ 設定 ────────────────────────────────────────────────┐
//   │ 表示            │ 画面のテーマ            [Win|ライト|ダーク] │
//   │ 文書を開くとき   │ タイトルバー…の色                         │
//   │ 注釈            │ 読書モード               [あ][あ][あ]     │
//   │ ショートカット    │ …                                       │
//   │ パフォーマンス    │                                         │
//   │ このアプリについて │                   [キャンセル] [保存]     │
//   └──────────────────────────────────────────────────────┘
//
// Edits a copy of the settings; 保存 writes it, キャンセル (or Esc) drops it.
// Theme and reading mode show on the window at once and go back on cancel.
// One setting per row: name, one line on what changing it does, control.

import { lang, tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";

import { allCommands, commandForKey, defaultKeysOf, keyString, keyText } from "./commands";
import { LayoutChoice, Reading, saveSettings, Settings, settings, Theme, ZoomChoice } from "./settings";
import { toast } from "./toast";
import { COLORS, INK_COLORS } from "./annots";
import { appExe, detectEditors } from "./tex";
import { voices } from "./readAloud";
import { aiStatus, setApiKey } from "./ai";
import { checkForUpdate } from "./updates";

export interface DialogHooks {
  // shows theme / reading of s on the window (preview, or undo on cancel)
  preview: (s: Settings) => void;
  // imports a SumatraPDF settings file the user picked; returns history count
  importSumatra: (raw: unknown) => Promise<number>;
  aiDisabled?: boolean;
  policyMessage?: string;
}

export type Section = "view" | "open" | "annots" | "read" | "ai" | "tex" | "keys" | "perf" | "about";

const SECTIONS: [Section, string][] = [
  ["view", tr("表示")],
  ["open", tr("文書を開くとき")],
  ["annots", tr("注釈")],
  ["read", tr("翻訳と読み上げ")],
  ["ai", "AI"],
  ["tex", "LaTeX"],
  ["keys", tr("ショートカット")],
  ["perf", tr("パフォーマンス")],
  ["about", tr("このアプリについて")],
];

let root: HTMLElement | null = null;

export function settingsOpen() {
  return root !== null;
}

export function openSettings(hooks: DialogHooks, start: Section = "view") {
  if (root) return;
  const original = settings();
  const draft: Settings = structuredClone(original);
  const visibleSections = SECTIONS.filter(([id]) => !(id === "ai" && hooks.aiDisabled));
  let section: Section = start === "ai" && hooks.aiDisabled ? "view" : start;
  const returnFocus = document.activeElement as HTMLElement | null;

  const backdrop = document.createElement("div");
  backdrop.className = "dlg-backdrop";
  const win = document.createElement("div");
  win.className = "dlg settings";
  win.role = "dialog";
  win.ariaModal = "true";
  win.ariaLabel = tr("設定");
  backdrop.append(win);

  const nav = document.createElement("nav");
  nav.className = "set-nav";
  const main = document.createElement("div");
  main.className = "set-main";
  const body = document.createElement("div");
  body.className = "set-body";
  const foot = document.createElement("div");
  foot.className = "set-foot";
  const cancel = button(tr("キャンセル"), "plain", () => close(false));
  const save = button(tr("保存"), "primary", () => close(true));
  foot.append(cancel, save);
  main.append(body, foot);
  win.append(nav, main);

  // Pending API key edited in the AI tab (null = untouched)
  let pendingApiKey: string | null = null;
  let pendingDeeplKey: string | null = null;

  async function close(keep: boolean) {
    document.removeEventListener("keydown", onKey, true);
    backdrop.remove();
    root = null;
    if (keep) {
      if (pendingApiKey !== null) {
        await setApiKey(pendingApiKey);
      }
      if (pendingDeeplKey !== null) {
        await invoke("secret_set", { key: "deepl_api_key", value: pendingDeeplKey }).catch(() => {});
      }
      await saveSettings(draft);
    } else {
      hooks.preview(original);
    }
    returnFocus?.focus({ preventScroll: true });
  }

  // Esc cancels (unless a shortcut is being recorded); keys stay in the dialog
  let recording: ((e: KeyboardEvent) => void) | null = null;
  function onKey(e: KeyboardEvent) {
    if (recording) {
      e.preventDefault();
      e.stopPropagation();
      recording(e);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(false);
      return;
    }
    e.stopPropagation();
  }
  document.addEventListener("keydown", onKey, true);

  function renderNav() {
    const title = document.createElement("div");
    title.className = "set-title";
    title.textContent = tr("設定");
    nav.replaceChildren(
      title,
      ...visibleSections.map(([id, label]) => {
        const a = document.createElement("button");
        a.textContent = label;
        a.className = id === section ? "on" : "";
        a.addEventListener("click", () => {
          section = id;
          renderNav();
          render();
        });
        return a;
      }),
    );
  }

  function render() {
    const h = document.createElement("h2");
    h.className = "set-h";
    h.textContent = SECTIONS.find(([id]) => id === section)![1];
    const rows = SECTION_RENDER[section]();
    body.replaceChildren(h, ...rows);
  }

  // ---- sections ----

  const SECTION_RENDER: Record<Section, () => HTMLElement[]> = {
    view: () => [
      row(
        tr("画面のテーマ"),
        "",
        segment<Theme>(
          [
            ["system", tr("システムに合わせる")],
            ["light", tr("ライト")],
            ["dark", tr("ダーク")],
          ],
          draft.appearance.theme,
          (v) => {
            draft.appearance.theme = v;
            hooks.preview(draft);
          },
        ),
      ),
      row(tr("読書モード"), "", papers()),
      row(
        tr("明るさ"),
        "",
        number(Math.round(draft.appearance.brightness * 100), "%", 50, 150, (n) => {
          draft.appearance.brightness = n / 100;
          hooks.preview(draft);
        }),
      ),
      row(
        tr("コントラスト"),
        "",
        number(Math.round(draft.appearance.contrast * 100), "%", 50, 150, (n) => {
          draft.appearance.contrast = n / 100;
          hooks.preview(draft);
        }),
      ),
      row(
        tr("言語"),
        tr("変更するとウィンドウを開き直す"),
        segment<"auto" | "ja" | "en">(
          [
            ["auto", tr("システムに合わせる")],
            ["ja", "日本語"], // each language in its own name
            ["en", "English"],
          ],
          draft.appearance.language,
          (v) => (draft.appearance.language = v),
        ),
      ),
      row(
        tr("表示の密度"),
        "",
        segment<"normal" | "compact">(
          [
            ["normal", tr("標準")],
            ["compact", tr("コンパクト")],
          ],
          draft.appearance.density,
          (v) => {
            draft.appearance.density = v;
            hooks.preview(draft);
          },
        ),
      ),
      row(
        tr("スクロール中だけページ番号を出す"),
        "",
        toggle(draft.appearance.pageNumberWhileScrolling, (v) => (draft.appearance.pageNumberWhileScrolling = v)),
      ),
    ],

    open: () => [
      row(
        tr("電子書籍の文字の大きさ"),
        "",
        segment<string>(
          [
            ["9", tr("小")],
            ["11", tr("標準")],
            ["13", tr("大")],
            ["16", tr("特大")],
          ],
          String(draft.ebook.fontSize),
          (v) => (draft.ebook.fontSize = Number(v)),
        ),
      ),
      row(
        tr("前回の終了時に開いていたタブを開く"),
        "",
        toggle(draft.open.restoreSession, (v) => (draft.open.restoreSession = v)),
      ),
      row(
        tr("文書ごとに表示を覚える"),
        tr("ページ・表示モード・ズーム・回転"),
        toggle(draft.open.rememberPerFile, (v) => (draft.open.rememberPerFile = v)),
      ),
      row(
        tr("変更されたら再読み込みする"),
        "",
        toggle(draft.open.reloadOnChange, (v) => (draft.open.reloadOnChange = v)),
      ),
      row(
        tr("初めて開く文書の表示"),
        "",
        segment<LayoutChoice>(
          [
            ["single", tr("単ページ")],
            ["facing", tr("見開き")],
            ["book", tr("ブック")],
          ],
          draft.open.layout,
          (v) => (draft.open.layout = v),
        ),
      ),
      row(
        tr("連続スクロール"),
        "",
        toggle(draft.open.continuous, (v) => (draft.open.continuous = v)),
      ),
      row(
        tr("初めて開く文書のズーム"),
        "",
        segment<"fitWidth" | "fitPage" | "fitContent" | "actual">(
          [
            ["fitWidth", tr("幅")],
            ["fitPage", tr("ページ全体")],
            ["fitContent", tr("内容")],
            ["actual", "100%"],
          ],
          typeof draft.open.zoom === "number" ? "actual" : draft.open.zoom,
          (v) => (draft.open.zoom = (v === "actual" ? 1 : v) as ZoomChoice),
        ),
      ),
    ],

    annots: () => [
      row(
        tr("定型文"),
        tr("1 行に 1 つ。{date} = 日付、{time} = 時刻"),
        (() => {
          const ta = document.createElement("textarea");
          ta.className = "field set-snippets";
          ta.rows = 4;
          ta.value = draft.annotations.snippets.join("\n");
          ta.addEventListener("input", () => {
            draft.annotations.snippets = ta.value
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean);
          });
          ta.addEventListener("keydown", (e) => e.stopPropagation());
          return ta;
        })(),
      ),
      row(
        tr("ハイライトの色"),
        "",
        swatchPick(COLORS, draft.annotations.highlight, (v) => (draft.annotations.highlight = v)),
      ),
      row(
        tr("図形と手書きの色"),
        "",
        swatchPick(INK_COLORS, draft.annotations.ink, (v) => (draft.annotations.ink = v)),
      ),
    ],

    keys: () => shortcutRows(),

    read: () => {
      // the system's voices; they can arrive a moment after the page loads
      const sel = document.createElement("select");
      sel.className = "field set-input";
      const fill = () => {
        const list = voices();
        sel.replaceChildren(
          new Option(tr("文書の言語に合わせる"), ""),
          ...list.map((v) => new Option(tr("{0}（{1}）", v.name, v.lang), v.name)),
        );
        sel.value = draft.readAloud.voice;
      };
      fill();
      if (typeof speechSynthesis !== "undefined")
        speechSynthesis.addEventListener("voiceschanged", fill, { once: true });
      sel.addEventListener("change", () => (draft.readAloud.voice = sel.value));
      const deeplKey = document.createElement("input");
      deeplKey.type = "password";
      deeplKey.className = "field set-input";
      deeplKey.spellcheck = false;
      if (pendingDeeplKey !== null) deeplKey.value = pendingDeeplKey;
      deeplKey.addEventListener("input", () => (pendingDeeplKey = deeplKey.value.trim()));
      invoke<boolean>("secret_has", { key: "deepl_api_key" })
        .then((has) => {
          if (has && pendingDeeplKey === null) deeplKey.placeholder = tr("保存済み（変えるときだけ入力）");
        })
        .catch(() => {});
      const deeplRow = row(tr("DeepL の API キー"), "", deeplKey);
      deeplRow.hidden = draft.lookup.translate !== "deepl";
      const lookup = [
        row(
          tr("翻訳サービス"),
          "",
          segment<"google" | "deepl">(
            [
              ["google", tr("Google 翻訳")],
              ["deepl", "DeepL"],
            ],
            draft.lookup.translate,
            (v) => {
              draft.lookup.translate = v;
              deeplRow.hidden = v !== "deepl";
            },
          ),
        ),
        deeplRow,
        row(
          tr("翻訳先"),
          "",
          segment<string>(
            [
              ["ja", tr("日本語 ⇄ 英語")],
              ["en", tr("英語へ")],
            ],
            draft.lookup.into,
            (v) => {
              draft.lookup.into = v;
              draft.lookup.other = v === "ja" ? "en" : "ja";
            },
          ),
        ),
        row(
          tr("Web で調べる"),
          "",
          segment<"google" | "bing" | "duckduckgo" | "wikipedia">(
            [
              ["google", "Google"],
              ["bing", "Bing"],
              ["duckduckgo", "DuckDuckGo"],
              ["wikipedia", "Wikipedia"],
            ],
            draft.lookup.search,
            (v) => (draft.lookup.search = v),
          ),
        ),
      ];
      return [...lookup, row(tr("読み上げの声"), voices().length === 0 ? tr("使える音声がありません") : "", sel)];
    },
    ai: () => {
      const keyInput = document.createElement("input");
      keyInput.type = "password";
      keyInput.className = "field set-input";
      keyInput.placeholder = "sk-ant-…";
      keyInput.spellcheck = false;
      if (pendingApiKey !== null) keyInput.value = pendingApiKey;
      keyInput.addEventListener("input", () => (pendingApiKey = keyInput.value.trim()));
      const ccState = document.createElement("span");
      ccState.className = "caption";
      aiStatus().then((st) => {
        if (st.hasKey && pendingApiKey === null) keyInput.placeholder = tr("保存済み（変えるときだけ入力）");
        ccState.textContent = st.claudeCode ? tr("見つかりました") : tr("見つかりません");
      });
      return [
        row(
          tr("接続先"),
          "",
          segment<"api" | "claude-code">(
            [
              ["api", tr("API キー")],
              ["claude-code", "Claude Code"],
            ],
            draft.ai.provider,
            (v) => (draft.ai.provider = v),
          ),
        ),
        row(tr("API キー"), tr("このパソコンにのみ保存されます"), keyInput),
        row("Claude Code", "", ccState),
      ];
    },
    tex: () => {
      // the editor list arrives after a moment (the registry is read once)
      const editorsBox = document.createElement("div");
      editorsBox.className = "set-chips";
      const input = document.createElement("input");
      input.className = "field set-wide numeric";
      input.spellcheck = false;
      input.value = draft.tex.inverseSearch;
      input.addEventListener("input", () => (draft.tex.inverseSearch = input.value));
      detectEditors().then((eds) => {
        if (eds.length === 0) {
          editorsBox.textContent = "";
          input.placeholder = '"C:\\path\\editor.exe" "%f" -line %l';
          return;
        }
        input.placeholder = tr("空欄なら {0}", eds[0].name);
        const cap = document.createElement("span");
        cap.className = "caption";
        cap.textContent = tr("候補:");
        editorsBox.replaceChildren(
          cap,
          ...eds.map((ed) => {
            const b = button(ed.name, "small", () => {
              input.value = ed.cmd;
              draft.tex.inverseSearch = ed.cmd;
            });
            b.title = ed.cmd;
            return b;
          }),
        );
      });
      const inverse = document.createElement("div");
      inverse.className = "set-block";
      inverse.append(editorsBox, input);

      const exeBox = document.createElement("div");
      exeBox.className = "set-block";
      appExe().then((exe) => {
        const code = document.createElement("code");
        code.className = "set-code";
        code.textContent = `"${exe}" -reuse-instance "%pdf" -forward-search "%tex" %line`;
        const copy = button(tr("コピー"), "small", () => {
          navigator.clipboard.writeText(code.textContent ?? "").then(() => toast(tr("コピーしました"), "success"));
        });
        exeBox.append(code, copy);
      });

      return [
        row(tr("逆検索のエディタ"), tr("%f = ファイル、%l = 行"), inverse),
        row(tr("前方検索"), "", exeBox),
        row(
          tr("前方検索の印を残す"),
          "",
          toggle(draft.tex.keepMark, (v) => (draft.tex.keepMark = v)),
        ),
      ];
    },
    perf: () => [
      row(
        tr("描画キャッシュの上限"),
        "",
        number(draft.performance.cacheMB, "MB", 64, 4096, (n) => (draft.performance.cacheMB = n)),
      ),
    ],

    about: () => aboutRows(),
  };

  // ---- shortcuts: every command with its keys; click to record a new one ----

  function shortcutRows(): HTMLElement[] {
    const filter = document.createElement("input");
    filter.className = "field set-filter";
    filter.placeholder = tr("コマンドを検索");
    const list = document.createElement("div");
    list.className = "keys";

    const keysOf = (id: string) => draft.shortcuts[id] ?? defaultKeysOf(id).filter((k) => !takenByOverride(id, k));
    const takenByOverride = (id: string, k: string) =>
      Object.entries(draft.shortcuts).some(([other, ks]) => other !== id && ks.includes(k));

    const renderList = () => {
      const q = filter.value.trim().toLowerCase();
      const cmds = allCommands()
        .filter(
          (c) =>
            !q || c.title.toLowerCase().includes(q) || keysOf(c.id).some((k) => keyText(k).toLowerCase().includes(q)),
        )
        .sort((a, b) => a.title.localeCompare(b.title, lang));
      list.replaceChildren(
        ...cmds.map((c) => {
          const r = document.createElement("div");
          r.className = "key-row";
          const name = document.createElement("span");
          name.textContent = c.title;
          const keys = document.createElement("span");
          keys.className = "key-chips";
          for (const k of keysOf(c.id)) {
            const chip = document.createElement("kbd");
            chip.textContent = keyText(k);
            keys.append(chip);
          }
          const changed = draft.shortcuts[c.id] !== undefined;
          const edit = button(tr("変更|shortcut"), "small", () => record(c.id, edit));
          const reset = button(tr("既定に戻す"), "small", () => {
            delete draft.shortcuts[c.id];
            renderList();
          });
          reset.hidden = !changed;
          if (changed) r.classList.add("changed");
          r.append(name, keys, reset, edit);
          return r;
        }),
      );
    };

    // waits for a key; Esc cancels, Backspace removes the command's keys
    const record = (id: string, btn: HTMLButtonElement) => {
      btn.textContent = tr("キーを押してください…");
      btn.classList.add("recording");
      recording = (e) => {
        const k = keyString(e);
        if (!k) return; // a modifier alone: wait for the rest
        recording = null;
        if (k === "Escape") {
          renderList();
          return;
        }
        if (k === "Backspace") {
          draft.shortcuts[id] = [];
          renderList();
          return;
        }
        // the key moves here from whatever had it
        for (const [other, ks] of Object.entries(draft.shortcuts)) {
          if (other !== id && ks.includes(k)) draft.shortcuts[other] = ks.filter((x) => x !== k);
        }
        const owner = commandForKey(k);
        if (owner && owner.id !== id && !draft.shortcuts[owner.id]) {
          draft.shortcuts[owner.id] = defaultKeysOf(owner.id).filter((x) => x !== k);
          toast(tr("{0} を「{1}」から移しました", keyText(k), owner.title));
        }
        draft.shortcuts[id] = [k];
        renderList();
      };
    };

    filter.addEventListener("input", renderList);
    renderList();
    return [note(tr("「変更」の後にキーを押す。Backspace で解除、Esc でキャンセル")), filter, list];
  }

  // ---- about ----

  function aboutRows(): HTMLElement[] {
    const box = document.createElement("div");
    box.className = "about";
    invoke<{ settings?: string; data?: string; log?: string; version: string }>("app_paths").then((p) => {
      const v = document.createElement("p");
      v.className = "about-version";
      v.textContent = `SugotraPDF ${p.version}`;
      // the GPL's "Appropriate Legal Notices" (section 5d), in English as
      // the license itself is
      const lic = document.createElement("div");
      lic.className = "about-license";
      const notice = document.createElement("p");
      notice.textContent =
        "Copyright © SugotraPDF contributors and the SumatraPDF authors. " +
        "This program comes with ABSOLUTELY NO WARRANTY. It is free software: you can " +
        "redistribute it and/or modify it under the terms of the GNU General Public License " +
        "version 3 (MuPDF: GNU Affero General Public License version 3).";
      const links = document.createElement("div");
      links.className = "about-links";
      links.append(
        button("License", "small", () => openUrl("https://www.gnu.org/licenses/gpl-3.0.html").catch(() => {})),
        button("Source code", "small", () => openUrl("https://github.com/9ontheq/sugotrapdf").catch(() => {})),
      );
      lic.append(notice, links);
      const policyEl = hooks.policyMessage
        ? (() => {
            const m = document.createElement("p");
            m.className = "about-note";
            m.textContent = hooks.policyMessage;
            return m;
          })()
        : null;
      box.replaceChildren(
        v,
        ...(policyEl ? [policyEl] : []),
        row(
          tr("更新を自動で確認"),
          "",
          toggle(draft.updates.auto, (x) => (draft.updates.auto = x)),
        ),
        row(
          tr("更新"),
          "",
          button(tr("今すぐ確認"), "plain", () => checkForUpdate(false)),
        ),
        row(
          tr("詳細設定"),
          "",
          button(tr("設定ファイルを開く"), "plain", () => {
            if (!p.settings) return;
            // the file exists only once something was saved
            saveSettings(settings()).then(() => openPath(p.settings!).catch(() => revealItemInDir(p.settings!)));
          }),
        ),
        row(
          tr("SumatraPDF の設定を読み込む"),
          "",
          button(tr("ファイルを選ぶ"), "plain", async () => {
            const f = await openDialog({ filters: [{ name: tr("SumatraPDF の設定"), extensions: ["txt"] }] });
            if (typeof f !== "string") return;
            const raw = await invoke("sumatra_settings", { path: f }).catch(() => null);
            if (!raw) {
              toast(tr("読み込めませんでした"));
              return;
            }
            const n = await hooks.importSumatra(raw);
            toast(tr("設定と履歴（{0}件）を読み込みました", n), "success");
            close(false);
          }),
        ),
        row(
          tr("ログ"),
          "",
          button(tr("フォルダを開く"), "plain", () => p.log && revealItemInDir(p.log).catch(() => {})),
        ),
        lic,
      );
    });
    return [box];
  }

  renderNav();
  render();
  document.body.append(backdrop);
  root = backdrop;
  save.focus();

  // ---- controls ----

  function papers(): HTMLElement {
    const box = document.createElement("div");
    box.className = "papers";
    const opts: [Reading, string][] = [
      ["normal", tr("通常")],
      ["sepia", tr("セピア")],
      ["night", tr("ナイト")],
    ];
    const draw = () =>
      box.replaceChildren(
        ...opts.map(([v, label]) => {
          const b = document.createElement("button");
          b.className = `paper paper-${v}` + (draft.appearance.reading === v ? " on" : "");
          b.ariaPressed = String(draft.appearance.reading === v);
          const sample = document.createElement("span");
          sample.className = "paper-sample";
          sample.textContent = tr("あ");
          const name = document.createElement("span");
          name.textContent = label;
          b.append(sample, name);
          b.addEventListener("click", () => {
            draft.appearance.reading = v;
            hooks.preview(draft);
            draw();
          });
          return b;
        }),
      );
    draw();
    return box;
  }
}

function row(name: string, help: string, control: HTMLElement): HTMLElement {
  const r = document.createElement("div");
  r.className = "set-row";
  const text = document.createElement("div");
  const n = document.createElement("div");
  n.className = "set-name";
  n.textContent = name;
  const h = document.createElement("div");
  h.className = "set-help caption";
  h.textContent = help;
  text.append(n);
  if (help) text.append(h);
  r.append(text, control);
  return r;
}

function note(text: string): HTMLElement {
  const p = document.createElement("p");
  p.className = "set-note";
  p.textContent = text;
  return p;
}

function button(label: string, kind: "plain" | "primary" | "small", run: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = `btn ${kind}`;
  b.textContent = label;
  b.addEventListener("click", run);
  return b;
}

function toggle(value: boolean, set: (v: boolean) => void): HTMLElement {
  const b = document.createElement("button");
  b.className = "sw" + (value ? "" : " off");
  b.role = "switch";
  b.ariaChecked = String(value);
  b.addEventListener("click", () => {
    value = !value;
    b.classList.toggle("off", !value);
    b.ariaChecked = String(value);
    set(value);
  });
  return b;
}

function segment<T extends string>(opts: [T, string][], value: T, set: (v: T) => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "seg-ctl";
  box.role = "radiogroup";
  const draw = () =>
    box.replaceChildren(
      ...opts.map(([v, label]) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.role = "radio";
        b.ariaChecked = String(v === value);
        b.className = v === value ? "on" : "";
        b.addEventListener("click", () => {
          value = v;
          set(v);
          draw();
        });
        return b;
      }),
    );
  draw();
  return box;
}

// colors with their names; the chosen one ringed in ink
function swatchPick(opts: { name: string; hex: string }[], value: string, set: (v: string) => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "swatch-pick";
  const draw = () =>
    box.replaceChildren(
      ...opts.map((c) => {
        const b = document.createElement("button");
        b.className = "menu-swatch" + (c.hex === value ? " on" : "");
        b.ariaPressed = String(c.hex === value);
        const dot = document.createElement("span");
        dot.className = "dot";
        dot.style.background = c.hex;
        const name = document.createElement("span");
        name.className = "caption";
        name.textContent = c.name;
        b.append(dot, name);
        b.addEventListener("click", () => {
          value = c.hex;
          set(c.hex);
          draw();
        });
        return b;
      }),
    );
  draw();
  return box;
}

function number(value: number, unit: string, min: number, max: number, set: (n: number) => void): HTMLElement {
  const box = document.createElement("label");
  box.className = "num";
  const input = document.createElement("input");
  input.className = "field numeric";
  input.type = "number";
  input.min = String(min);
  input.max = String(max);
  input.value = String(value);
  input.addEventListener("change", () => {
    const n = Math.min(max, Math.max(min, Math.round(Number(input.value) || value)));
    input.value = String(n);
    set(n);
  });
  const u = document.createElement("span");
  u.textContent = unit;
  box.append(input, u);
  return box;
}
