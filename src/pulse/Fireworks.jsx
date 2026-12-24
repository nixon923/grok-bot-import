import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

const COLORS = ['#ffc83d', '#ffe08a', '#ff9f1c', '#ffffff', '#ff6b6b', '#7ddea8', '#5ce1ff'];

/** Full-screen canvas fireworks. `ref.current.launch(bursts)` fires a show. */
export const Fireworks = forwardRef(function Fireworks(_props, ref) {
  const canvas = useRef(null);
  const parts = useRef([]);
  const rockets = useRef([]);
  const raf = useRef(0);

  function frame() {
    const c = canvas.current;
    if (!c) return;
    const g = c.getContext('2d');
    const w = c.width;
    const h = c.height;
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = 'rgba(0,0,0,0.22)';
    g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = 'lighter';
    const dpr = window.devicePixelRatio || 1;

    for (const r of rockets.current) {
      r.vy += 0.045 * dpr;
      r.x += r.vx;
      r.y += r.vy;
      g.fillStyle = '#ffe08a';
      g.beginPath();
      g.arc(r.x, r.y, 1.8 * dpr, 0, Math.PI * 2);
      g.fill();
      if (r.vy >= -0.4 * dpr || r.y <= r.ty) {
        r.dead = true;
        burst(r.x, r.y, r.color);
      }
    }
    rockets.current = rockets.current.filter((r) => !r.dead);

    for (const p of parts.current) {
      p.vx *= 0.985;
      p.vy = p.vy * 0.985 + 0.035 * dpr;
      p.x += p.vx;
      p.y += p.vy;
      p.life -= p.decay;
      g.globalAlpha = Math.max(0, p.life);
      g.fillStyle = p.color;
      g.beginPath();
      g.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      g.fill();
    }
    g.globalAlpha = 1;
    parts.current = parts.current.filter((p) => p.life > 0);

    if (parts.current.length || rockets.current.length) raf.current = requestAnimationFrame(frame);
    else {
      g.clearRect(0, 0, w, h);
      raf.current = 0;
    }
  }

  function burst(x, y, color) {
    const dpr = window.devicePixelRatio || 1;
    const n = 70 + Math.floor(Math.random() * 50);
    const speed = (2.2 + Math.random() * 2.2) * dpr;
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n + Math.random() * 0.2;
      const s = speed * (0.55 + Math.random() * 0.45);
      parts.current.push({
        x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s,
        life: 1, decay: 0.009 + Math.random() * 0.012,
        size: (1 + Math.random() * 1.6) * dpr,
        color: Math.random() < 0.2 ? '#ffffff' : color,
      });
    }
  }

  function start() {
    if (!raf.current) raf.current = requestAnimationFrame(frame);
  }

  useImperativeHandle(ref, () => ({
    launch(count = 6) {
      const c = canvas.current;
      if (!c) return;
      const dpr = window.devicePixelRatio || 1;
      for (let i = 0; i < count; i++) {
        setTimeout(() => {
          const x = c.width * (0.15 + Math.random() * 0.7);
          rockets.current.push({
            x, y: c.height, vx: (Math.random() - 0.5) * 1.5 * dpr, vy: -(9 + Math.random() * 4) * dpr,
            ty: c.height * (0.15 + Math.random() * 0.3), color: COLORS[Math.floor(Math.random() * COLORS.length)],
          });
          start();
        }, i * 280 + Math.random() * 200);
      }
    },
  }), []);

  useEffect(() => {
    const c = canvas.current;
    const fit = () => {
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.floor(c.clientWidth * dpr);
      c.height = Math.floor(c.clientHeight * dpr);
    };
    fit();
    window.addEventListener('resize', fit);
    return () => {
      window.removeEventListener('resize', fit);
      cancelAnimationFrame(raf.current);
    };
  }, []);

  return <canvas ref={canvas} className="pl-fireworks" aria-hidden="true" />;
});
