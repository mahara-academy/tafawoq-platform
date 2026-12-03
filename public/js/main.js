document.addEventListener('DOMContentLoaded', () => {
  // scroll reveal
  const io = new IntersectionObserver((entries) => {
    entries.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
  }, { threshold: 0.12 });
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));

  // animated counters
  document.querySelectorAll('[data-count]').forEach(el => {
    const target = Number(el.dataset.count) || 0;
    if (!target) { el.textContent = '0'; return; }
    const obs = new IntersectionObserver((ents) => {
      if (!ents[0].isIntersecting) return;
      obs.disconnect();
      const dur = 1100, t0 = performance.now();
      const step = (t) => {
        const p = Math.min(1, (t - t0) / dur);
        el.textContent = Math.round(target * (1 - Math.pow(1 - p, 3))).toLocaleString('ar-EG');
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }, { threshold: 0.4 });
    obs.observe(el);
  });

  // exam timer
  const timerEl = document.getElementById('exam-timer');
  if (timerEl) {
    let left = Number(timerEl.dataset.minutes) * 60;
    const form = document.getElementById('exam-form');
    const tick = () => {
      const m = Math.floor(left / 60), s = left % 60;
      timerEl.textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
      if (left <= 0) { form.submit(); return; }
      left--; setTimeout(tick, 1000);
    };
    tick();
  }
});
