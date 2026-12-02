'use strict';
// Honest form filling for in-app browser tabs.
//
// Typing (insertText) is right for text fields and rich editors, but it does
// nothing to <select>, date/time/color pickers, sliders and checkboxes, and the
// old fill reported "Filled ... with three" while the select still read "one".
// These kinds are now set through the element's native value setter (so React
// and other frameworks see it) followed by input + change events, and every
// fill reads the field back. A fill that did not take reports an error with
// the value the page actually shows. Secret fields are compared by length only.

const NATIVE_KINDS = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'];

/**
 * JS (evaluated in the page) that fills `select`, checkbox/radio and the
 * picker-style inputs directly, and for everything else returns
 * { mode: 'type', before } so the caller types the text as trusted input.
 */
function buildNativeFillScript(targetExpr, value) {
  return `(() => {
    const el = ${targetExpr};
    if (!el) return { ok: false, error: 'Target element not found.' };
    const want = ${JSON.stringify(String(value ?? ''))};
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.type || '').toLowerCase();
    const secret = type === 'password' || /password|one-time-code/i.test(el.autocomplete || '') || el.hasAttribute('data-prom-secret');
    const fire = () => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const setNative = (v) => {
      const proto = tag === 'select' ? HTMLSelectElement.prototype : (tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype);
      const d = Object.getOwnPropertyDescriptor(proto, 'value');
      if (d && d.set) d.set.call(el, v); else el.value = v;
    };
    const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim().toLowerCase();
    if (tag === 'select') {
      const opts = Array.from(el.options || []);
      const labelOf = (o) => String(o.label || o.text || '').trim();
      const parts = el.multiple ? want.split(/[,\\n]/).map((s) => s.trim()).filter(Boolean) : [want];
      const pick = (p) => opts.find((o) => o.value === p)
        || opts.find((o) => norm(labelOf(o)) === norm(p))
        || opts.find((o) => norm(o.value) === norm(p))
        || (norm(p) ? opts.find((o) => norm(labelOf(o)).includes(norm(p))) : undefined);
      const picked = parts.map(pick);
      const missing = parts.filter((_p, i) => !picked[i]);
      if (missing.length || !parts.length) {
        return { ok: false, kind: 'select', error: 'No option matches ' + JSON.stringify(missing.join(', ') || want) + '. Options: '
          + opts.slice(0, 25).map((o) => labelOf(o) + (o.value && o.value !== labelOf(o) ? ' (' + o.value + ')' : '')).join(', ') };
      }
      const read = () => el.multiple ? opts.filter((o) => o.selected).map((o) => o.value).join(',') : el.value;
      const before = read();
      el.focus && el.focus();
      if (el.multiple) opts.forEach((o) => { o.selected = picked.includes(o); }); else setNative(picked[0].value);
      fire();
      const after = read();
      const expected = picked.map((o) => o.value).join(',');
      return after === expected
        ? { ok: true, kind: 'select', mode: 'native', before, after, label: picked.map(labelOf).join(', ') }
        : { ok: false, kind: 'select', before, after, error: 'The page reverted the selection: it reads ' + JSON.stringify(after) + ' after choosing ' + JSON.stringify(expected) + '.' };
    }
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
      const w = want.trim();
      const on = /^(true|on|yes|checked|check|1|x|selected)$/i.test(w);
      const off = /^(false|off|no|unchecked|uncheck|0)$/i.test(w);
      if (!on && !off) return { ok: false, kind: type, error: 'Fill a ' + type + ' with "true" or "false".' };
      if (type === 'radio' && off) return { ok: false, kind: type, error: 'A radio button cannot be unchecked directly; fill the option you want instead.' };
      const before = el.checked;
      if (el.checked !== on) el.click();
      return el.checked === on
        ? { ok: true, kind: type, mode: 'native', before: String(before), after: String(el.checked) }
        : { ok: false, kind: type, before: String(before), after: String(el.checked), error: 'The page kept the ' + type + ' ' + (el.checked ? 'checked' : 'unchecked') + '.' };
    }
    if (tag === 'input' && ${JSON.stringify(NATIVE_KINDS)}.includes(type)) {
      let v = want.trim();
      if (type === 'date') {
        const m = v.match(/^(\\d{1,2})[\\/.-](\\d{1,2})[\\/.-](\\d{4})$/);
        if (m) v = m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
      }
      if (type === 'color') {
        let hex = v.replace(/^#/, '');
        if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split('').map((c) => c + c).join('');
        if (/^[0-9a-f]{6}$/i.test(hex)) v = '#' + hex.toLowerCase();
      }
      const before = el.value;
      el.focus && el.focus();
      setNative(v);
      fire();
      const after = el.value;
      if (after === v) return { ok: true, kind: type, mode: 'native', before, after };
      if (type === 'range' && after !== before && after !== '') {
        return { ok: true, kind: type, mode: 'native', before, after, warning: 'The slider snapped to ' + after + ' (min ' + (el.min || 0) + ', max ' + (el.max || 100) + ', step ' + (el.step || 1) + ').' };
      }
      const formats = { date: 'YYYY-MM-DD', time: 'HH:MM', 'datetime-local': 'YYYY-MM-DDTHH:MM', month: 'YYYY-MM', week: 'YYYY-W##', color: '#rrggbb', range: 'a number from ' + (el.min || 0) + ' to ' + (el.max || 100) };
      return { ok: false, kind: type, before, after, error: 'The ' + type + ' field rejected ' + JSON.stringify(want) + ' and reads ' + JSON.stringify(after) + '. Use ' + formats[type] + '.' };
    }
    const editable = el.isContentEditable === true;
    const raw = editable ? String(el.innerText || '') : String(el.value == null ? '' : el.value);
    return { ok: true, kind: editable ? 'contenteditable' : (tag === 'textarea' ? 'textarea' : (type || tag)), mode: 'type', secret, before: secret ? '' : raw.slice(0, 4000), beforeLength: raw.length };
  })()`;
}

/** JS that reads a field back after typing. Secret values are never returned. */
function buildNativeReadbackScript(targetExpr) {
  return `(() => {
    const el = ${targetExpr};
    if (!el) return { ok: false };
    const type = String(el.type || '').toLowerCase();
    const secret = type === 'password' || /password|one-time-code/i.test(el.autocomplete || '') || el.hasAttribute('data-prom-secret');
    const editable = el.isContentEditable === true;
    const raw = editable ? String(el.innerText || '') : String(el.value == null ? '' : el.value);
    return { ok: true, secret, editable, value: secret ? '' : raw.slice(0, 4000), length: raw.length };
  })()`;
}

function clip(text, max = 80) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Compare what was typed with what the field shows. Returns
 * { verified, warning } or throws when the fill clearly had no effect.
 */
function verifyTypedFill({ requested, prepared = {}, readback = {} }) {
  const want = String(requested ?? '');
  if (!readback || readback.ok === false) return { verified: false, warning: 'Could not read the field back after typing.' };
  if (readback.secret || prepared.secret) {
    const now = Number(readback.length || 0);
    if (now === want.length) return { verified: true };
    if (now === Number(prepared.beforeLength || 0) && want.length !== now) {
      throw new Error(`Fill had no effect: the secret field still has ${now} characters.`);
    }
    return { verified: false, warning: `The secret field now has ${now} characters (typed ${want.length}).` };
  }
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const after = norm(readback.value);
  const target = norm(want);
  if (after === target) return { verified: true };
  if (readback.editable && target && after.includes(target)) return { verified: true };
  const loose = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (target && loose(after) === loose(target)) return { verified: true, warning: `The page formatted it as "${clip(after)}".` };
  if (after === norm(prepared.before) && after !== target) {
    throw new Error(`Fill had no effect: the field still reads "${clip(after)}".`);
  }
  return { verified: false, warning: `The field now reads "${clip(after)}" (asked for "${clip(target)}").` };
}

module.exports = { NATIVE_KINDS, buildNativeFillScript, buildNativeReadbackScript, verifyTypedFill };
