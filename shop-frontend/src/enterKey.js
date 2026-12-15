// Enter in a text box runs the section's main action, like a form would.
// Put it on the box itself or on a wrapper (key presses bubble up):
//   <div onKeyDown={enterTo(save)}> ...boxes... <button onClick={save}>Save</button></div>
// Buttons, text areas and tick boxes keep their normal Enter behaviour.
export const enterTo = (fn) => (e) => {
  if (e.key !== 'Enter' || e.defaultPrevented || e.shiftKey || e.isComposing) return;
  const t = e.target;
  if (!t || t.tagName !== 'INPUT' || ['checkbox', 'radio', 'button', 'submit', 'file'].includes(t.type)) return;
  e.preventDefault();
  fn();
};
