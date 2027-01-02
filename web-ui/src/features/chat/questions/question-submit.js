// The parts of a question card that keep working after it is drawn. Kept apart from the markup so
// the phone's first load does not carry it.

const openedLogins = new Set();
/** The browser was opened for this question, so the main button is now "I'm logged in". */
export const markLoginOpened = (id) => { openedLogins.add(String(id || '')); };
export const loginOpened = (id) => openedLogins.has(String(id || ''));

/** Submit reads as what it does: it waits for an answer, or skips a question that does not need one. */
export function syncQuestionSubmit(button, { answered, required, label }) {
  if (!button) return;
  button.classList.toggle('is-waiting', required && !answered);
  button.textContent = !required && !answered ? 'Skip' : label;
}
