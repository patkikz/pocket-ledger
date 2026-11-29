/**
 * Attaches horizontal swipe-left-to-reveal-action gesture handling to a list container.
 * Yields to vertical scrolling and opens/closes `.swipe-row` elements smoothly.
 */
export function attachSwipeLeft(containerEl, {
  rowSelector = '.swipe-row',
  fgSelector = '.swipe-card-fg',
  actionWidth = 76,
} = {}) {
  if (!containerEl) return;

  let swipeState = null;

  containerEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const row = e.target.closest(rowSelector);
    if (!row || e.target.closest('.swipe-delete-action') || e.target.closest('[data-move-cat]')) return;
    const fg = row.querySelector(fgSelector);
    if (!fg) return;
    const touch = e.touches[0];
    swipeState = {
      row,
      fg,
      startX: touch.clientX,
      startY: touch.clientY,
      baseOffset: row.classList.contains('is-open') ? -actionWidth : 0,
      currentX: row.classList.contains('is-open') ? -actionWidth : 0,
      active: false,
      aborted: false,
    };
  }, { passive: true });

  containerEl.addEventListener('touchmove', (e) => {
    if (!swipeState || swipeState.aborted || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const dx = touch.clientX - swipeState.startX;
    const dy = touch.clientY - swipeState.startY;
    if (!swipeState.active) {
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
        swipeState.aborted = true;
        return;
      }
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        swipeState.active = true;
        swipeState.fg.classList.add('dragging');
      } else {
        return;
      }
    }
    const nextX = Math.max(-(actionWidth + 12), Math.min(0, swipeState.baseOffset + dx));
    swipeState.currentX = nextX;
    swipeState.row.classList.toggle('is-swiping', nextX < -4);
    swipeState.fg.style.transform = `translateX(${nextX}px)`;
  }, { passive: true });

  function finishSwipe() {
    if (!swipeState) return;
    const { row, fg, active, currentX } = swipeState;
    swipeState = null;
    if (!active) return;

    containerEl.dataset.swipeSuppress = '1';
    setTimeout(() => {
      delete containerEl.dataset.swipeSuppress;
    }, 250);

    row.classList.remove('is-swiping');
    fg.classList.remove('dragging');
    fg.style.transform = '';

    const shouldOpen = currentX <= -36;
    containerEl.querySelectorAll(`${rowSelector}.is-open`).forEach((other) => {
      if (other !== row) other.classList.remove('is-open');
    });
    row.classList.toggle('is-open', shouldOpen);
  }

  containerEl.addEventListener('touchend', finishSwipe, { passive: true });
  containerEl.addEventListener('touchcancel', finishSwipe, { passive: true });
}
