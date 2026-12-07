import { Pause, Play, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { DeviceManager } from "../hw/device";
import { useI18n } from "../i18n";
import { useDevice } from "../hw/useDevice";

const COLORS = ["#2f6fde", "#e0663a", "#2c8a4b", "#b0408f", "#c48a10", "#16a3b8", "#6b5bd6", "#7a7a7a"];

export function PlotTab({ hw }: { hw: DeviceManager }) {
  const { t } = useI18n();
  const dm = useDevice(hw);
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<number[][]>([]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const points = paused ? frozen : (dm.plot.points ?? []);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    c.width = w * dpr;
    c.height = h * dpr;
    const g = c.getContext("2d")!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    if (!points.length) return;
    const series = Math.max(...points.map((p) => p.length));
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) for (const v of p) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
    if (lo === hi) (lo -= 1), (hi += 1);
    const pad = 28;
    const x = (i: number) => pad + (i / Math.max(1, points.length - 1)) * (w - pad - 8);
    const y = (v: number) => 8 + (1 - (v - lo) / (hi - lo)) * (h - 24);
    const muted = getComputedStyle(c).color;
    g.fillStyle = muted;
    g.font = "11px system-ui";
    g.fillText(hi.toPrecision(4), 2, 14);
    g.fillText(lo.toPrecision(4), 2, h - 18);
    g.strokeStyle = muted;
    g.globalAlpha = 0.3;
    g.beginPath();
    g.moveTo(pad, y(lo));
    g.lineTo(w - 8, y(lo));
    g.stroke();
    g.globalAlpha = 1;
    for (let s = 0; s < series; s++) {
      g.strokeStyle = COLORS[s % COLORS.length];
      g.lineWidth = 1.5;
      g.beginPath();
      let started = false;
      points.forEach((p, i) => {
        if (s >= p.length) return;
        if (!started) g.moveTo(x(i), y(p[s]));
        else g.lineTo(x(i), y(p[s]));
        started = true;
      });
      g.stroke();
    }
  });

  const series = points.length ? Math.max(...points.map((p) => p.length)) : 0;
  return (
    <div className="tab-page plot">
      <div className="button-row">
        <button
          className="btn"
          onClick={() => {
            if (!paused) setFrozen(dm.plot.points.map((p) => [...p]));
            setPaused(!paused);
          }}
        >
          {paused ? <Play size={14} /> : <Pause size={14} />} {paused ? t("plot.resume") : t("plot.pause")}
        </button>
        <button
          className="btn"
          onClick={() => {
            dm.plot.clear();
            setFrozen([]);
          }}
        >
          <Trash2 size={14} /> {t("plot.clear")}
        </button>
        <span className="legend">
          {Array.from({ length: series }, (_, i) => (
            <span key={i} style={{ color: COLORS[i % COLORS.length] }}>
              ● {i + 1}
            </span>
          ))}
        </span>
      </div>
      {points.length === 0 && <p className="muted">{t("plot.empty")}</p>}
      <canvas ref={canvas} className="plot-canvas" />
    </div>
  );
}
