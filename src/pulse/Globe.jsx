import { useEffect, useRef } from 'react';
import { LAND_B64, LAND_H, LAND_W } from './landMask.js';

const RAD = Math.PI / 180;

let DOTS = null;
/** Equal-area dot grid over land, as [lat, lng] in radians. Built once. */
function landDots(step = 1.5) {
  if (DOTS) return DOTS;
  const bin = atob(LAND_B64);
  const land = (lat, lng) => {
    const r = Math.min(LAND_H - 1, Math.max(0, Math.floor(90 - lat)));
    const c = Math.min(LAND_W - 1, Math.max(0, Math.floor(lng + 180)));
    const i = r * LAND_W + c;
    return (bin.charCodeAt(i >> 3) >> (i & 7)) & 1;
  };
  const out = [];
  for (let lat = -84; lat <= 84; lat += step) {
    const n = Math.max(1, Math.round((360 * Math.cos(lat * RAD)) / step));
    for (let k = 0; k < n; k++) {
      const lng = -180 + (360 * k) / n;
      if (land(lat, lng)) out.push([lat * RAD, lng * RAD]);
    }
  }
  DOTS = out;
  return out;
}

const wrap = (a) => ((((a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;

/**
 * Dotted, slowly spinning globe. `points` = [[lat, lng, amount]] (degrees) for the window;
 * `ping` = { lat, lng, label, key } for the newest order: the globe turns to it and it pulses.
 */
export function Globe({ points = [], ping = null, accent = '#ffc23d' }) {
  const canvas = useRef(null);
  const data = useRef({ points, ping });
  data.current.points = points;
  const view = useRef({ lng: -20 * RAD, lat: 22 * RAD, target: null, hold: 0, drag: null });
  const pings = useRef([]);

  useEffect(() => {
    if (!ping || ping.lat == null || ping.lng == null) return;
    pings.current.push({ ...ping, born: performance.now() });
    pings.current = pings.current.slice(-8);
    view.current.target = { lng: ping.lng * RAD, lat: Math.max(-25, Math.min(45, ping.lat)) * RAD };
  }, [ping?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const c = canvas.current;
    const g = c.getContext('2d');
    const dots = landDots();
    let raf = 0;
    let last = performance.now();
    const fit = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      c.width = Math.max(1, Math.floor(c.clientWidth * dpr));
      c.height = Math.max(1, Math.floor(c.clientHeight * dpr));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(c);

    function draw(now) {
      const dt = Math.min(64, now - last);
      last = now;
      const v = view.current;
      if (v.drag) {
        /* user is dragging */
      } else if (v.target) {
        const dl = wrap(v.target.lng - v.lng);
        const dp = v.target.lat - v.lat;
        v.lng += dl * Math.min(1, dt / 420);
        v.lat += dp * Math.min(1, dt / 420);
        if (Math.abs(dl) < 0.002 && Math.abs(dp) < 0.002) { v.target = null; v.hold = now + 4000; }
      } else if (now > v.hold) {
        v.lng += dt * 0.000045; // slow spin eastward view
      }

      const w = c.width;
      const h = c.height;
      const R = Math.min(w, h) * 0.46;
      const cx = w / 2;
      const cy = h / 2;
      g.clearRect(0, 0, w, h);

      // Sphere body + rim glow.
      const body = g.createRadialGradient(cx - R * 0.3, cy - R * 0.35, R * 0.1, cx, cy, R);
      body.addColorStop(0, 'rgba(40,36,28,0.55)');
      body.addColorStop(1, 'rgba(8,8,10,0.9)');
      g.fillStyle = body;
      g.beginPath();
      g.arc(cx, cy, R, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = 'rgba(255,200,90,0.16)';
      g.lineWidth = Math.max(1, R / 260);
      g.stroke();

      const sin0 = Math.sin(v.lat);
      const cos0 = Math.cos(v.lat);
      const project = (lat, lng) => {
        const cl = Math.cos(lat);
        const d = lng - v.lng;
        const z = sin0 * Math.sin(lat) + cos0 * cl * Math.cos(d);
        if (z <= 0) return null;
        return [cx + R * cl * Math.sin(d), cy - R * (cos0 * Math.sin(lat) - sin0 * cl * Math.cos(d)), z];
      };

      // Land dots, bucketed by depth so we only change fill style 4 times.
      const size = Math.max(1, R / 210);
      const buckets = [[], [], [], []];
      for (const [lat, lng] of dots) {
        const p = project(lat, lng);
        if (p) buckets[Math.min(3, Math.floor(p[2] * 4))].push(p);
      }
      buckets.forEach((list, i) => {
        g.fillStyle = `rgba(214,182,110,${0.14 + i * 0.13})`;
        for (const [x, y, z] of list) {
          const s = size * (0.6 + z * 0.5);
          g.fillRect(x - s / 2, y - s / 2, s, s);
        }
      });

      // Order glows.
      g.globalCompositeOperation = 'lighter';
      const pts = data.current.points || [];
      const maxAmt = pts.reduce((m, p) => Math.max(m, p[2] || 0), 1);
      for (const [lat, lng, amt] of pts) {
        const p = project(lat * RAD, lng * RAD);
        if (!p) continue;
        const r = size * (2.2 + 3.5 * Math.sqrt((amt || 0) / maxAmt)) * (0.5 + p[2] * 0.5);
        const glow = g.createRadialGradient(p[0], p[1], 0, p[0], p[1], r * 3);
        glow.addColorStop(0, 'rgba(255,214,120,0.9)');
        glow.addColorStop(0.3, 'rgba(255,180,50,0.35)');
        glow.addColorStop(1, 'rgba(255,160,0,0)');
        g.fillStyle = glow;
        g.beginPath();
        g.arc(p[0], p[1], r * 3, 0, Math.PI * 2);
        g.fill();
      }

      // Pings for new orders: expanding rings + amount label.
      pings.current = pings.current.filter((pg) => now - pg.born < 9000);
      for (const pg of pings.current) {
        const p = project(pg.lat * RAD, pg.lng * RAD);
        if (!p) continue;
        const age = (now - pg.born) / 1000;
        for (let k = 0; k < 3; k++) {
          const t = (age + k * 0.6) % 1.8 / 1.8;
          g.strokeStyle = `rgba(255,200,80,${(1 - t) * 0.8})`;
          g.lineWidth = Math.max(1, R / 200);
          g.beginPath();
          g.arc(p[0], p[1], size * 3 + t * R * 0.12, 0, Math.PI * 2);
          g.stroke();
        }
        g.fillStyle = '#fff3d1';
        g.beginPath();
        g.arc(p[0], p[1], size * 2.4, 0, Math.PI * 2);
        g.fill();
        if (pg.label && age < 6) {
          g.globalCompositeOperation = 'source-over';
          g.globalAlpha = Math.min(1, (6 - age) / 1.5);
          g.font = `600 ${Math.round(R / 15)}px -apple-system, BlinkMacSystemFont, "SF Pro Display", Inter, sans-serif`;
          g.textAlign = 'center';
          g.fillStyle = accent;
          g.fillText(pg.label, p[0], p[1] - size * 6 - age * 4);
          g.globalAlpha = 1;
          g.globalCompositeOperation = 'lighter';
        }
      }
      g.globalCompositeOperation = 'source-over';
      raf = requestAnimationFrame(draw);
    }
    raf = requestAnimationFrame(draw);

    // Drag to spin.
    const down = (e) => {
      view.current.drag = { x: e.clientX, y: e.clientY, lng: view.current.lng, lat: view.current.lat };
      view.current.target = null;
      c.setPointerCapture?.(e.pointerId);
    };
    const move = (e) => {
      const d = view.current.drag;
      if (!d) return;
      const k = 0.006;
      view.current.lng = d.lng - (e.clientX - d.x) * k;
      view.current.lat = Math.max(-1.2, Math.min(1.2, d.lat + (e.clientY - d.y) * k));
    };
    const up = () => { view.current.drag = null; view.current.hold = performance.now() + 3000; };
    c.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      c.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [accent]);

  return <canvas ref={canvas} className="pl-globe" aria-label="Globe of where orders come from" />;
}
