/**
 * Arrow keys in any group of choices (role="radiogroup"), as the browser does for its own radio
 * buttons: the next or previous one takes the focus and is picked, going round at the ends.
 */
const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

document.addEventListener('keydown', (e) => {
  const step = STEP[e.key];
  if (!step || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || !(e.target instanceof HTMLElement) || e.target.role !== 'radio') return;
  const group = e.target.closest('[role="radiogroup"]');
  if (!group) return;
  const choices = [...group.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)')];
  const next = choices[(choices.indexOf(e.target) + step + choices.length) % choices.length];
  if (!next || next === e.target) return;
  e.preventDefault();
  next.focus();
  next.click();
});
