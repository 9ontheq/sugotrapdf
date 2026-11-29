// Reading aids, each a toggle on the page view:
//   自動スクロール  the page moves on by itself; ↑/↓ change the speed, Esc stops
//   読書バー        a band across the view that follows the pointer, to keep
//                   the eye on one line
//   レーザーポインター  in a presentation, the pointer is a red dot
// While one is on, a small chip at the bottom says so and how to stop it.

import { tr } from "./i18n";
import type { DocView } from "./viewer";

const SPEEDS = [15, 30, 50, 80, 120, 180, 260]; // px per second
let speedIdx = 2;
let scrolling: { view: DocView; raf: number; last: number; carry: number } | null = null;

const chip = document.createElement("div");
chip.className = "aid-chip caption";
chip.hidden = true;
document.getElementById("views")!.append(chip);

function updateChip() {
  const parts: string[] = [];
  if (scrolling) parts.push(tr("自動スクロール {0}/{1}（↑↓ で速さ、Esc で止める）", speedIdx + 1, SPEEDS.length));
  if (barOn) parts.push(tr("読書バー"));
  chip.textContent = parts.join(tr("・"));
  chip.hidden = parts.length === 0;
}

// ---- auto scroll ----

export function autoScrolling() {
  return scrolling !== null;
}

export function toggleAutoScroll(view: DocView) {
  if (scrolling) {
    stopAutoScroll();
    return;
  }
  const s = { view, raf: 0, last: performance.now(), carry: 0 };
  const tick = (now: number) => {
    const dt = Math.min(100, now - s.last);
    s.last = now;
    // sub-pixel steps add up until they make a pixel
    s.carry += (SPEEDS[speedIdx] * dt) / 1000;
    const step = Math.floor(s.carry);
    s.carry -= step;
    const el = view.el;
    if (step > 0) el.scrollTop += step;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) {
      stopAutoScroll();
      return;
    }
    s.raf = requestAnimationFrame(tick);
  };
  s.raf = requestAnimationFrame(tick);
  scrolling = s;
  updateChip();
}

export function stopAutoScroll() {
  if (!scrolling) return;
  cancelAnimationFrame(scrolling.raf);
  scrolling = null;
  updateChip();
}

export function autoScrollSpeed(d: 1 | -1) {
  speedIdx = Math.max(0, Math.min(SPEEDS.length - 1, speedIdx + d));
  updateChip();
}

// ---- reading bar ----

let barOn = false;
const bar = document.createElement("div");
bar.className = "reading-bar";
bar.hidden = true;
document.getElementById("views")!.append(bar);

document.addEventListener("pointermove", (e) => {
  if (!barOn) return;
  const views = document.getElementById("views")!.getBoundingClientRect();
  bar.style.top = `${e.clientY - views.top - bar.offsetHeight / 2}px`;
});

export function toggleReadingBar() {
  barOn = !barOn;
  bar.hidden = !barOn;
  updateChip();
}

export function readingBarOn() {
  return barOn;
}

// ---- laser pointer (presentation) ----

let laser = false;
const dot = document.createElement("div");
dot.className = "laser-dot";
dot.hidden = true;
document.body.append(dot);
document.addEventListener("pointermove", (e) => {
  if (!laser) return;
  dot.style.left = `${e.clientX}px`;
  dot.style.top = `${e.clientY}px`;
});

export function toggleLaser() {
  laser = !laser;
  dot.hidden = !laser;
  document.body.classList.toggle("laser", laser);
  return laser;
}

export function laserOn() {
  return laser;
}
