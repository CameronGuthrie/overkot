'use strict';

const focusInstruction = 'Press {shortcut} to focus the overlay and interact with its dock and widgets. Press it again or Escape to return control to your game.';
const interactionInstruction = 'Overlay is interactive. Press {shortcut} to release focus.';

window.focusReminder.onState(state => {
  const reminder = document.getElementById('focus-reminder');
  const labels = state.labels || {};
  const persistent = state.persistent === true;
  document.documentElement.lang = state.locale || 'en';
  if (state.font) document.body.style.fontFamily = state.font;
  reminder.querySelector('strong').textContent = labels.focusReady || 'Your overlay is ready';
  reminder.dataset.edge = state.edge;
  reminder.dataset.mode = persistent ? 'interaction' : 'startup';
  reminder.style.setProperty('--arrow-offset', `${state.arrowOffset}px`);
  const message = document.getElementById('focus-message');
  const detail = document.getElementById('focus-detail');
  detail.hidden = persistent || !state.warning;
  if (!detail.hidden) {
    message.textContent = labels.focusUnavailable || 'Your focus shortcut is unavailable.';
    detail.textContent = labels.focusTrayHint || 'Open Overkot from the tray, then choose another shortcut in Settings → Overlay.';
  } else {
    const translated = persistent ? labels.overlayInteractionReminder : labels.tourAppFocusBody;
    const instruction = translated?.includes('{shortcut}') ? translated : persistent ? interactionInstruction : focusInstruction;
    const [before, after] = instruction.split('{shortcut}');
    const hotkey = document.createElement('span');
    hotkey.id = 'focus-hotkey';
    hotkey.dir = 'ltr';
    const binding = String(state.hotkey || 'Shift+F1');
    hotkey.classList.toggle('long-shortcut', binding.length > 24);
    const keys = binding.split('+');
    keys.forEach((key, index) => {
      if (index) hotkey.append(' + ');
      const cap = document.createElement('kbd');
      cap.textContent = key;
      hotkey.append(cap);
    });
    message.replaceChildren(before, hotkey, after);
  }
  reminder.hidden = false;
});
