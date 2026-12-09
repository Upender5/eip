/* global document, fetch, AbortController, TextDecoderStream, TextEncoder, crypto */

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
let token = '';
let projects = [];
let activeThread = '';
let revision = 0;
let running;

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
  const article = page('article', undefined, 'turn');
  const question = page('p', turn.message, 'question');
  const answer = page('p', turn.answer ?? '', 'response');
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
  article.append(question, answer, detail);
  if (turn.evidence) {
    const button = page('button', 'Show evidence');
    button.type = 'button';
    button.addEventListener('click', () => showEvidence(turn.evidence));
    article.append(button);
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
  node('message').value = '';
  status.textContent = '';
  messages.replaceChildren();
  showEvidence(null);
  return revision;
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

async function loadThread(url, current) {
  const thread = await (await request(url)).json();
  if (current !== revision) return;
  node('thread-title').textContent = thread.title;
  messages.replaceChildren();
  for (const turn of thread.turns) addTurn(turn);
  showEvidence(thread.turns.findLast((turn) => turn.evidence)?.evidence);
}

async function openThread(id) {
  const current = switchView();
  activeThread = id;
  const url = projectPath() + '/' + id;
  try {
    await Promise.all([loadThread(url, current), listThreads(current)]);
    if (current === revision) node('composer').hidden = false;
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
  node('include-evidence').disabled = !selected?.repositoryConfigured;
  node('include-evidence').checked = false;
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
    node('login-status').textContent = '';
    await openProject();
    project.focus();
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
  try {
    const thread = await (
      await request(projectPath(), { method: 'POST', body: '{}' })
    ).json();
    if (current === revision) await openThread(thread.id);
  } catch (error) {
    if (current === revision) status.textContent = error.message;
  } finally {
    button.disabled = !projectPath();
  }
});

async function send(mode) {
  if (!activeThread || running) return;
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
            if (mode === 'ask') node('message').value = '';
          } else if (entry.type === 'evidence') showEvidence(entry.evidence);
          else if (entry.type === 'delta' && turn)
            turn.answer.textContent += entry.text;
          else if (entry.type === 'done' && turn) {
            turn.answer.textContent = entry.answer;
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
      await Promise.all([loadThread(url, current), listThreads(current)]).catch(
        () => {},
      );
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
  void send('ask');
});
node('scan').addEventListener('click', () => void send('scan'));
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
  node('sign-in').hidden = false;
  node('token').focus();
});
