import { GitHub } from '../lib/api.js';
import { getSettings, inboxUrl, setSettings } from '../lib/settings.js';

const $ = (s) => document.querySelector(s);
const ORIGINS = ['https://api.github.com/*', 'https://github.com/*'];

function status(el, text, kind = '') {
  el.textContent = text;
  el.className = `status-line ${kind}`;
}

async function checkPerms() {
  const ok = await browser.permissions.contains({ origins: ORIGINS });
  $('#permBox').hidden = ok;
  return ok;
}

async function testToken(token) {
  const el = $('#tokenStatus');
  if (!token) return status(el, 'No token set.', 'err');
  status(el, 'Testing…');
  try {
    const { user, scopes } = await new GitHub(token).user();
    const list = scopes
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const hasNotif = list.includes('notifications') || list.includes('repo');
    if (!list.length && token.startsWith('github_pat_')) {
      return status(
        el,
        `Authenticated as ${user.login}, but this is a fine-grained token; the notifications API needs a classic one.`,
        'err',
      );
    }
    status(
      el,
      `✓ Authenticated as ${user.login} (scopes: ${list.join(', ') || 'none'})${hasNotif ? '' : ': missing the "notifications" scope!'}`,
      hasNotif ? 'ok' : 'err',
    );
  } catch (e) {
    status(el, `✗ ${e.message}`, 'err');
  }
}

async function init() {
  const s = await getSettings();
  $('#token').value = s.token;
  for (const k of ['takeover', 'markReadOnOpen', 'openInBackground']) $(`#${k}`).checked = s[k];
  for (const k of ['repoCap', 'pollMinutes']) $(`#${k}`).value = s[k];
  checkPerms();
  if (s.token) testToken(s.token);

  $('#grant').addEventListener('click', async () => {
    await browser.permissions.request({ origins: ORIGINS });
    checkPerms();
  });

  $('#saveToken').addEventListener('click', async () => {
    const token = $('#token').value.trim();
    await setSettings({ token });
    testToken(token);
  });
  $('#token').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#saveToken').click();
  });

  const saved = () => {
    status($('#saved'), 'Saved.', 'ok');
    setTimeout(() => status($('#saved'), ''), 1500);
  };
  for (const k of ['takeover', 'markReadOnOpen', 'openInBackground']) {
    $(`#${k}`).addEventListener('change', async (e) => {
      await setSettings({ [k]: e.target.checked });
      saved();
    });
  }
  for (const k of ['repoCap', 'pollMinutes']) {
    $(`#${k}`).addEventListener('change', async (e) => {
      const v = Math.round(Number(e.target.value));
      if (!Number.isFinite(v) || v < Number(e.target.min)) return;
      await setSettings({ [k]: v });
      saved();
    });
  }

  $('#openInbox').addEventListener('click', (e) => {
    e.preventDefault();
    browser.tabs.create({ url: inboxUrl() });
  });
}

init();
