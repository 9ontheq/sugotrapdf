// The reader's handwritten signature: drawn once on a pad (or taken from an
// image file), kept in the library, and stamped as an image wherever it's
// placed: a click with the 署名 tool, or a click on a signature field.

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

const KEY = "signature"; // PNG as a data URL
const PAD_W = 360;
const PAD_H = 120;
const INK = "#1b1e24";

let cached: string | null | undefined; // undefined: not read yet

export async function getSignature(): Promise<string | null> {
  if (cached === undefined) cached = (await invoke<string | null>("kv_get", { key: KEY }).catch(() => null)) || null;
  return cached ?? null;
}

async function setSignature(dataUrl: string | null) {
  cached = dataUrl || null;
  await invoke("kv_set", { key: KEY, value: dataUrl ?? "" }).catch(() => {});
}

// 書き直す: back to the pad
export function forgetSignature() {
  return setSignature(null);
}

export function signatureBytes(dataUrl: string): number[] {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const out = new Array<number>(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// width / height of the stored image
export function signatureAspect(dataUrl: string): Promise<number> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth / Math.max(1, img.naturalHeight));
    img.onerror = () => resolve(3);
    img.src = dataUrl;
  });
}

// the pad: draw with mouse, pen or finger; "使う" keeps it, cropped to the ink
export function signaturePad(done: () => void): HTMLElement {
  const box = document.createElement("div");
  box.className = "sig-pad";
  const canvas = document.createElement("canvas");
  const dpr = window.devicePixelRatio || 1;
  canvas.width = PAD_W * dpr;
  canvas.height = PAD_H * dpr;
  canvas.style.width = `${PAD_W}px`;
  canvas.style.height = `${PAD_H}px`;
  const g = canvas.getContext("2d")!;
  g.scale(dpr, dpr);
  g.lineCap = "round";
  g.lineJoin = "round";
  g.strokeStyle = INK;
  let drawn = false;
  let last: { x: number; y: number; t: number } | null = null;

  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    last = { x: e.offsetX, y: e.offsetY, t: e.timeStamp };
    g.beginPath();
    g.arc(last.x, last.y, 1.2, 0, Math.PI * 2);
    g.fillStyle = INK;
    g.fill();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!last) return;
    // faster strokes come out thinner, like a pen; pen pressure when there is one
    const d = Math.hypot(e.offsetX - last.x, e.offsetY - last.y);
    const speed = d / Math.max(1, e.timeStamp - last.t);
    const w = e.pointerType === "pen" && e.pressure > 0 ? 1 + e.pressure * 3 : Math.max(1.2, 3.2 - speed * 1.5);
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(last.x, last.y);
    g.lineTo(e.offsetX, e.offsetY);
    g.stroke();
    last = { x: e.offsetX, y: e.offsetY, t: e.timeStamp };
    if (!drawn) {
      drawn = true;
      use.disabled = false;
      hint.hidden = true;
    }
  });
  const end = () => (last = null);
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);

  const hint = document.createElement("span");
  hint.className = "sig-hint caption";
  hint.textContent = tr("ここに署名を書きます");
  const line = document.createElement("span");
  line.className = "sig-line";

  const row = document.createElement("div");
  row.className = "sig-actions";
  const clear = button(tr("消す"), () => {
    g.clearRect(0, 0, PAD_W, PAD_H);
    drawn = false;
    use.disabled = true;
    hint.hidden = false;
  });
  const fromFile = button(tr("画像から…"), async () => {
    const path = await openDialog({
      filters: [{ name: tr("画像"), extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }],
    });
    if (typeof path !== "string") return;
    const bytes = await invoke<number[]>("read_image", { path }).catch(() => null);
    if (!bytes) return;
    const ext = path.split(".").pop()!.toLowerCase();
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
    const url = await new Promise<string>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.readAsDataURL(new Blob([new Uint8Array(bytes)], { type: mime }));
    });
    await setSignature(url);
    done();
  });
  const use = button(tr("この署名を使う"), async () => {
    const url = cropToInk(canvas);
    if (!url) return;
    await setSignature(url);
    done();
  });
  use.classList.add("primary");
  use.disabled = true;
  const note = document.createElement("span");
  note.className = "sig-note caption";
  row.append(note, clear, fromFile, use);
  const surface = document.createElement("div");
  surface.className = "sig-surface";
  surface.append(canvas, line, hint);
  box.append(surface, row);
  return box;
}

function button(label: string, run: () => void) {
  const b = document.createElement("button");
  b.className = "btn plain";
  b.textContent = label;
  b.addEventListener("click", run);
  return b;
}

// the drawn part only, with a little margin, as PNG
function cropToInk(c: HTMLCanvasElement): string | null {
  const g = c.getContext("2d")!;
  const { width: w, height: h } = c;
  const px = g.getImageData(0, 0, w, h).data;
  let x0 = w,
    y0 = h,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (px[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const m = 6;
  x0 = Math.max(0, x0 - m);
  y0 = Math.max(0, y0 - m);
  x1 = Math.min(w - 1, x1 + m);
  y1 = Math.min(h - 1, y1 + m);
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext("2d")!.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}
