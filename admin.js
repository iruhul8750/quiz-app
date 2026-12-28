/* ==========================================================================
   Quiz Arena — admin.js
   Admin upload page: converts PDF / DOCX / HTML question banks, publishes
   them to a GitHub repository via the REST API (PAT), and maintains a quiz
   manifest for the public page.
   ========================================================================== */
'use strict';

// ---- GitHub config (repo/owner/branch hardcoded; PAT not committed) ----
const STORAGE_CONFIG = 'quizArena.admin.config.v1';
let config = {
  owner: 'iruhul8750',
  repo: 'quiz-app',
  branch: 'main',
  manifestPath: 'quiz-banks/manifest.json',
  quizzesDir: 'quiz-banks'
};

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_CONFIG);
    if (raw) config = { ...config, ...JSON.parse(raw) };
  } catch (error) {}
  return config;
}
function saveConfig() {
  try { localStorage.setItem(STORAGE_CONFIG, JSON.stringify(config)); } catch (error) {}
}

const ADMIN_STORAGE_SETTINGS = 'quizArena.settings.v1';
function loadQuizSettings() {
  try {
    const raw = localStorage.getItem(ADMIN_STORAGE_SETTINGS);
    const parsed = raw ? JSON.parse(raw) : {};
    return { sound: parsed.sound !== false, keepTimeOnPass: parsed.keepTimeOnPass === true, timerMode: parsed.timerMode === 'auto' ? 'auto' : 'manual' };
  } catch (error) {
    return { sound: true, keepTimeOnPass: false, timerMode: 'manual' };
  }
}
function saveQuizSettings(next) {
  try { localStorage.setItem(ADMIN_STORAGE_SETTINGS, JSON.stringify(next)); } catch (error) {}
}

function rawUrl(path) {
  const parts = String(path || '').split('/').map((segment) => encodeURIComponent(segment));
  return `https://raw.githubusercontent.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/${encodeURIComponent(config.branch)}/${parts.join('/')}`;
}

async function loadDisplayManifest() {
  if (config.token) {
    try { return await loadManifest(); } catch (error) {}
  }
  try {
    const response = await fetch(rawUrl(config.manifestPath), { cache: 'no-store' });
    if (response.ok) return JSON.parse(await response.text());
  } catch (error) {}
  return loadManifest();
}

function renderBankFiles(manifest) {
  if (!adminDom.bankFilesList) return;
  adminDom.bankFilesList.replaceChildren();
  const quizzes = (manifest && manifest.quizzes) || [];
  if (quizzes.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'muted small';
    empty.textContent = 'No banks published yet.';
    adminDom.bankFilesList.append(empty);
    return;
  }
  quizzes.forEach((quiz) => {
    const link = document.createElement('a');
    link.className = 'bank-file';
    link.href = rawUrl(quiz.file);
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = `${quiz.course} / ${quiz.quiz}`;
    link.title = `Download ${quiz.file}`;
    adminDom.bankFilesList.append(link);
  });
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'quiz';
}

// ---- GitHub REST API ----
function apiUrl(path) {
  return `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}${path}`;
}

async function ghRequest(path, { method = 'GET', body, token } = {}) {
  if (!config.owner || !config.repo) throw new Error('GitHub owner/repo not configured.');
  if (!token) token = config.token;
  if (!token) throw new Error('GitHub personal access token not configured.');
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json'
  };
  const init = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(apiUrl(path), init);
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).message || response.statusText; } catch (error) { detail = response.statusText; }
    throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${detail}`);
  }
  if (response.status === 204 || response.status === 202) return null;
  return response.json();
}

async function getFileContent(path) {
  const data = await ghRequest(`/contents/${encodeURIComponent(path)}`);
  if (Array.isArray(data)) throw new Error(`Path is a directory, not a file: ${path}`);
  if (!data.content) throw new Error(`No content returned for ${path}`);
  const encoding = data.encoding === 'base64' ? 'base64' : 'utf-8';
  const raw = encoding === 'base64' ? atob(data.content) : data.content;
  return { content: raw, sha: data.sha, path: data.path };
}

async function listDirectory(path = '') {
  return ghRequest(`/contents/${encodeURIComponent(path)}`);
}

async function createOrUpdateFile(path, contentString, message, branch) {
  let existing = null;
  try { existing = await getFileContent(path); } catch (error) { existing = null; }
  const body = {
    message,
    content: btoa(unescape(encodeURIComponent(contentString))),
    branch: branch || config.branch
  };
  if (existing && existing.sha) body.sha = existing.sha;
  return ghRequest(`/contents/${encodeURIComponent(path)}`, { method: 'PUT', body });
}

async function loadManifest() {
  try {
    const { content } = await getFileContent(config.manifestPath);
    return JSON.parse(content);
  } catch (error) {
    return { quizzes: [] };
  }
}

async function saveManifest(manifest) {
  const message = `chore: update quiz manifest (${new Date().toISOString()})`;
  await createOrUpdateFile(config.manifestPath, JSON.stringify(manifest, null, 2), message, config.branch);
}

async function findQuizInManifest(manifest, courseSlug, quizSlug) {
  return manifest.quizzes.find((q) => q.courseSlug === courseSlug && q.quizSlug === quizSlug);
}

async function rebuildManifest() {
  const manifest = { quizzes: [] };
  const dirs = await listDirectory(config.quizzesDir);
  for (const dir of dirs) {
    if (dir.type !== 'dir') continue;
    const courseSlug = slugify(dir.name);
    const courseName = dir.name; // fallback
    const files = await listDirectory(`${config.quizzesDir}/${dir.name}`);
    for (const f of files) {
      if (!f.name.toLowerCase().endsWith('.html')) continue;
      const quizNameFromFile = f.name.replace(/\.html$/i, '');
      const quizSlug = slugify(quizNameFromFile);
      let questionCount = 0;
      let courseNameResolved = courseName;
      let quizNameResolved = quizNameFromFile;
      try {
        const { content } = await getFileContent(`${config.quizzesDir}/${dir.name}/${f.name}`);
        const doc = new DOMParser().parseFromString(content, 'text/html');
        const metaCourse = doc.querySelector('meta[name="quiz-course"]');
        const metaQuiz = doc.querySelector('meta[name="quiz-name"]');
        if (metaCourse && metaCourse.getAttribute('content')) courseNameResolved = metaCourse.getAttribute('content');
        if (metaQuiz && metaQuiz.getAttribute('content')) quizNameResolved = metaQuiz.getAttribute('content');
        const r = window.QuizEngine.parseQuestionsFromDocument(doc, 'html', []);
        questionCount = (r.questions || []).length;
      } catch (error) {}
      manifest.quizzes.push({ course: courseNameResolved, courseSlug, quiz: quizNameResolved, quizSlug, file: `${config.quizzesDir}/${dir.name}/${f.name}`, questionCount, updatedAt: new Date().toISOString() });
    }
  }
  await saveManifest(manifest);
  return manifest;
}
let pdfjsLib = null;
async function ensurePdfJs() {
  if (pdfjsLib) return pdfjsLib;
  if (!window.pdfjsLib) {
    const sources = [
      'https://unpkg.com/pdfjs-dist@4.8.69/build/pdf.min.js',
      'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.8.69/build/pdf.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.8.69/pdf.min.js'
    ];
    let loaded = false;
    for (const src of sources) {
      try {
        await new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = src;
          script.crossOrigin = 'anonymous';
          script.onload = resolve;
          script.onerror = () => reject(new Error('load failed'));
          document.head.appendChild(script);
        });
        loaded = true;
        break;
      } catch (e) { /* try next */ }
    }
    if (!loaded) throw new Error('Could not load pdf.js from CDN.');
  }
  pdfjsLib = window.pdfjsLib;
  if (pdfjsLib.GlobalWorkerOptions) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://unpkg.com/pdfjs-dist@4.8.69/build/pdf.worker.min.js';
  }
  return pdfjsLib;
}

async function extractPdfText(file) {
  const pdfjs = await ensurePdfJs();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjs.getDocument({ data: arrayBuffer }).promise;
  const parts = [];
  for (let i = 1; i <= pdf.numPages; i += 1) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    const pageText = textContent.items.map((item) => item.str).join(' ');
    parts.push(pageText);
  }
  return parts.join('\n');
}

async function convertFileToQuestions(file) {
  const extension = getFileExtension(file.name);
  if (extension === 'pdf') {
    const text = await extractPdfText(file);
    return parseFlatText(text, file.name);
  }
  if (extension === 'docx') {
    const mammoth = await ensureMammoth();
    let result;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      result = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
      if (result.value && result.value.trim().length > 100) break;
    }
    if (!result.value || !result.value.trim()) throw new Error('The DOCX file contains no readable content.');
    const doc = new DOMParser().parseFromString(result.value, 'text/html');
    return window.QuizEngine.parseQuestionsFromDocument(doc, 'docx', (result.messages || []).filter(Boolean).map((m) => m.message));
  }
  if (extension === 'html' || extension === 'htm') {
    const text = await file.text();
    if (!text.trim()) throw new Error('That file is empty.');
    const doc = new DOMParser().parseFromString(text, 'text/html');
    return window.QuizEngine.parseQuestionsFromDocument(doc, 'html', []);
  }
  throw new Error(`Unsupported file type: .${extension}. Use PDF, DOCX, or HTML.`);
}

function getFileExtension(fileName) {
  const parts = String(fileName || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

// Parse plain text (from PDF) as flat numbered questions.
function parseFlatText(text, sourceName) {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `<pre>${escapeHtml(text)}</pre>`;
  const doc = new DOMParser().parseFromString(wrapper.outerHTML, 'text/html');
  return parseQuestionsFromDocument(doc, 'html', []);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---- Build structured bank HTML from questions ----
function buildBankHtml(questions, fileName, sourceName, course, quiz) {
  const now = new Date().toISOString();
  const lines = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head><meta charset="UTF-8"><title>' + escapeHtml(fileName) + '</title>' + (course ? `<meta name="quiz-course" content="${escapeHtml(course)}">` : '') + (quiz ? `<meta name="quiz-name" content="${escapeHtml(quiz)}">` : '') + '</head>',
    '<body>',
    `<!-- Quiz bank: ${escapeHtml(fileName)} | Source: ${escapeHtml(sourceName)} | Generated: ${now} -->`
  ];
  questions.forEach((question, index) => {
    const id = question.id || `q${index + 1}`;
    lines.push(`<div class="question" data-answer="${question.answerIndex + 1}" id="${escapeHtml(id)}">`);
    lines.push(`  <p class="question-text">${escapeHtml(question.text)}</p>`);
    lines.push('  <ul class="options">');
    question.options.forEach((option) => {
      lines.push(`    <li class="option">${escapeHtml(option)}</li>`);
    });
    lines.push('  </ul>');
    lines.push('</div>');
  });
  lines.push('</body></html>');
  return lines.join('\n');
}

// ---- DOM wiring ----
const adminDom = {};
function cacheAdminDom() {
  const ids = [
    'configStatus',
    'courseInput', 'quizInput', 'tokenInput', 'fileInput', 'uploadBtn', 'uploadStatus',
    'quizList', 'refreshList', 'rebuildManifest', 'manifestStatus', 'bankFilesList',
    'timerModeManual', 'timerModeAuto', 'keepTimeToggleAdmin', 'soundToggleAdmin'
  ];
  ids.forEach((id) => { adminDom[id] = document.getElementById(id); }
  );
}

function setUploadStatus(message, isError = false) {
  if (!adminDom.uploadStatus) return;
  adminDom.uploadStatus.textContent = message;
  adminDom.uploadStatus.hidden = false;
  adminDom.uploadStatus.className = isError ? 'alert error' : 'alert success';
}

function setConfigStatus(message, isError = false) {
  if (!adminDom.configStatus) return;
  adminDom.configStatus.textContent = message;
  adminDom.configStatus.hidden = false;
  adminDom.configStatus.className = isError ? 'alert error' : 'alert success';
}

function renderQuizList(manifest) {
  if (!adminDom.quizList) return;
  adminDom.quizList.replaceChildren();
  const byCourse = new Map();
  (manifest.quizzes || []).forEach((q) => {
    if (!byCourse.has(q.course)) byCourse.set(q.course, []);
    byCourse.get(q.course).push(q);
  });
  if (byCourse.size === 0) {
    adminDom.quizList.textContent = 'No quizzes published yet.';
    return;
  }
  const fragment = document.createDocumentFragment();
  byCourse.forEach((quizzes, course) => {
    const h = document.createElement('h3'); h.textContent = course; fragment.append(h);
    const ul = document.createElement('ul'); ul.className = 'quiz-list';
    quizzes.forEach((q) => {
      const li = document.createElement('li');
      li.textContent = `${q.quiz} (${q.questionCount || 0} questions) · ${q.file}`;
      ul.append(li);
    });
    fragment.append(h, ul);
  });
  adminDom.quizList.append(fragment);
}

function populateCourseList(manifest) {
  const dl = document.getElementById('courseList');
  if (!dl || !manifest) return;
  const courses = [...new Set((manifest.quizzes || []).map((q) => q.course).filter(Boolean))];
  dl.replaceChildren();
  courses.forEach((c) => { const opt = document.createElement('option'); opt.value = c; dl.appendChild(opt); });
}

async function refreshQuizList() {
  try {
    const manifest = await loadDisplayManifest();
    renderQuizList(manifest);
    renderBankFiles(manifest);
    populateCourseList(manifest);
    if (adminDom.manifestStatus) {
      adminDom.manifestStatus.textContent = `Manifest loaded: ${manifest.quizzes.length} quizzes.`;
      adminDom.manifestStatus.hidden = false;
      adminDom.manifestStatus.className = 'muted small';
    }
    // Auto-detect stale manifest: compare file listings on GitHub with manifest entries
    if (config.token && config.owner && config.repo) {
      try {
        const dirs = await listDirectory(config.quizzesDir);
        let htmlFileCount = 0;
        for (const dir of dirs) {
          if (dir.type !== 'dir') continue;
          const files = await listDirectory(`${config.quizzesDir}/${dir.name}`);
          htmlFileCount += files.filter((f) => f.name.toLowerCase().endsWith('.html')).length;
        }
        if (htmlFileCount !== manifest.quizzes.length) {
          if (adminDom.manifestStatus) {
            adminDom.manifestStatus.textContent = `⚠️ Manifest may be stale (${htmlFileCount} files vs ${manifest.quizzes.length} entries). Click “Rebuild manifest from files” to sync.`;
            adminDom.manifestStatus.hidden = false;
            adminDom.manifestStatus.className = 'muted small';
          }
        }
      } catch (error) {}
    }
  } catch (error) {
    if (adminDom.manifestStatus) { adminDom.manifestStatus.textContent = `Could not load manifest: ${error.message}`; adminDom.manifestStatus.hidden = false; adminDom.manifestStatus.className = 'alert error'; }
  }
}

async function handleUpload() {
  const file = adminDom.fileInput && adminDom.fileInput.files && adminDom.fileInput.files[0];
  const course = (adminDom.courseInput && adminDom.courseInput.value.trim()) || '';
  const quiz = (adminDom.quizInput && adminDom.quizInput.value.trim()) || '';
  const token = (adminDom.tokenInput && adminDom.tokenInput.value.trim()) || config.token || '';
  if (!file) { setUploadStatus('Please choose a file.', true); return; }
  if (!course || !quiz) { setUploadStatus('Please enter both course and quiz name.', true); return; }
  if (!token) { setUploadStatus('Please enter your GitHub personal access token.', true); return; }
  try {
    setUploadStatus('Parsing question file…', false);
    adminDom.uploadBtn.disabled = true;
    config.token = token;
    saveConfig();
    const result = await convertFileToQuestions(file);
    if (!result.questions || result.questions.length === 0) {
      throw new Error(result.warnings && result.warnings[0] ? result.warnings[0] : 'No valid questions found.');
    }
    const courseSlug = slugify(course);
    const quizSlug = slugify(quiz);
    const bankHtml = buildBankHtml(result.questions, file.name, file.name, course, quiz);
    const filePath = `${config.quizzesDir}/${courseSlug}/${quizSlug}.html`;
    const message = `feat: add quiz bank ${course}/${quiz}`;
    await createOrUpdateFile(filePath, bankHtml, message, config.branch);
    const manifest = await loadManifest();
    const existing = findQuizInManifest(manifest, courseSlug, quizSlug);
    const entry = { course, courseSlug, quiz, quizSlug, file: filePath, questionCount: result.questions.length, updatedAt: new Date().toISOString() };
    if (existing) Object.assign(existing, entry);
    else manifest.quizzes.push(entry);
    await saveManifest(manifest);
    // Verify the manifest was actually updated; retry once if not.
    let verify = await loadManifest();
    if (!findQuizInManifest(verify, courseSlug, quizSlug)) {
      await saveManifest(manifest);
      verify = await loadManifest();
      if (!findQuizInManifest(verify, courseSlug, quizSlug)) {
        throw new Error('Manifest did not update. Please try "Rebuild manifest" below.');
      }
    }
    setUploadStatus(`Published "${course} / ${quiz}" with ${result.questions.length} questions.`, false);
    adminDom.fileInput.value = '';
    // Auto-rebuild manifest from files right after upload so newly published quiz appears immediately.
    try {
      await rebuildManifest();
    } catch (rebuildError) {
      setUploadStatus(`Published, but manifest auto-rebuild failed: ${rebuildError.message}. Use “Rebuild manifest from files”.`, true);
    }
    await refreshQuizList();
  } catch (error) {
    setUploadStatus(error.message || 'Upload failed.', true);
  } finally {
    adminDom.uploadBtn.disabled = false;
  }
}

function initAdmin() {
  cacheAdminDom();
  loadConfig();
  if (adminDom.tokenInput) {
    adminDom.tokenInput.value = config.token || '';
    adminDom.tokenInput.addEventListener('input', () => {
      config.token = adminDom.tokenInput.value.trim();
      saveConfig();
    });
  }
  if (!config.owner || !config.repo) {
    const errEl = adminDom.configStatus;
    if (errEl) { errEl.textContent = 'Admin credentials not configured.'; errEl.hidden = false; errEl.className = 'alert error'; }
  } else if (!config.token) {
    const errEl = adminDom.configStatus;
    if (errEl) { errEl.textContent = 'Enter your GitHub PAT above to enable publishing.'; errEl.hidden = false; errEl.className = 'alert error'; }
  }
  if (adminDom.uploadBtn) adminDom.uploadBtn.addEventListener('click', handleUpload);
  if (adminDom.refreshList) adminDom.refreshList.addEventListener('click', refreshQuizList);
  const quizSettings = loadQuizSettings();
  if (adminDom.timerModeManual) {
    adminDom.timerModeManual.checked = quizSettings.timerMode === 'manual';
    adminDom.timerModeManual.addEventListener('change', () => {
      if (adminDom.timerModeManual.checked) { quizSettings.timerMode = 'manual'; saveQuizSettings(quizSettings); }
    });
  }
  if (adminDom.timerModeAuto) {
    adminDom.timerModeAuto.checked = quizSettings.timerMode === 'auto';
    adminDom.timerModeAuto.addEventListener('change', () => {
      if (adminDom.timerModeAuto.checked) { quizSettings.timerMode = 'auto'; saveQuizSettings(quizSettings); }
    });
  }
  if (adminDom.keepTimeToggleAdmin) {
    adminDom.keepTimeToggleAdmin.checked = quizSettings.keepTimeOnPass === true;
    adminDom.keepTimeToggleAdmin.addEventListener('change', () => {
      quizSettings.keepTimeOnPass = adminDom.keepTimeToggleAdmin.checked;
      saveQuizSettings(quizSettings);
    });
  }
  if (adminDom.soundToggleAdmin) {
    adminDom.soundToggleAdmin.checked = quizSettings.sound !== false;
    adminDom.soundToggleAdmin.addEventListener('change', () => {
      quizSettings.sound = adminDom.soundToggleAdmin.checked;
      saveQuizSettings(quizSettings);
    });
  }
  if (adminDom.rebuildManifest) adminDom.rebuildManifest.addEventListener('click', async () => {
    try {
      setUploadStatus('Rebuilding manifest from files…', false);
      const manifest = await rebuildManifest();
      setUploadStatus(`Manifest rebuilt: ${manifest.quizzes.length} quizzes.`, false);
      await refreshQuizList();
    } catch (error) {
      setUploadStatus(error.message || 'Rebuild failed.', true);
    }
  });
  refreshQuizList();
  if (typeof showScreen === 'function') showScreen('admin');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initAdmin);
} else {
  initAdmin();
}

// Share parsing helpers with other scripts by attaching to window.
window.AdminQuiz = { parseFlatText, buildBankHtml, escapeHtml, slugify };
