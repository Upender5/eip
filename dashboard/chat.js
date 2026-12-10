/* global document, fetch, AbortController, TextDecoderStream, TextEncoder, crypto, matchMedia */

const node = (id) => document.getElementById(id);
const page = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
};
const project = node('project');
const status = node('chat-status');
const messages = node('conversation');
const evidencePanel = node('evidence');
const transcript = node('transcript');
const narrowLayout = matchMedia('(max-width: 850px)');
let token = '';
let projects = [];
let activeThread = '';
let revision = 0;
let running;
let buildRunning = false;

function panel(name, open, focus = false) {
  const history = name === 'history';
  const drawer = node(name + '-panel');
  const controls = history
    ? ['toggle-history']
    : ['rail-evidence', 'toggle-evidence'];
  if (open && narrowLayout.matches)
    panel(history ? 'evidence' : 'history', false);
  drawer.hidden = !open;
  for (const id of controls) {
    const button = node(id);
    const label =
      (open ? 'Hide ' : 'Show ') +
      (history ? 'conversations' : 'repository evidence');
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  const overlay =
    narrowLayout.matches &&
    (!node('history-panel').hidden || !node('evidence-panel').hidden);
  node('panel-scrim').hidden = !overlay;
  document.querySelector('.chat-lane').inert = overlay;
  document.querySelector('.chat-header').inert = overlay;
  if (focus) node(open ? 'close-' + name : controls[0]).focus();
}

function closeOverlay() {
  if (!node('panel-scrim').hidden)
    panel(node('history-panel').hidden ? 'evidence' : 'history', false, true);
}

for (const [id, name] of [
  ['toggle-history', 'history'],
  ['toggle-evidence', 'evidence'],
  ['rail-evidence', 'evidence'],
])
  node(id).addEventListener('click', () =>
    panel(name, node(name + '-panel').hidden, true),
  );
node('close-history').addEventListener('click', () =>
  panel('history', false, true),
);
node('close-evidence').addEventListener('click', () =>
  panel('evidence', false, true),
);
node('panel-scrim').addEventListener('click', closeOverlay);
node('rail-new').addEventListener('click', () => node('new-thread').click());
narrowLayout.addEventListener('change', () => {
  if (
    narrowLayout.matches &&
    !node('history-panel').hidden &&
    !node('evidence-panel').hidden
  )
    panel('history', false);
  else panel('evidence', !node('evidence-panel').hidden);
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (node('tools').open) {
    node('tools').open = false;
    node('tools').querySelector('summary').focus();
  } else closeOverlay();
});
document.addEventListener('click', (event) => {
  const tools = node('tools');
  if (tools.open && !tools.contains(event.target)) tools.open = false;
});

function atLatest() {
  return (
    transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <
    56
  );
}

function toLatest() {
  transcript.scrollTop = transcript.scrollHeight;
}

function formatReply(target, text) {
  target.replaceChildren();
  for (const part of text.split(/(\*\*[^*\r\n]+\*\*|`[^`\r\n]+`)/u)) {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4)
      target.append(page('strong', part.slice(2, -2)));
    else if (part.startsWith('`') && part.endsWith('`') && part.length > 2)
      target.append(page('code', part.slice(1, -1)));
    else target.append(document.createTextNode(part));
  }
}

function buildEnabled() {
  return !!projects[Number(project.value)]?.inventoryBuild;
}

function projectPath() {
  const selected = projects[Number(project.value)];
  if (!selected) return '';
  return '/api/chat/' + selected.workspace + '/' + selected.id + '/threads';
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'omit',
    headers: {
      Authorization: 'Bearer ' + token,
      ...(options.body && { 'Content-Type': 'application/json' }),
    },
    ...options,
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.error ?? 'The local chat request failed.');
  }
  return response;
}

function showEvidence(evidence) {
  evidencePanel.replaceChildren();
  if (!evidence) {
    evidencePanel.append(
      page('p', 'No repository evidence in this conversation yet.', 'subtle'),
    );
    return;
  }
  const state = evidence.complete ? 'Complete' : 'Partial';
  evidencePanel.append(
    page(
      'p',
      state +
        ' · ' +
        evidence.files +
        ' files · ' +
        evidence.warnings +
        ' warnings',
    ),
  );
  const entries = page('ul');
  for (const item of evidence.manifests)
    entries.append(page('li', item.technology + ' · ' + item.manifest));
  if (entries.children.length) evidencePanel.append(entries);
  if (evidence.signalCount > evidence.manifests.length)
    evidencePanel.append(
      page(
        'p',
        'Showing the first ' +
          evidence.manifests.length +
          ' technology signals.',
        'subtle',
      ),
    );
}

function addTurn(turn) {
  const article = page('article', undefined, 'turn message-turn');
  const question = page('p', turn.message, 'question');
  question.setAttribute('aria-label', 'Your message');
  const assistant = page('div', undefined, 'assistant');
  const answer = page('p', undefined, 'response');
  formatReply(answer, turn.answer ?? '');
  const detail = page(
    'p',
    turn.detail ??
      (turn.status === 'interrupted'
        ? 'Interrupted before completion.'
        : turn.status === 'running'
          ? 'Working…'
          : turn.status === 'cancelled'
            ? 'Stopped.'
            : turn.status === 'failed'
              ? 'Could not complete this turn.'
              : ''),
    'subtle',
  );
  assistant.append(page('span', 'EIP', 'assistant-name'), answer, detail);
  article.append(question, assistant);
  if (turn.evidence) {
    const button = page('button', 'Show evidence', 'evidence-link');
    button.type = 'button';
    button.addEventListener('click', () => {
      showEvidence(turn.evidence);
      panel('evidence', true, true);
    });
    assistant.append(button);
  }
  messages.append(article);
  return { answer, detail };
}

function switchView() {
  revision++;
  running?.abort();
  running = undefined;
  node('send').disabled = false;
  node('scan').disabled =
    !projects[Number(project.value)]?.repositoryConfigured;
  node('cancel').hidden = true;
  node('composer').hidden = true;
  node('tools').open = false;
  node('empty-chat').hidden = true;
  node('message').value = '';
  status.textContent = '';
  messages.replaceChildren();
  node('builds').replaceChildren();
  node('builds').hidden = true;
  node('preview-build').hidden = !buildEnabled();
  showEvidence(null);
  return revision;
}

function showBuild(build, url, rolledBack) {
  const card = page('article', undefined, 'turn build-card');
  card.append(
    page('h2', build.original ? 'Rollback review' : 'Feature review'),
    page('p', 'Git revision ' + build.revision, 'subtle'),
  );
  const requirements = page('ul');
  for (const requirement of build.requirements)
    requirements.append(page('li', requirement));
  card.append(requirements, page('pre', build.diff, 'build-diff'));
  for (const finding of build.findings)
    card.append(
      page(
        'p',
        `${finding.path}:${finding.line} · Threshold ${finding.before} → ${finding.after}`,
      ),
    );
  const checks = page('ul');
  for (const check of build.acceptance)
    checks.append(
      page(
        'li',
        `Quantity ${check.quantity} · expected ${check.expected}, got ${check.actual} · ${check.passed ? 'pass' : 'fail'}`,
      ),
    );
  card.append(checks);
  if (build.receipt?.detail) card.append(page('p', build.receipt.detail));
  if (build.state === 'pending') {
    const check = page('input');
    check.type = 'checkbox';
    const label = page('label');
    label.append(
      check,
      ' I reviewed this diff and approve the configuration write.',
    );
    const apply = page(
      'button',
      build.original ? 'Approve rollback' : 'Approve and apply',
    );
    apply.type = 'button';
    apply.disabled = true;
    check.addEventListener('change', () => {
      apply.disabled = !check.checked;
    });
    apply.addEventListener(
      'click',
      () =>
        void submitBuild(url, '/' + build.id + '/apply', {
          approval: build.approval,
          riskApproval: build.riskApproval,
        }),
    );
    card.append(label, apply);
  } else if (build.state === 'applied') {
    card.append(
      page('p', build.original ? 'Rollback verified.' : 'Change verified.'),
    );
    if (!build.original && !rolledBack) {
      const rollback = page('button', 'Preview rollback');
      rollback.type = 'button';
      rollback.addEventListener(
        'click',
        () => void submitBuild(url, '/' + build.id + '/rollback', {}),
      );
      card.append(rollback);
    }
  } else {
    card.append(
      page(
        'p',
        build.state === 'applying'
          ? 'Apply started. Check the audit if the server was interrupted.'
          : 'Plan closed. Create a fresh preview to try again.',
      ),
    );
  }
  return card;
}

async function loadBuilds(url, current) {
  if (!buildEnabled()) return;
  const { builds } = await (await request(url + '/builds')).json();
  if (current !== revision) return;
  const section = node('builds');
  const restored = new Set(
    builds
      .filter((build) => build.state === 'applied')
      .map((build) => build.original),
  );
  section.replaceChildren(
    ...builds.map((build) => showBuild(build, url, restored.has(build.id))),
  );
  section.hidden = !builds.length;
}

async function submitBuild(url, suffix, body) {
  if (buildRunning || running) return;
  const current = revision;
  buildRunning = true;
  node('preview-build').disabled = true;
  status.textContent = 'Working…';
  try {
    const result = await (
      await request(url + '/builds' + suffix, {
        method: 'POST',
        body: JSON.stringify(body),
      })
    ).json();
    if (current !== revision) return;
    if (!suffix) node('message').value = '';
    status.textContent =
      result.state === 'applied'
        ? (result.error ?? 'Approved change verified.')
        : 'Review the diff and checks before approving.';
  } catch (error) {
    if (current === revision) status.textContent = error.message;
  } finally {
    if (current === revision) await loadBuilds(url, current).catch(() => {});
    if (current === revision && !node('builds').hidden) {
      node('empty-chat').hidden = true;
      toLatest();
    }
    buildRunning = false;
    node('preview-build').disabled = false;
  }
}

async function listThreads(current) {
  const url = projectPath();
  const threads = node('threads');
  threads.replaceChildren();
  if (!url) return;
  const result = await (await request(url)).json();
  if (current !== revision) return;
  for (const thread of result.threads) {
    const button = page('button', thread.title);
    button.type = 'button';
    button.setAttribute('aria-current', String(activeThread === thread.id));
    button.addEventListener('click', () => void openThread(thread.id));
    threads.append(button);
  }
}

async function loadThread(url, current, follow = true) {
  const thread = await (await request(url)).json();
  if (current !== revision) return;
  node('thread-title').textContent = thread.title;
  messages.replaceChildren();
  for (const turn of thread.turns) addTurn(turn);
  showEvidence(thread.turns.findLast((turn) => turn.evidence)?.evidence);
  if (follow) toLatest();
}

async function openThread(id) {
  const current = switchView();
  activeThread = id;
  const url = projectPath() + '/' + id;
  try {
    await Promise.all([
      loadThread(url, current),
      listThreads(current),
      loadBuilds(url, current),
    ]);
    if (current === revision) {
      node('composer').hidden = false;
      node('empty-chat').hidden =
        !!messages.children.length || !node('builds').hidden;
      if (narrowLayout.matches) panel('history', false);
      toLatest();
      node('message').focus({ preventScroll: true });
    }
  } catch (error) {
    if (current === revision) status.textContent = error.message;
  }
}

async function openProject() {
  const current = switchView();
  activeThread = '';
  const selected = projects[Number(project.value)];
  node('project-name').textContent = selected
    ? selected.workspace + ' / ' + selected.name
    : '';
  node('new-thread').disabled = !selected;
  node('rail-new').disabled = !selected;
  node('include-evidence').disabled = !selected?.repositoryConfigured;
  node('include-evidence').checked = false;
  node('evidence-active').hidden = true;
  node('thread-title').textContent = 'Project chat';
  status.textContent = selected
    ? 'Open a conversation or start a new one.'
    : 'No projects are assigned to this user.';
  try {
    await listThreads(current);
  } catch (error) {
    if (current === revision) status.textContent = error.message;
  }
}

node('sign-in-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  token = node('token').value.trim();
  node('token').value = '';
  node('login-status').textContent = 'Signing in…';
  try {
    const result = await (await request('/api/chat/projects')).json();
    projects = result.projects;
    project.replaceChildren(
      ...projects.map((item, index) => {
        const option = page('option', item.name + ' · ' + item.workspace);
        option.value = String(index);
        return option;
      }),
    );
    node('sign-in').hidden = true;
    node('workspace').hidden = false;
    node('chat').hidden = false;
    for (const id of ['toggle-history', 'rail-new', 'rail-evidence'])
      node(id).hidden = false;
    panel('history', !narrowLayout.matches);
    node('login-status').textContent = '';
    await openProject();
    node(narrowLayout.matches ? 'rail-new' : 'project').focus();
  } catch (error) {
    token = '';
    node('login-status').textContent = error.message;
    node('token').focus();
  } finally {
    button.disabled = false;
  }
});

project.addEventListener('change', openProject);
node('new-thread').addEventListener('click', async () => {
  if (!projectPath()) return;
  const current = revision;
  const button = node('new-thread');
  button.disabled = true;
  node('rail-new').disabled = true;
  try {
    const thread = await (
      await request(projectPath(), { method: 'POST', body: '{}' })
    ).json();
    if (current === revision) await openThread(thread.id);
  } catch (error) {
    if (current === revision) status.textContent = error.message;
  } finally {
    button.disabled = !projectPath();
    node('rail-new').disabled = button.disabled;
  }
});

async function send(mode) {
  if (!activeThread || running || buildRunning) return;
  const message =
    mode === 'scan' ? 'Analyze this repository' : node('message').value.trim();
  if (!message || new TextEncoder().encode(message).byteLength > 1024) {
    status.textContent = 'Enter a message of up to 1,024 UTF-8 bytes.';
    return;
  }
  const current = revision;
  const url = projectPath() + '/' + activeThread;
  const controller = new AbortController();
  running = controller;
  node('send').disabled = true;
  node('scan').disabled = true;
  node('cancel').hidden = false;
  status.textContent = 'Working…';
  let accepted = false;
  let finished = false;
  let turn;
  try {
    const response = await request(url + '/turns', {
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({
        id: crypto.randomUUID(),
        mode,
        message,
        includeRepository: node('include-evidence').checked,
      }),
    });
    if (current !== revision) return;
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let pending = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (current !== revision || chunk.done) break;
        pending += chunk.value;
        const lines = pending.split('\n');
        pending = lines.pop();
        if (pending.length > 300000)
          throw new Error('The chat response exceeded its limit.');
        for (const line of lines) {
          const entry = JSON.parse(line);
          if (entry.type === 'started') {
            accepted = true;
            turn = addTurn({ message, status: 'running' });
            node('empty-chat').hidden = true;
            toLatest();
            if (mode === 'ask') node('message').value = '';
          } else if (entry.type === 'evidence') showEvidence(entry.evidence);
          else if (entry.type === 'delta' && turn) {
            const follow = atLatest();
            turn.answer.textContent += entry.text;
            if (follow) toLatest();
          } else if (entry.type === 'done' && turn) {
            formatReply(turn.answer, entry.answer);
            turn.detail.textContent = entry.detail ?? '';
            status.textContent = entry.usage
              ? entry.usage.chargedTokens + ' tokens used'
              : 'Analysis saved.';
            finished = true;
          } else if (entry.type === 'failed') {
            if (turn) turn.answer.textContent = '';
            status.textContent = entry.detail;
            finished = true;
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (current === revision && !finished)
      status.textContent =
        'Connection ended before completion. Reopen the conversation to check its status.';
  } catch (error) {
    if (current === revision)
      status.textContent = controller.signal.aborted
        ? 'Stop requested. Reopen the conversation to check its final status.'
        : error.message;
  } finally {
    if (current === revision && accepted) {
      await Promise.all([
        loadThread(url, current, atLatest()),
        listThreads(current),
      ]).catch(() => {});
    }
    if (current === revision) {
      running = undefined;
      node('cancel').hidden = true;
      node('send').disabled = false;
      node('scan').disabled =
        !projects[Number(project.value)]?.repositoryConfigured;
    }
  }
}

node('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  node('tools').open = false;
  void send('ask');
});
node('scan').addEventListener('click', () => {
  node('tools').open = false;
  void send('scan');
});
node('message').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    node('composer').requestSubmit();
  }
});
node('include-evidence').addEventListener('change', () => {
  node('evidence-active').hidden = !node('include-evidence').checked;
});
node('preview-build').addEventListener('click', () => {
  if (!activeThread || !buildEnabled()) return;
  const message = node('message').value.trim();
  if (!message || new TextEncoder().encode(message).byteLength > 512) {
    status.textContent = 'Enter a build request of up to 512 UTF-8 bytes.';
    return;
  }
  node('tools').open = false;
  void submitBuild(projectPath() + '/' + activeThread, '', { message });
});
node('cancel').addEventListener('click', () => running?.abort());
node('logout').addEventListener('click', () => {
  switchView();
  token = '';
  activeThread = '';
  projects = [];
  project.replaceChildren();
  node('threads').replaceChildren();
  node('workspace').hidden = true;
  node('chat').hidden = true;
  panel('history', false);
  panel('evidence', false);
  for (const id of ['toggle-history', 'rail-new', 'rail-evidence'])
    node(id).hidden = true;
  node('sign-in').hidden = false;
  node('token').focus();
});
