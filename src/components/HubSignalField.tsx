import { useEffect, useRef } from 'react';
import { makeSignalParticles, stepSignalParticles, type SignalParticle } from '../utils/signalField';

const PALETTE = ['131, 173, 235', '139, 211, 221', '235, 183, 115', '172, 190, 202'];
const OPACITY = [0.11, 0.26, 0.43, 0.60, 0.78];
const STYLE_COUNT = PALETTE.length * OPACITY.length;
const STYLES = PALETTE.flatMap(color => OPACITY.map(alpha => `rgba(${color},${alpha})`));

export function HubSignalField({ paused }: { paused: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fieldRef = useRef({ width: 0, height: 0, elapsed: 0, particles: [] as SignalParticle[] });
  const pointerRef = useRef({ x: 0, y: 0, targetX: 0, targetY: 0, active: false, strength: 0 });

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const ctx = canvas?.getContext('2d', { alpha: true });
    if (!canvas || !host || !ctx) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const pointer = pointerRef.current;
    const field = fieldRef.current;
    let width = field.width, height = field.height, scale = 1, last = 0, frame = 0;
    let visible = true;
    // One retained coordinate buffer and one write head per color/opacity bucket.
    // Stroke each bucket once (at most twenty draw calls), not each particle.
    let buckets: Float32Array[] = [];
    const counts = new Int32Array(STYLE_COUNT);

    function draw() {
      if (!ctx || !width || !height || !buckets.length) return;
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.clearRect(0, 0, width, height);
      counts.fill(0);
      ctx.lineWidth = 1.35;
      ctx.lineCap = 'round';
      for (const p of field.particles) {
        if (p.x < -5 || p.x > width + 5 || p.y < -5 || p.y > height + 5) continue;
        const edge = Math.abs(p.x / width - 0.5) * 2;
        const vertical = Math.abs(p.y / height - 0.48) * 2;
        // Near text, stay quieter; towards the edges show real bright moving marks.
        const quiet = 0.30 + 0.70 * Math.min(1, Math.max(edge * 1.1, vertical * 1.12));
        const alpha = p.brightness * quiet;
        const slot = p.color * OPACITY.length + Math.max(0, Math.min(OPACITY.length - 1, Math.round(alpha * 4)));
        const len = Math.hypot(p.vx, p.vy);
        const d = p.size * (p.color === 2 ? 1.16 : 1);
        const vx = len > 0.01 ? p.vx / len * d : d;
        const vy = len > 0.01 ? p.vy / len * d : 0;
        const b = buckets[slot], k = counts[slot];
        b[k] = p.x - vx * 0.45; b[k + 1] = p.y - vy * 0.45;
        b[k + 2] = p.x + vx * 0.55; b[k + 3] = p.y + vy * 0.55;
        counts[slot] += 4;
      }
      for (let slot = 0; slot < STYLE_COUNT; slot++) {
        if (!counts[slot]) continue;
        const values = buckets[slot];
        ctx.strokeStyle = STYLES[slot];
        ctx.beginPath();
        for (let i = 0; i < counts[slot]; i += 4) {
          ctx.moveTo(values[i], values[i + 1]); ctx.lineTo(values[i + 2], values[i + 3]);
        }
        ctx.stroke();
      }
    }
    function shouldRun() { return !paused && !reduce.matches && visible && !document.hidden; }
    function schedule() { if (!frame && shouldRun()) frame = requestAnimationFrame(tick); }
    function stop() { if (frame) cancelAnimationFrame(frame); frame = 0; last = 0; }
    function tick(now: number) {
      frame = 0;
      if (!shouldRun()) { last = 0; return; }
      // Every display refresh is a frame. Movement depends on elapsed seconds,
      // not on the display refresh rate. Cap long stalls to avoid large jumps.
      const dt = last ? Math.min((now - last) / 1000, 0.05) : 0;
      last = now;
      if (dt > 0) {
        field.elapsed += dt;
        const follow = 1 - Math.exp(-18 * dt);
        pointer.x += (pointer.targetX - pointer.x) * follow;
        pointer.y += (pointer.targetY - pointer.y) * follow;
        pointer.strength += ((pointer.active ? 1 : 0) - pointer.strength) * (1 - Math.exp(-12 * dt));
        stepSignalParticles(field.particles, width, height, field.elapsed, dt, pointer);
      }
      draw();
      schedule();
    }
    function resize() {
      const rect = host!.getBoundingClientRect();
      width = rect.width; height = rect.height;
      if (width <= 0 || height <= 0) return;
      scale = Math.min(width < 600 ? 1 : 1.25, window.devicePixelRatio || 1);
      const pixelWidth = Math.round(width * scale), pixelHeight = Math.round(height * scale);
      if (canvas!.width !== pixelWidth) canvas!.width = pixelWidth;
      if (canvas!.height !== pixelHeight) canvas!.height = pixelHeight;
      if (!field.particles.length || field.width !== width || field.height !== height) {
        const count = Math.min(width < 600 ? 235 : 580, Math.max(120, Math.round(width * height / 1120)));
        field.particles = makeSignalParticles(count, width, height);
        field.width = width; field.height = height;
      }
      if (!buckets.length || buckets[0].length !== field.particles.length * 4) {
        buckets = Array.from({ length: STYLE_COUNT }, () => new Float32Array(field.particles.length * 4));
      }
      draw(); schedule();
    }
    function onPointer(e: PointerEvent) {
      if (e.pointerType === 'touch' || reduce.matches || paused) return;
      const rect = host!.getBoundingClientRect();
      pointer.targetX = e.clientX - rect.left;
      pointer.targetY = e.clientY - rect.top;
      if (!pointer.active && pointer.strength < 0.02) { pointer.x = pointer.targetX; pointer.y = pointer.targetY; }
      pointer.active = true;
    }
    function onLeave() { pointer.active = false; }
    function onVisibility() { if (document.hidden) stop(); else schedule(); }
    function onMotionChange() {
      if (reduce.matches) stop();
      pointer.active = false; pointer.strength = 0;
      draw(); schedule();
    }
    const observer = new ResizeObserver(resize);
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (!visible) stop(); else schedule();
    });
    observer.observe(host);
    intersection.observe(host);
    host.addEventListener('pointermove', onPointer, { passive: true });
    host.addEventListener('pointerleave', onLeave);
    document.addEventListener('visibilitychange', onVisibility);
    reduce.addEventListener('change', onMotionChange);
    resize();
    return () => {
      stop(); pointer.active = false;
      observer.disconnect(); intersection.disconnect();
      host.removeEventListener('pointermove', onPointer);
      host.removeEventListener('pointerleave', onLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      reduce.removeEventListener('change', onMotionChange);
    };
  }, [paused]);

  return <canvas ref={canvasRef} className="hub-signal-field" aria-hidden="true" data-testid="hub-signal-field" />;
}
