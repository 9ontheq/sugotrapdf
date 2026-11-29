// Digital signatures with a certificate: from Windows' certificate store or a
// .pfx / .p12 file. The dialog collects the certificate, the optional reason
// and place, where the signature goes and where the signed file is saved.
// A new signature is placed by dragging its box afterwards (the certsign
// tool); signing completes when the file is saved.
// Also: the document's signatures and whether they hold.

import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { input, row, seg } from "./exportDialog";
import { tr } from "./i18n";
import { getSignature, signatureBytes } from "./signature";

export interface SigInfo {
  page: number; // 0: not on a page
  r: [number, number, number, number] | null;
  signer: string;
  verdict: "qualified" | "valid" | "unknown" | "invalid";
  ts: boolean; // a document timestamp
  status: string;
  details: string;
}

export const signatures = (id: number) =>
  invoke<string>("signatures", { id })
    .then((j) => JSON.parse(j) as SigInfo[])
    .catch(() => [] as SigInfo[]);

// one line for the toolbar badge and the 情報 panel
export function sigSummary(sigs: SigInfo[]): { text: string; level: "ok" | "warn" | "bad" } | null {
  const real = sigs.filter((s) => !s.ts);
  if (real.length === 0) return null;
  if (real.some((s) => s.verdict === "invalid")) return { text: tr("署名が無効"), level: "bad" };
  if (real.some((s) => s.verdict === "unknown")) return { text: tr("署名を確認できません"), level: "warn" };
  return { text: real.length === 1 ? tr("署名済み") : tr("署名済み（{0}）", real.length), level: "ok" };
}

export const VERDICT_NAMES: Record<SigInfo["verdict"], string> = {
  qualified: tr("有効（適格）"),
  valid: tr("有効"),
  unknown: tr("確認できません"),
  invalid: tr("無効"),
};

export interface SignPlan {
  args: {
    thumbprint?: string;
    pfx?: string;
    password?: string;
    reason?: string;
    location?: string;
    image?: string;
  };
  field: string | null; // null: drag a new box
  dest: string; // where the signed file is saved
}

interface Cert {
  id: string;
  label: string;
  name?: string;
  expires?: string;
}

function formatCertLabel(c: Cert): string {
  const name = c.name !== undefined ? c.name || tr("（名前なし）") : c.label;
  return c.expires ? tr("{0}（有効期限 {1}）", name, c.expires) : name;
}

const FILE = "__file__";
const NEW = "__new__";
let dialogOpen = false;

export async function askCertSign(id: number, path: string): Promise<SignPlan | null> {
  if (dialogOpen) return null;
  dialogOpen = true;
  let certs: Cert[];
  let fields: { name: string; page: number }[];
  let handwritten: string | null;
  try {
    [certs, fields, handwritten] = await Promise.all([
      invoke<string>("sign_certs")
        .then((j) => JSON.parse(j) as Cert[])
        .catch(() => [] as Cert[]),
      invoke<string>("unsigned_fields", { id })
        .then((j) => JSON.parse(j) as { name: string; page: number }[])
        .catch(() => []),
      getSignature(),
    ]);
  } catch {
    dialogOpen = false;
    return null;
  }

  const o = {
    cert: certs[0]?.id ?? FILE,
    pfx: "",
    password: "",
    reason: "",
    location: "",
    where: fields[0]?.name ?? NEW,
    withImage: !!handwritten,
    save: "same",
  };

  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dlg-backdrop";
    const box = document.createElement("div");
    box.className = "dlg ask cert-sign";
    box.role = "dialog";
    box.ariaModal = "true";
    const h = document.createElement("h2");
    h.className = "subtitle";
    h.textContent = tr("電子署名");
    const body = document.createElement("div");
    const buttons = document.createElement("div");
    buttons.className = "ask-buttons";
    const cancel = document.createElement("button");
    cancel.className = "btn plain";
    cancel.textContent = tr("キャンセル");
    cancel.addEventListener("click", () => done(null));
    const ok = document.createElement("button");
    ok.className = "btn primary";
    ok.addEventListener("click", () => finish());
    buttons.append(cancel, ok);
    box.append(h, body, buttons);
    backdrop.append(box);
    document.body.append(backdrop);

    function select(opts: [string, string][], value: string, set: (v: string) => void) {
      const s = document.createElement("select");
      s.className = "field set-input";
      for (const [v, label] of opts) s.append(new Option(label, v, false, v === value));
      s.addEventListener("change", () => {
        set(s.value);
        render();
      });
      return s;
    }

    function render() {
      const rows: HTMLElement[] = [];
      const certOpts: [string, string][] = [
        ...certs.map((c): [string, string] => [c.id, formatCertLabel(c)]),
        [FILE, tr("ファイル（.pfx / .p12）")],
      ];
      rows.push(
        row(
          tr("証明書"),
          "",
          select(certOpts, o.cert, (v) => (o.cert = v)),
        ),
      );
      if (o.cert === FILE) {
        const pick = document.createElement("button");
        pick.className = "btn plain";
        pick.textContent = o.pfx ? o.pfx.split(/[\\/]/).pop()! : tr("ファイルを選ぶ");
        pick.addEventListener("click", async () => {
          const f = await openDialog({ filters: [{ name: tr("証明書"), extensions: ["pfx", "p12"] }] });
          if (typeof f === "string") {
            o.pfx = f;
            render();
          }
        });
        rows.push(row(tr("証明書ファイル"), "", pick));
        rows.push(
          row(
            tr("パスワード"),
            "",
            input("password", o.password, (v) => (o.password = v)),
          ),
        );
      }
      rows.push(
        row(
          tr("理由"),
          tr("任意"),
          input("text", o.reason, (v) => (o.reason = v)),
        ),
      );
      rows.push(
        row(
          tr("場所"),
          tr("任意"),
          input("text", o.location, (v) => (o.location = v)),
        ),
      );
      const whereOpts: [string, string][] = [
        ...fields.map((f): [string, string] => [f.name, tr("署名欄「{0}」（{1} ページ）", f.name, f.page)]),
        [NEW, tr("ドラッグで配置")],
      ];
      rows.push(
        row(
          tr("署名する場所"),
          "",
          select(whereOpts, o.where, (v) => (o.where = v)),
        ),
      );
      if (handwritten) {
        rows.push(
          row(
            tr("手書きの署名を入れる"),
            "",
            seg(
              [
                ["yes", tr("入れる")],
                ["no", tr("入れない")],
              ],
              o.withImage ? "yes" : "no",
              (v) => (o.withImage = v === "yes"),
            ),
          ),
        );
      }
      rows.push(
        row(
          tr("保存先"),
          "",
          seg(
            [
              ["same", tr("上書き")],
              ["new", tr("別のファイル")],
            ],
            o.save,
            (v) => (o.save = v),
          ),
        ),
      );
      body.replaceChildren(...rows);
      ok.textContent = o.where === NEW ? tr("配置へ") : tr("署名|action");
      ok.disabled = o.cert === FILE && !o.pfx;
    }

    async function finish() {
      if (ok.disabled) return;
      let dest = path;
      if (o.save === "new") {
        const picked = await saveDialog({
          defaultPath: path.replace(/(\.pdf)?$/i, tr("（署名済み）") + ".pdf"),
          filters: [{ name: "PDF", extensions: ["pdf"] }],
        });
        if (!picked) return;
        dest = picked;
      }
      let image: string | undefined;
      if (o.withImage && handwritten) {
        image = await invoke<string>("temp_path", { name: "sugotra-signature.png" });
        await invoke("write_bytes", { path: image, bytes: signatureBytes(handwritten) }).catch(
          () => (image = undefined),
        );
      }
      const file = o.cert === FILE;
      done({
        args: {
          thumbprint: file ? undefined : o.cert,
          pfx: file ? o.pfx : undefined,
          password: file ? o.password : undefined,
          reason: o.reason.trim() || undefined,
          location: o.location.trim() || undefined,
          image,
        },
        field: o.where === NEW ? null : o.where,
        dest,
      });
    }

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        done(null);
      }
      e.stopPropagation();
    }
    document.addEventListener("keydown", onKey, true);

    function done(v: SignPlan | null) {
      dialogOpen = false;
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(v);
    }

    render();
  });
}

export function cleanupSignPlan(plan: SignPlan | null) {
  if (plan?.args.image) {
    invoke("remove_temp_file", { path: plan.args.image }).catch(() => {});
  }
}

export function signErrorMessage(e: unknown): string {
  const s = String(e);
  if (s.includes("sign:bad_password")) return tr("証明書のパスワードが違います");
  if (s.includes("sign:no_store")) return tr("システムの証明書ストアを利用できません");
  if (s.includes("sign:field_missing")) return tr("指定した署名欄が見つかりません");
  if (s.includes("sign:bad_image")) return tr("署名画像を読み込めませんでした");
  if (s.includes("sign:unsupported")) return tr("電子署名を使えません");
  if (s.includes("sign:no_private_key")) return tr("証明書ファイルに秘密鍵が含まれていません");
  return tr("署名できませんでした");
}

// signs (a field, or a new box on page at rect); the caller saves to plan.dest
export async function signWith(
  id: number,
  plan: SignPlan,
  page: number,
  rect: [number, number, number, number] | null,
): Promise<void> {
  try {
    await invoke("sign_doc", { id, args: { ...plan.args, field: plan.field ?? undefined, page, rect } });
  } finally {
    cleanupSignPlan(plan);
  }
}
