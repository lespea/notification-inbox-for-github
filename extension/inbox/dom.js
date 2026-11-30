/**
 * Tiny element builder: h('a', { class: 'x', href, dataset: { id } }, 'text', childNode, [more]).
 * Strings become text nodes, so nothing is ever parsed as HTML.
 * Props: `class`, `dataset`, booleans/IDL properties (checked, disabled, indeterminate, hidden, href…)
 * are set as properties when the element has them, everything else as attributes.
 * null / undefined / false props and children are skipped.
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && !k.includes('-')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : String(c));
  }
}
