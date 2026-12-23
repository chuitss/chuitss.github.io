import { useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { HubSignalField } from './HubSignalField';

function readMotionPreference(): boolean {
  try { return localStorage.getItem('chuits_hub_motion') === 'paused'; } catch { return false; }
}

export function HubMark({ className = '' }: { className?: string }) {
  return <svg className={className} viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <path d="M6 22 16 6l10 16M6 22h20" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
    <path d="M16 6v16" stroke="currentColor" strokeWidth="1.3" strokeDasharray="2.3 2.3" opacity=".55"/>
    <circle cx="6" cy="22" r="3" fill="currentColor"/><circle cx="16" cy="6" r="3" fill="currentColor"/><circle cx="26" cy="22" r="3" fill="currentColor"/>
  </svg>;
}

export function HubHero() {
  const [paused, setPaused] = useState(readMotionPreference);
  function toggleMotion() {
    const next = !paused;
    setPaused(next);
    try { localStorage.setItem('chuits_hub_motion', next ? 'paused' : 'active'); } catch { /* decorative only */ }
  }
  return (
    <section className="hub-hero" aria-labelledby="hub-hero-title">
      <HubSignalField paused={paused} />
      <div className="hub-hero-content">
        <h1 id="hub-hero-title">chuits hub</h1>
      </div>
      <button type="button" onClick={toggleMotion} aria-pressed={paused} className="hub-motion-button" aria-label={paused ? 'Запустить анимацию фона' : 'Приостановить анимацию фона'} title={paused ? 'Запустить анимацию' : 'Приостановить анимацию'}>{paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}</button>
    </section>
  );
}
