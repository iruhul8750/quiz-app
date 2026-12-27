/* ==========================================================================
   Quiz Arena — app.js
   Vanilla JS quiz runner: HTML/DOCX parsing, Fisher-Yates shuffling,
   teams/passes/timer, scoring, autosave, results, and CSV export.

   No build step and no backend are required. mammoth.js is loaded from a CDN
   only when a .docx file is selected (with a fallback loader).
   ========================================================================== */

'use strict';

/* --------------------------------------------------------------------------
   Constants
   -------------------------------------------------------------------------- */

const STORAGE_SETTINGS = 'quizArena.settings.v1';
const STORAGE_GAME = 'quizArena.game.v1';
const STATE_VERSION = 1;
const MAX_QUESTIONS = 100;
const TIMER_SECONDS = 30;
const TEAMS = ['A', 'B', 'C'];
const TEAM_NAMES = { A: 'Team A', B: 'Team B', C: 'Team C' };
const OPTION_LETTERS = ['A', 'B', 'C', 'D'];
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB
const MAX_WARNINGS = 100;
const TICK_INTERVAL_MS = 200;

const DEFAULT_SETTINGS = {
  sound: true,
  keepTimeOnPass: false
};

/* --------------------------------------------------------------------------
   DOM and app state
   -------------------------------------------------------------------------- */

const dom = {};
let appState = null;
let uploadedQuestions = []; // all valid questions in the uploaded bank
let activeQuestions = []; // capped bank used by the current setup/review
let currentFile = null;
let parsedInfo = { warnings: [], skipped: 0, detected: 0, capped: false };
let selectedSubset = null;
let settings = loadSettings();
let timer = null;
let isParsing = false;
let toastTimer = null;

const questionsById = (state) => new Map((state.questions || []).map((question) => [question.id, question]));

/* --------------------------------------------------------------------------
   Small utilities
   -------------------------------------------------------------------------- */

function normalizeText(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(value, maxLength) {
  const text = normalizeText(value);
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function shuffleArray(items) {
  // Fisher-Yates: a fresh random order for the question bank.
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function randomSubset(items, count) {
  // Partial Fisher-Yates selection for the host's random subset.
  const copy = items.slice();
  const limit = Math.min(count, copy.length);
  for (let i = 0; i < limit; i += 1) {
    const j = i + Math.floor(Math.random() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, limit);
}

function nextTeam(team) {
  const index = TEAMS.indexOf(team);
  return TEAMS[(index + 1) % TEAMS.length];
}

function emptyStats() {
  return { correct: 0, wrong: 0, passes: 0, manual: 0 };
}

function zeroScores() {
  return { A: 0, B: 0, C: 0 };
}

function formatScore(value) {
  const number = Number(value) || 0;
  return number > 0 ? `+${number}` : String(number);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileExtension(fileName) {
  const parts = String(fileName || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

function clampInt(value, min, max) {
  return Math.min(max, Math.max(min, Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : min));
}

/* --------------------------------------------------------------------------
   Settings and localStorage
   -------------------------------------------------------------------------- */

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_SETTINGS);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      sound: parsed.sound !== false,
      keepTimeOnPass: parsed.keepTimeOnPass === true
    };
  } catch (error) {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(settings));
  } catch (error) {
    // Settings are optional; the quiz still works without storage.
  }
}

function saveState() {
  if (!appState) return;
  if (appState.current && appState.current.status === 'answering' && timer) {
    appState.current.timeRemainingMs = Math.max(0, timer.remaining);
  }
  if (appState.current) appState.current.savedAt = Date.now();
  appState.updatedAt = Date.now();
  try {
    localStorage.setItem(STORAGE_GAME, JSON.stringify(appState));
    setSaveStatus('Saved just now');
  } catch (error) {
    setSaveStatus('Auto-save unavailable', true);
  }
}

function clearSavedState() {
  try {
    localStorage.removeItem(STORAGE_GAME);
  } catch (error) {
    // Ignore storage failures.
  }
}

function setSaveStatus(message, isError = false) {
  if (dom.saveStatus) {
    dom.saveStatus.textContent = message;
    dom.saveStatus.classList.toggle('is-error', isError);
  }
  if (dom.saveStatusQuiz) {
    dom.saveStatusQuiz.textContent = message;
  }
}

function storageAvailable() {
  try {
    const key = '__quizArena_test__';
    localStorage.setItem(key, '1');
    localStorage.removeItem(key);
    return true;
  } catch (error) {
    return false;
  }
}

/* --------------------------------------------------------------------------
   Toast and screen navigation
   -------------------------------------------------------------------------- */

function showToast(message, duration = 2800) {
  if (!dom.toast) return;
  window.clearTimeout(toastTimer);
  dom.toast.textContent = message;
  dom.toast.classList.add('show');
  toastTimer = window.setTimeout(() => {
    dom.toast.classList.remove('show');
  }, duration);
}

function showScreen(name) {
  document.querySelectorAll('.screen').forEach((screen) => {
    screen.hidden = true;
  });
  const target = document.getElementById(`screen-${name}`);
  if (!target) return;
  target.hidden = false;
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
}

/* --------------------------------------------------------------------------
   Settings UI
   -------------------------------------------------------------------------- */

function updateSoundToggle() {
  if (dom.soundToggle) {
    dom.soundToggle.textContent = `Sound: ${settings.sound ? 'On' : 'Off'}`;
    dom.soundToggle.setAttribute('aria-pressed', String(settings.sound));
  }
  if (dom.soundToggleSetup) dom.soundToggleSetup.checked = settings.sound;
}

function syncSetupSettings() {
  if (dom.keepTimeToggleSetup) dom.keepTimeToggleSetup.checked = settings.keepTimeOnPass;
  if (dom.keepTimeToggleQuiz) dom.keepTimeToggleQuiz.checked = settings.keepTimeOnPass;
  updateSoundToggle();
}

function setKeepTimeOnPass(value) {
  settings.keepTimeOnPass = Boolean(value);
  if (appState) appState.settings = { ...settings };
  saveSettings();
  if (dom.keepTimeToggleSetup) dom.keepTimeToggleSetup.checked = settings.keepTimeOnPass;
  if (dom.keepTimeToggleQuiz) dom.keepTimeToggleQuiz.checked = settings.keepTimeOnPass;
  if (dom.passModeHint) {
    dom.passModeHint.textContent = settings.keepTimeOnPass
      ? 'The receiving team keeps any remaining time.'
      : 'A pass starts a fresh 30 seconds for the next team.';
  }
  saveState();
}

function setSoundEnabled(enabled) {
  settings.sound = Boolean(enabled);
  if (appState) appState.settings = { ...settings };
  saveSettings();
  updateSoundToggle();
  if (settings.sound) {
    ensureAudio();
    playTone(760, 0.06, 'sine', 0.025);
  }
}

/* --------------------------------------------------------------------------
   Parsing: HTML/DOCX to questions
   -------------------------------------------------------------------------- */

async function ensureMammoth() {
  if (window.mammoth && window.mammoth.convertToHtml) return window.mammoth;
  const sources = [
    'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js'
  ];
  let index = 0;
  return new Promise((resolve, reject) => {
    const loadNext = () => {
      if (index >= sources.length) {
        reject(new Error('Could not load mammoth.js from the CDN. Check your internet connection and try again.'));
        return;
      }
      const script = document.createElement('script');
      script.src = sources[index];
      index += 1;
      script.onload = () => {
        if (window.mammoth && window.mammoth.convertToHtml) resolve(window.mammoth);
        else loadNext();
      };
      script.onerror = loadNext;
      document.head.appendChild(script);
    };
    loadNext();
  });
}

async function parseQuestionFile(file, extension) {
  if (extension === 'docx') {
    const mammoth = await ensureMammoth();
    let result;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      result = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
      if (result.value && result.value.trim().length > 100) break;
    }
    const docxWarnings = (result.messages || [])
      .filter((message) => message && (message.type === 'warning' || message.type === 'error'))
      .map((message) => message.message)
      .filter(Boolean);
    if (!result.value || !result.value.trim()) {
      throw new Error('The DOCX file contains no readable content.');
    }
    const doc = new DOMParser().parseFromString(result.value, 'text/html');
    return parseQuestionsFromDocument(doc, 'docx', docxWarnings);
  }

  const text = await file.text();
  if (!text.trim()) throw new Error('That file is empty.');
  const doc = new DOMParser().parseFromString(text, 'text/html');
  return parseQuestionsFromDocument(doc, 'html', []);
}

function parseQuestionsFromDocument(doc, source, extraWarnings) {
  const structuredWarnings = [];
  const flatWarnings = [];
  const structured = parseStructuredQuestions(doc, structuredWarnings);
  const flat = parseFlatQuestions(doc, flatWarnings);

  let chosen;
  let warnings;
  if (structured.questions.length > 0 && (flat.questions.length === 0 || structured.questions.length >= flat.questions.length * 0.6)) {
    chosen = structured;
    warnings = structuredWarnings;
  } else if (flat.questions.length > 0) {
    chosen = flat;
    warnings = flatWarnings;
  } else {
    chosen = structured.questions.length >= flat.questions.length ? structured : flat;
    warnings = chosen === structured ? structuredWarnings : flatWarnings;
  }

  if (extraWarnings && extraWarnings.length) warnings.push(...extraWarnings);
  if (warnings.length > MAX_WARNINGS) warnings.splice(0, MAX_WARNINGS);
  return { questions: chosen.questions, warnings, skipped: chosen.skipped };
}

function getQuestionBlocks(doc) {
  const selectors = ['.quiz-question', '.mcq-question', '.question-block', '.question', '[data-question]'];
  const nodes = [...doc.querySelectorAll(selectors.join(','))];
  return [...new Set(nodes)];
}

function getOptionElements(block) {
  let nodes = [...block.querySelectorAll('.option, .choice, .answer-option, .option-label, [data-option]')];

  if (nodes.length === 0) {
    const lists = [...block.querySelectorAll('ul, ol')];
    const list = lists.find((candidate) => {
      const items = candidate.querySelectorAll('li');
      return items.length >= 2 && items.length <= 4;
    });
    if (list) nodes = [...list.querySelectorAll('li')];
  }

  if (nodes.length === 0) {
    nodes = [...block.querySelectorAll('li')]
      .filter((item) => item.querySelectorAll('li, .option, .choice').length === 0);
  }

  if (nodes.length === 0) {
    const radios = [...block.querySelectorAll('input[type="radio"]')];
    if (radios.length) {
      nodes = radios
        .map((input) => input.closest('label') || findLabelForInput(block, input))
        .filter(Boolean);
    }
  }

  if (nodes.length === 0) {
    nodes = [...block.children]
      .filter((child) => /^\s*[\(\[]?[A-Da-d][\)\]\.\-:]\s+\S/.test(child.textContent));
  }

  const unique = [...new Set(nodes)];
  return unique.filter((node) => !unique.some((other) => other !== node && other.contains(node)));
}

function findLabelForInput(block, input) {
  if (input.id) {
    const escaped = window.CSS && typeof window.CSS.escape === 'function' ? window.CSS.escape(input.id) : input.id;
    const label = block.querySelector(`label[for="${escaped}"]`);
    if (label) return label;
  }
  if (input.parentElement && input.parentElement.tagName === 'LABEL') return input.parentElement;
  return null;
}

function getBlockLines(block) {
  if (typeof block.innerText === 'string' && block.innerText.trim()) {
    return block.innerText.split(/\r?\n/);
  }
  const clone = block.cloneNode(true);
  clone.querySelectorAll('br').forEach((breakNode) => breakNode.replaceWith('\n'));
  clone.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, blockquote').forEach((element) => {
    if (element !== clone) element.append('\n');
  });
  return clone.textContent.split(/\r?\n/);
}

function getBlockLabel(block, index) {
  const numbered = block.querySelector('[data-question-number], .question-number');
  if (numbered) {
    const text = normalizeText(numbered.textContent);
    if (text) return `Question "${truncate(text, 50)}"`;
  }
  const text = truncate(block.textContent, 70);
  return `Question block ${index + 1}${text ? ` (${text})` : ''}`;
}

function getAnswerIndexFromBlock(block, optionNodes, optionTexts) {
  const explicitTarget = block.matches('[data-answer]') ? block : block.querySelector('[data-answer]');
  if (explicitTarget) {
    const raw = explicitTarget.getAttribute('data-answer') || explicitTarget.textContent;
    const index = parseAnswerValue(raw, optionTexts);
    if (index !== null) return index;
  }

  const answerTarget = block.matches('.answer-key, .correct-answer, [data-correct-index]')
    ? block
    : block.querySelector('.answer-key, .correct-answer, [data-correct-index]');
  if (answerTarget) {
    const index = parseAnswerValue(answerTarget.textContent, optionTexts);
    if (index !== null) return index;
  }

  const correctOption = optionNodes.find((node) =>
    node.matches('.correct, [correct="true"], [data-correct="true"]') ||
    (node.querySelector && node.querySelector('.correct, [correct="true"], [data-correct="true"]'))
  );
  if (correctOption) return optionNodes.indexOf(correctOption);

  const checkedRadio = block.querySelector('input[type="radio"]:checked');
  if (checkedRadio) {
    const label = checkedRadio.closest('label') || checkedRadio;
    const index = optionNodes.indexOf(label);
    if (index >= 0) return index;
  }

  const lines = getBlockLines(block);
  let fallback = null;
  lines.forEach((line) => {
    const match = line.match(/^\s*(?:correct\s+answer|answer|ans|key)\s*(?:is|:|=)?\s*[:\-–]?\s*(.+?)\s*$/i);
    if (!match) return;
    const index = parseAnswerValue(match[1], optionTexts);
    if (index !== null) fallback = index;
  });
  return fallback;
}

function getQuestionTextFromBlock(block, optionNodes) {
  const preferred = block.querySelector('[data-question-text], .question-text, .stem, .prompt, .question-title');
  if (preferred && preferred !== block) return cleanQuestionText(preferred.textContent);

  const clone = block.cloneNode(true);
  optionNodes.forEach((node) => node.remove());
  clone.querySelectorAll('[data-answer], .answer-key, .correct-answer, .answer').forEach((node) => node.remove());
  return cleanQuestionText(clone.textContent);
}

function cleanOptionText(value, index) {
  let text = normalizeText(value);
  const expected = OPTION_LETTERS[index];
  if (expected) {
    const marker = new RegExp(`^\\s*[\\(\[]?${expected}[\\)\\.\\-:]\\s+`, 'i');
    text = text.replace(marker, '');
  }
  return text.trim();
}

function cleanQuestionText(value) {
  let text = normalizeText(value);
  text = stripAnswerTail(text);
  text = text.replace(/^\s*question\s*\d{1,3}\s*[:.)\-:]\s*/i, '');
  text = text.replace(/^\s*\d{1,3}\s*[.)\-:]\s+/, '');
  return text.trim();
}

function stripAnswerTail(value) {
  return value.replace(
    /\s*(?:correct\s+answer|answer|ans|key)\s*(?:is|:|=)?\s*[:\-–]?\s*(?:[A-Da-d]|\d{1,2})\s*$/i,
    ''
  ).trim();
}

function parseStructuredQuestions(doc, warnings) {
  const blocks = getQuestionBlocks(doc);
  const questions = [];
  let skipped = 0;

  blocks.forEach((block, index) => {
    const label = getBlockLabel(block, index);
    const optionNodes = getOptionElements(block);
    if (optionNodes.length === 0) {
      skipped += 1;
      warnings.push(`${label} has no options; 2–4 are supported. Skipped.`);
      return;
    }

    if (optionNodes.length < 2 || optionNodes.length > 4) {
      skipped += 1;
      warnings.push(`${label} has ${optionNodes.length} options; 2–4 are supported. Skipped.`);
      return;
    }

    const optionTexts = optionNodes.map((node, optionIndex) => cleanOptionText(node.textContent, optionIndex));
    const answerIndex = getAnswerIndexFromBlock(block, optionNodes, optionTexts);
    if (answerIndex === null) {
      skipped += 1;
      warnings.push(`${label} is missing a detectable answer. Add data-answer, class="correct", or an "Answer: X" line. Skipped.`);
      return;
    }

    const text = getQuestionTextFromBlock(block, optionNodes);
    if (!text) {
      skipped += 1;
      warnings.push(`${label} has no readable question text. Skipped.`);
      return;
    }

    if (optionTexts.some((option) => option.length === 0)) {
      skipped += 1;
      warnings.push(`${label} contains an empty option. Skipped.`);
      return;
    }

    questions.push({ text, options: optionTexts, answerIndex });
  });

  // Nested wrappers can produce the same question more than once; keep the first copy.
  const seen = new Set();
  const uniqueQuestions = [];
  questions.forEach((question) => {
    const key = `${question.text}\u0000${question.options.join('\u0001')}\u0000${question.answerIndex}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueQuestions.push(question);
    }
  });

  return { questions: uniqueQuestions, skipped };
}

function getDocumentText(doc) {
  const body = doc.body;
  if (!body) return '';
  if (typeof body.innerText === 'string' && body.innerText.trim()) {
    const inner = body.innerText;
    if (inner.includes('\n')) return inner;
  }

  const clone = body.cloneNode(true);
  clone.querySelectorAll('br').forEach((breakNode) => breakNode.replaceWith('\n'));
  clone.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, blockquote, pre').forEach((element) => {
    if (element !== clone) element.append('\n');
  });
  return clone.textContent;
}

function isQuestionStart(line) {
  if (/^\s*question\s*\d{0,3}\s*[:.)\-:]\s*\S/i.test(line)) return true;
  return /^\s*(?:q\s*)?\d{1,3}\s*[.)\-:]\s+\S/i.test(line);
}

function splitOptionSegments(line) {
  // Matches A) / B. / (C) / D: at the start or after whitespace, with content after.
  const markerRe = /(^|\s)([\(\[]?([A-Da-d])[\)\]\.\-:]\s+)(?=\S)/g;
  const matches = [...line.matchAll(markerRe)];
  if (matches.length === 0) return [{ letter: null, text: line }];

  const segments = [];
  if (matches[0].index > 0) segments.push({ letter: null, text: line.slice(0, matches[0].index) });
  matches.forEach((match, index) => {
    const start = match.index + match[1].length + match[2].length;
    const end = index + 1 < matches.length ? matches[index + 1].index : line.length;
    segments.push({ letter: match[3].toUpperCase(), text: line.slice(start, end) });
  });
  return segments.map((segment) => ({ ...segment, text: segment.text.trim() }));
}

function parseFlatQuestions(doc, warnings) {
  const lines = getDocumentText(doc)
    .split(/\r?\n/)
    .map((line) => normalizeText(line))
    .filter((line) => line.length > 0);

  const starts = [];
  lines.forEach((line, index) => {
    if (isQuestionStart(line)) starts.push(index);
  });
  if (starts.length === 0) return { questions: [], skipped: 0 };

  const questions = [];
  let skipped = 0;

  starts.forEach((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    const blockLines = lines.slice(start, end);
    const parsed = parseFlatBlock(blockLines, index + 1, warnings);
    if (parsed) questions.push(parsed);
    else skipped += 1;
  });

  return { questions, skipped };
}

function parseFlatBlock(lines, blockNumber, warnings) {
  const optionEntries = [];
  const questionParts = [];
  let answerValue = null;

  lines.forEach((line) => {
    const answerMatch = line.match(/^\s*(?:correct\s+answer|answer|ans|key)\s*(?:is|:|=)?\s*[:\-–]?\s*(.+?)\s*$/i);
    if (answerMatch) {
      answerValue = answerMatch[1];
      return;
    }

    const segments = splitOptionSegments(line);
    if (segments.some((segment) => segment.letter)) {
      segments.forEach((segment) => {
        if (segment.letter) optionEntries.push({ letter: segment.letter, text: segment.text });
        else if (segment.text) questionParts.push(segment.text);
      });
    } else {
      questionParts.push(line);
    }
  });

  const letters = optionEntries.map((entry) => entry.letter);
  const expected = optionEntries.map((_, index) => OPTION_LETTERS[index]);
  if (optionEntries.length < 2 || optionEntries.length > 4) {
    warnings.push(`Question ${blockNumber} has ${optionEntries.length} options; 2–4 are supported. Skipped.`);
    return null;
  }
  if (letters.join('') !== expected.join('')) {
    warnings.push(`Question ${blockNumber} does not use options A–D in order. Skipped.`);
    return null;
  }

  const options = optionEntries.map((entry) => normalizeText(entry.text));
  if (options.some((option) => option.length === 0)) {
    warnings.push(`Question ${blockNumber} contains an empty option. Skipped.`);
    return null;
  }

  if (!answerValue) {
    warnings.push(`Question ${blockNumber} is missing an answer key (for example, "Answer: B"). Skipped.`);
    return null;
  }

  const answerIndex = parseAnswerValue(answerValue, options);
  if (answerIndex === null) {
    warnings.push(`Question ${blockNumber} has an answer key that cannot be matched to its options. Skipped.`);
    return null;
  }

  let questionText = questionParts.join(' ');
  questionText = cleanQuestionText(questionText);
  if (!questionText) {
    warnings.push(`Question ${blockNumber} has no readable question text. Skipped.`);
    return null;
  }

  return { text: questionText, options, answerIndex };
}

// parseAnswerValue needs the option texts to resolve answer keys.
function parseAnswerValue(value, options) {
  const raw = normalizeText(value);
  if (!raw) return null;

  const optionMatch = raw.match(/^(?:option\s+)?[\(\[]?([A-Da-d])[\)\]\.\-:]?(?=\s|$|[.):-])/i);
  if (optionMatch) {
    const index = optionMatch[1].toUpperCase().charCodeAt(0) - 65;
    return index >= 0 && index < options.length ? index : null;
  }

  const numberMatch = raw.match(/^(\d{1,2})(?:\s*[.)\-:]\s*|\s*$)/);
  if (numberMatch) {
    const index = Number(numberMatch[1]) - 1;
    return index >= 0 && index < options.length ? index : null;
  }

  const cleaned = raw
    .replace(/^(?:option\s+)?[\(\[]?([A-Da-d])[\)\]\.\-:]\s*/i, '')
    .trim();
  if (!cleaned) return null;

  const exact = options.findIndex((option) => option === cleaned);
  if (exact >= 0) return exact;

  const folded = cleaned.toLowerCase();
  const starts = options.findIndex((option) => option.toLowerCase().startsWith(folded));
  if (starts >= 0) return starts;

  return options.findIndex((option) => folded.includes(option.toLowerCase()) && option.length > 3);
}

/* --------------------------------------------------------------------------
   Upload flow, review screen, and game setup
   -------------------------------------------------------------------------- */

async function handleFile(file) {
  if (!file || isParsing) return;
  clearUploadError();

  const extension = getFileExtension(file.name);
  if (!['docx', 'html', 'htm'].includes(extension)) {
    showUploadError('Unsupported file type. Please upload a .html, .htm, or .docx file.');
    return;
  }
  if (file.size === 0) {
    showUploadError('That file is empty. Choose a valid question file.');
    return;
  }
  if (file.size > MAX_FILE_SIZE) {
    showUploadError('That file is larger than the 20 MB limit. Choose a smaller question file.');
    return;
  }

  setParsingStatus(true, file.name);
  try {
    const result = await parseQuestionFile(file, extension);
    if (!result.questions || result.questions.length === 0) {
      const reason = result.warnings && result.warnings.length
        ? result.warnings[0]
        : 'No valid questions were found in that file.';
      throw new Error(`${reason} Try the sample templates or check the format guide.`);
    }

    const detected = result.questions.length;
    const capped = detected > MAX_QUESTIONS;
    const active = capped ? result.questions.slice(0, MAX_QUESTIONS) : result.questions.slice();
    active.forEach((question, index) => {
      if (!question.id) question.id = `q${index + 1}`;
    });

    // Changing files supersedes any saved game from the previous bank.
    if (appState) {
      clearSavedState();
      appState = null;
    }

    uploadedQuestions = result.questions.slice();
    activeQuestions = active;
    currentFile = { name: file.name, size: file.size, ext: extension };
    parsedInfo = {
      warnings: result.warnings.slice(),
      skipped: result.skipped,
      detected,
      capped
    };
    selectedSubset = activeQuestions.length;

    updateSetupFileUI();
    renderReview();
    showScreen('review');
    showToast(
      capped
        ? `${detected} questions detected. Capped at the maximum limit of ${MAX_QUESTIONS} questions.`
        : `${activeQuestions.length} question${activeQuestions.length === 1 ? '' : 's'} parsed and ready.`,
      capped ? 5000 : 3200
    );
  } catch (error) {
    showUploadError(error && error.message ? error.message : 'Could not parse that file.');
  } finally {
    isParsing = false;
    setParsingStatus(false);
  }
}

function showUploadError(message) {
  if (!dom.uploadError) return;
  dom.uploadError.textContent = message;
  dom.uploadError.hidden = false;
  if (dom.uploadError.scrollIntoView) {
    dom.uploadError.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function clearUploadError() {
  if (!dom.uploadError) return;
  dom.uploadError.textContent = '';
  dom.uploadError.hidden = true;
}

function setParsingStatus(show, fileName = '') {
  isParsing = Boolean(show);
  if (!dom.parsingStatus) return;
  dom.parsingStatus.hidden = !show;
  if (show) {
    dom.parsingStatus.innerHTML = '<span class="spinner" aria-hidden="true"></span><span></span>';
    const text = dom.parsingStatus.lastElementChild;
    if (text) text.textContent = fileName ? `Parsing ${fileName}…` : 'Parsing your question file…';
    if (dom.fileInput) dom.fileInput.disabled = true;
  } else if (dom.fileInput) {
    dom.fileInput.disabled = false;
  }
}

function updateHeader() {
  const hasContent = Boolean(appState) || parsedInfo.detected > 0 || Boolean(currentFile);
  if (dom.resetSaved) dom.resetSaved.hidden = !hasContent;
}

function updateSetupFileUI() {
  if (!dom.dropZone) return;
  if (currentFile) {
    dom.dropZone.classList.add('has-file');
    if (dom.dropTitle) dom.dropTitle.textContent = 'Click to replace your question file';
    if (dom.dropHint) dom.dropHint.textContent = 'The current file is loaded. Choose a new file to re-parse it.';
    if (dom.fileMeta) {
      dom.fileMeta.hidden = false;
      dom.fileMeta.textContent = `${currentFile.name} • ${currentFile.size ? formatBytes(currentFile.size) : 'unknown size'} • ${activeQuestions.length} active of ${parsedInfo.detected} detected`;
    }
    if (dom.setupFileHint) dom.setupFileHint.textContent = `${currentFile.name} loaded — ${activeQuestions.length} active question${activeQuestions.length === 1 ? '' : 's'}.`;
    if (dom.backToReview) dom.backToReview.hidden = false;
  } else {
    dom.dropZone.classList.remove('has-file');
    if (dom.dropTitle) dom.dropTitle.textContent = 'Drag & drop a file here, or click to browse';
    if (dom.dropHint) dom.dropHint.textContent = 'HTML and DOCX are parsed locally in your browser.';
    if (dom.fileMeta) {
      dom.fileMeta.hidden = true;
      dom.fileMeta.textContent = '';
    }
    if (dom.setupFileHint) dom.setupFileHint.textContent = 'No file loaded yet.';
    if (dom.backToReview) dom.backToReview.hidden = true;
  }
}

function resetUploadUI() {
  if (!dom.dropZone) return;
  dom.dropZone.classList.remove('has-file', 'dragover');
  if (dom.dropTitle) dom.dropTitle.textContent = 'Drag & drop a file here, or click to browse';
  if (dom.dropHint) dom.dropHint.textContent = 'HTML and DOCX are parsed locally in your browser.';
  if (dom.fileMeta) {
    dom.fileMeta.hidden = true;
    dom.fileMeta.textContent = '';
  }
  if (dom.setupFileHint) dom.setupFileHint.textContent = 'No file loaded yet.';
  if (dom.backToReview) dom.backToReview.hidden = true;
  if (dom.fileInput) dom.fileInput.value = '';
  clearUploadError();
  if (dom.parsingStatus) dom.parsingStatus.hidden = true;
  isParsing = false;
}

function renderReview() {
  if (!currentFile) return;
  const detected = parsedInfo.detected || activeQuestions.length;
  const capped = parsedInfo.capped;
  const skipped = parsedInfo.skipped;

  if (dom.reviewTitle) dom.reviewTitle.textContent = currentFile.name;
  if (dom.reviewSubtitle) {
    dom.reviewSubtitle.textContent = `${detected} valid question${detected === 1 ? '' : 's'} parsed from ${currentFile.name}.`;
  }
  if (dom.validCount) dom.validCount.textContent = String(detected);
  if (dom.activeCount) dom.activeCount.textContent = String(activeQuestions.length);
  if (dom.skippedCount) dom.skippedCount.textContent = String(skipped);
  if (dom.limitCount) dom.limitCount.textContent = String(MAX_QUESTIONS);

  if (dom.capBanner) {
    dom.capBanner.hidden = !capped;
    if (capped && dom.capBannerText) {
      let text = `${detected} questions detected. Capped at the maximum limit of ${MAX_QUESTIONS} questions.`;
      if (skipped > 0) {
        text += ` ${skipped} question${skipped === 1 ? '' : 's'} skipped due to formatting issues.`;
      }
      dom.capBannerText.textContent = text;
    }
  }

  if (dom.reviewSuccess) {
    dom.reviewSuccess.hidden = false;
    if (dom.reviewSuccessText) {
      dom.reviewSuccessText.textContent = `${activeQuestions.length} active question${activeQuestions.length === 1 ? '' : 's'} will be played${capped ? ` after the ${MAX_QUESTIONS}-question cap` : ''}.`;
    }
  }

  const warnings = parsedInfo.warnings.slice();
  if (dom.warningsBox) {
    dom.warningsBox.hidden = warnings.length === 0;
  }
  if (dom.warningsCount) {
    dom.warningsCount.textContent = `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`;
  }
  if (dom.warningsList) {
    dom.warningsList.replaceChildren(...warnings.map((warning) => {
      const item = document.createElement('li');
      item.textContent = warning;
      return item;
    }));
  }

  renderSubsetOptions();
  if (dom.quizMeta) updateStartMeta();
  if (dom.startQuiz) dom.startQuiz.disabled = activeQuestions.length === 0;
  updateSetupFileUI();
}

function renderSubsetOptions() {
  if (!dom.subsetOptions) return;
  const counts = new Set([activeQuestions.length]);
  const candidates = [10, 20, 30, 40, Math.max(2, Math.ceil(activeQuestions.length / 2))];
  candidates.forEach((count) => {
    if (count > 0 && count < activeQuestions.length) counts.add(count);
  });
  const sortedCounts = [...counts].sort((a, b) => a - b);

  if (selectedSubset === null || !sortedCounts.includes(selectedSubset)) {
    selectedSubset = activeQuestions.length;
  }

  dom.subsetOptions.replaceChildren(...sortedCounts.map((count) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'subset-option';
    button.dataset.count = String(count);
    const isAll = count === activeQuestions.length;
    button.setAttribute('aria-pressed', String(count === selectedSubset));

    const strong = document.createElement('strong');
    strong.textContent = isAll ? `All ${count}` : `Random ${count}`;
    const small = document.createElement('small');
    small.textContent = isAll
      ? `Play all ${count} question${count === 1 ? '' : 's'}`
      : `Random ${count} of ${activeQuestions.length}, shuffled`;
    button.append(strong, small);

    button.addEventListener('click', () => {
      selectedSubset = count;
      [...dom.subsetOptions.children].forEach((child) => {
        if (child instanceof HTMLButtonElement) {
          child.setAttribute('aria-pressed', String(Number(child.dataset.count) === count));
        }
      });
      updateStartMeta();
    });
    return button;
  }));

  updateStartMeta();
}

function updateStartMeta() {
  if (!dom.quizMeta || !dom.startQuiz) return;
  const count = clampInt(selectedSubset ?? activeQuestions.length, 1, activeQuestions.length || 1);
  const isAll = count === activeQuestions.length;
  dom.quizMeta.textContent = `${count} question${count === 1 ? '' : 's'} · ${isAll ? 'all active questions' : 'random subset'} · shuffled once · no repeats`;
  dom.startQuiz.textContent = 'Start Quiz';
}

function startGame() {
  if (!activeQuestions.length) return;
  const count = clampInt(selectedSubset ?? activeQuestions.length, 1, activeQuestions.length);
  const bank = count === activeQuestions.length
    ? activeQuestions.slice()
    : randomSubset(activeQuestions, count);

  bank.forEach((question, index) => {
    if (!question.id) question.id = `q${index + 1}`;
  });
  shuffleArray(bank);

  appState = {
    version: STATE_VERSION,
    phase: 'quiz',
    fileName: currentFile ? currentFile.name : 'quiz',
    fileExt: currentFile ? currentFile.ext : 'html',
    questions: bank,
    order: bank.map((question) => question.id),
    cursor: 0,
    askedIds: [],
    scores: zeroScores(),
    stats: { A: emptyStats(), B: emptyStats(), C: emptyStats() },
    history: [],
    current: null,
    settings: { ...settings },
    endedEarly: false,
    startedAt: Date.now(),
    updatedAt: Date.now()
  };

  if (dom.quizFileName) dom.quizFileName.textContent = appState.fileName;
  if (dom.quizMetaShort) dom.quizMetaShort.textContent = `${bank.length} questions`;
  if (dom.saveStatusQuiz) dom.saveStatusQuiz.textContent = '';
  presentQuestionAt(0);
  saveState();
  showScreen('quiz');
  showToast(`Game started with ${bank.length} question${bank.length === 1 ? '' : 's'}.`);
}

/* --------------------------------------------------------------------------
   Game flow
   -------------------------------------------------------------------------- */

function getCurrentQuestion() {
  if (!appState || !appState.current) return null;
  return appState.questions.find((question) => question.id === appState.current.id) || null;
}

function presentQuestionAt(index, startingTeam = TEAMS[index % TEAMS.length]) {
  if (!appState) return;
  const id = appState.order[index];
  const question = appState.questions.find((item) => item.id === id);
  if (!question) {
    finishQuiz();
    return;
  }

  if (!appState.askedIds.includes(id)) appState.askedIds.push(id);

  appState.cursor = index;
  appState.current = {
    id,
    orderIndex: index,
    questionNumber: index + 1,
    originalTeam: startingTeam,
    activeTeam: startingTeam,
    passCount: 0,
    passedTo: null,
    selectedIndex: null,
    status: 'answering',
    points: 0,
    correct: false,
    revealed: false,
    timeRemainingMs: TIMER_SECONDS * 1000,
    savedAt: Date.now()
  };

  renderQuiz();
  startTimer(TIMER_SECONDS * 1000);
  saveState();
}

function renderQuiz() {
  if (!appState || !appState.current) return;
  const question = getCurrentQuestion();
  if (!question) {
    finishQuiz();
    return;
  }

  const current = appState.current;
  if (dom.questionCounter) dom.questionCounter.textContent = String(current.questionNumber);
  if (dom.questionTotal) dom.questionTotal.textContent = String(appState.order.length);
  if (dom.questionText) dom.questionText.textContent = question.text;
  if (dom.quizFileName) dom.quizFileName.textContent = appState.fileName || 'quiz';
  if (dom.quizMetaShort) dom.quizMetaShort.textContent = `${appState.order.length} question${appState.order.length === 1 ? '' : 's'}`;

  renderOptions(question, current);
  renderTeams();
  renderPassChain();
  renderHostControls();
  renderFeedback();
  updateTimerUI();
  updateProgress();
}

function renderOptions(question, current) {
  if (!dom.optionsList) return;
  const fragment = document.createDocumentFragment();

  question.options.forEach((text, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'option';
    button.dataset.index = String(index);

    const letter = document.createElement('span');
    letter.className = 'option-letter';
    letter.textContent = OPTION_LETTERS[index] || String(index + 1);

    const label = document.createElement('span');
    label.className = 'option-text';
    label.textContent = text;

    button.append(letter, label);

    if (current.status === 'resolved') {
      button.disabled = true;
      if (index === question.answerIndex) button.classList.add('correct');
      if (current.selectedIndex === index && index !== question.answerIndex) button.classList.add('wrong');
    } else if (current.status === 'timeUp') {
      button.disabled = true;
      button.classList.add('locked');
    } else {
      button.addEventListener('click', () => selectOption(index));
    }

    fragment.append(button);
  });

  dom.optionsList.replaceChildren(fragment);
}

function renderTeams() {
  if (!dom.teamCards) return;
  const current = appState.current;
  const activeTeam = current && current.status !== 'resolved' ? current.activeTeam : null;

  if (dom.activeTeamBadge) {
    dom.activeTeamBadge.className = `team-badge${activeTeam ? ` team-${activeTeam.toLowerCase()}` : ''}`;
    dom.activeTeamBadge.textContent = activeTeam ? `${TEAM_NAMES[activeTeam]}'s turn` : 'Question complete';
  }

  dom.teamCards.replaceChildren(...TEAMS.map((team) => {
    const stats = appState.stats[team] || emptyStats();
    const score = appState.scores[team] || 0;
    const card = document.createElement('div');
    card.className = `team-card team-${team.toLowerCase()}${activeTeam === team ? ' active' : ''}`;

    const identity = document.createElement('div');
    identity.className = 'team-identity';

    const dot = document.createElement('span');
    dot.className = 'team-dot';
    dot.setAttribute('aria-hidden', 'true');

    const copy = document.createElement('div');
    copy.className = 'team-copy';

    const nameRow = document.createElement('div');
    nameRow.className = 'team-name';
    const name = document.createElement('span');
    name.textContent = TEAM_NAMES[team];
    nameRow.append(name);
    if (activeTeam === team) {
      const turn = document.createElement('span');
      turn.className = 'turn-pill';
      turn.textContent = 'Turn';
      nameRow.append(turn);
    }

    const meta = document.createElement('div');
    meta.className = 'team-meta';
    meta.textContent = `${stats.correct} correct · ${stats.wrong} wrong · ${stats.passes} passes`;

    copy.append(nameRow, meta);
    identity.append(dot, copy);

    const scoreRow = document.createElement('div');
    scoreRow.className = 'team-score';

    const scoreValue = document.createElement('strong');
    scoreValue.className = `score${score < 0 ? ' negative' : ''}`;
    scoreValue.textContent = formatScore(score);

    const tools = document.createElement('div');
    tools.className = 'score-tools';

    const minus = document.createElement('button');
    minus.type = 'button';
    minus.dataset.team = team;
    minus.dataset.delta = '-1';
    minus.textContent = '-1';
    minus.setAttribute('aria-label', `Subtract 1 point from ${TEAM_NAMES[team]}`);

    const plus = document.createElement('button');
    plus.type = 'button';
    plus.dataset.team = team;
    plus.dataset.delta = '1';
    plus.textContent = '+1';
    plus.setAttribute('aria-label', `Add 1 point to ${TEAM_NAMES[team]}`);

    tools.append(minus, plus);
    scoreRow.append(scoreValue, tools);
    card.append(identity, scoreRow);
    return card;
  }));
}

function renderPassChain() {
  if (!dom.passChain || !appState.current) return;
  const current = appState.current;
  const order = [current.originalTeam];
  const passes = Math.min(current.passCount, 2);
  for (let i = 0; i < passes; i += 1) order.push(nextTeam(order[i]));

  if (current.passCount === 0) {
    dom.passChain.textContent = `Original: ${TEAM_NAMES[current.originalTeam]}`;
  } else if (current.passCount === 1) {
    dom.passChain.textContent = `Original: ${TEAM_NAMES[order[0]]} → Passed to: ${TEAM_NAMES[order[1]]} (1/3)`;
  } else if (current.passCount === 2) {
    dom.passChain.textContent = `Original: ${TEAM_NAMES[order[0]]} → Passed to: ${TEAM_NAMES[order[1]]} → ${TEAM_NAMES[order[2]]} (2/3)`;
  } else {
    dom.passChain.textContent = `Original: ${TEAM_NAMES[order[0]]} → Passed to: ${TEAM_NAMES[order[1]]} → ${TEAM_NAMES[order[2]]} · All passed`;
  }
}

function renderHostControls() {
  if (!appState.current) return;
  const current = appState.current;
  const resolved = current.status === 'resolved';
  const timeUp = current.status === 'timeUp';
  const done = resolved || current.status === 'revealed' || current.status === 'all-passed';

  if (dom.passButton) dom.passButton.disabled = done;
  if (dom.revealButton) dom.revealButton.disabled = done;
  if (dom.nextQuestion) {
    dom.nextQuestion.hidden = !done;
    dom.nextQuestion.textContent = appState.cursor === appState.order.length - 1 ? 'See Results' : 'Next Question';
  }

  if (dom.hostPrompt) {
    dom.hostPrompt.hidden = !timeUp;
    if (timeUp && dom.hostPromptText) {
      dom.hostPromptText.textContent = `${TEAM_NAMES[current.activeTeam]}'s time has expired. Pass to ${TEAM_NAMES[nextTeam(current.activeTeam)]} or reveal the answer.`;
    }
  }
  if (dom.timeUpBanner) {
    dom.timeUpBanner.hidden = !timeUp;
    if (timeUp) {
      dom.timeUpBanner.textContent = `Time's up — ${TEAM_NAMES[current.activeTeam]}. Pass to ${TEAM_NAMES[nextTeam(current.activeTeam)]} or reveal the answer.`;
    }
  }

  if (dom.keepTimeToggleQuiz) dom.keepTimeToggleQuiz.checked = settings.keepTimeOnPass;
  if (dom.passModeHint) {
    dom.passModeHint.textContent = settings.keepTimeOnPass
      ? 'The receiving team keeps any remaining time.'
      : 'A pass starts a fresh 30 seconds for the next team.';
  }
}

function renderFeedback() {
  if (!dom.feedback || !appState.current) return;
  const current = appState.current;
  if (current.status === 'answering' || current.status === 'timeUp') {
    dom.feedback.className = 'feedback';
    dom.feedback.textContent = '';
    return;
  }

  const question = getCurrentQuestion();
  const answerText = question ? `${OPTION_LETTERS[question.answerIndex] || '?'}) ${question.options[question.answerIndex] || ''}` : '—';

  if (current.correct) {
    setFeedback('correct', 'Correct! +2', `${TEAM_NAMES[current.activeTeam]} answered.`);
  } else if (current.status === 'all-passed') {
    setFeedback('neutral', 'All three teams passed. 0 points.', `Correct answer: ${answerText}`);
  } else if (current.status === 'revealed') {
    setFeedback('neutral', 'Answer revealed. 0 points.', `Correct answer: ${answerText}`);
  } else {
    setFeedback('wrong', 'Incorrect. -1', `Correct answer: ${answerText}`);
  }
}

function setFeedback(type, title, detail) {
  if (!dom.feedback) return;
  dom.feedback.className = `feedback show ${type}`;
  dom.feedback.replaceChildren();

  const strong = document.createElement('strong');
  strong.textContent = title;
  dom.feedback.append(strong);

  if (detail) {
    const detailElement = document.createElement('div');
    detailElement.className = 'feedback-detail';
    detailElement.textContent = detail;
    dom.feedback.append(detailElement);
  }
}

function updateTimerUI() {
  if (!dom.timerBox || !appState.current) return;
  const current = appState.current;

  if (current.status === 'answering') {
    const remainingMs = timer && timer.running ? timer.remaining : Math.max(0, current.timeRemainingMs || 0);
    const seconds = Math.ceil(remainingMs / 1000);
    if (dom.timerText) dom.timerText.textContent = String(Math.min(TIMER_SECONDS, seconds));
    if (dom.timerMode) dom.timerMode.textContent = 'Answer';
    if (dom.timerHint) {
      dom.timerHint.textContent = seconds > 0 && seconds <= 5
        ? 'Hurry up — time is almost up'
        : `${TIMER_SECONDS} seconds to answer`;
    }
    dom.timerBox.classList.toggle('warning', seconds > 0 && seconds <= 10);
    dom.timerBox.classList.remove('danger', 'resolved');
    if (dom.timerBar) {
      dom.timerBar.style.width = `${Math.max(0, Math.min(100, (remainingMs / (TIMER_SECONDS * 1000)) * 100))}%`;
    }
    return;
  }

  if (current.status === 'timeUp') {
    if (dom.timerText) dom.timerText.textContent = '00';
    if (dom.timerMode) dom.timerMode.textContent = "Time's up";
    if (dom.timerHint) dom.timerHint.textContent = 'Options locked — host decision required';
    dom.timerBox.classList.add('danger');
    dom.timerBox.classList.remove('warning', 'resolved');
    if (dom.timerBar) dom.timerBar.style.width = '0%';
    return;
  }

  if (dom.timerText) dom.timerText.textContent = '00';
  if (dom.timerMode) dom.timerMode.textContent = 'Complete';
  if (dom.timerHint) dom.timerHint.textContent = 'Question closed';
  dom.timerBox.classList.remove('warning', 'danger');
  dom.timerBox.classList.add('resolved');
  if (dom.timerBar) dom.timerBar.style.width = '0%';
}

function updateProgress() {
  if (!dom.quizProgressBar || !appState) return;
  const total = appState.order.length;
  const completed = appState.current && appState.current.status === 'resolved'
    ? appState.cursor + 1
    : appState.cursor;
  const percent = total > 0 ? Math.max(0, Math.min(100, (completed / total) * 100)) : 0;
  dom.quizProgressBar.style.width = `${percent}%`;
  if (dom.quizProgress) dom.quizProgress.setAttribute('aria-valuenow', String(Math.round(percent)));
}

function startTimer(durationMs) {
  stopTimer();
  const duration = Math.max(0, durationMs);
  timer = {
    deadline: Date.now() + duration,
    remaining: duration,
    running: true,
    lastSecond: duration > 0 ? Math.ceil(duration / 1000) : 0,
    intervalId: null
  };
  updateTimerUI();

  if (duration <= 0) {
    handleTimeUp();
    return;
  }

  timer.intervalId = window.setInterval(() => {
    if (!timer || !timer.running) return;
    const remaining = Math.max(0, timer.deadline - Date.now());
    if (remaining !== timer.remaining) {
      timer.remaining = remaining;
      updateTimerUI();
      const second = Math.ceil(remaining / 1000);
      if (second !== timer.lastSecond) {
        timer.lastSecond = second;
        if (second > 0 && second <= 5) playTick();
        saveTimerProgress();
      }
    }
    if (remaining <= 0) {
      stopTimer();
      handleTimeUp();
    }
  }, TICK_INTERVAL_MS);
}

function stopTimer() {
  if (timer && timer.intervalId) window.clearInterval(timer.intervalId);
  timer = null;
}

function saveTimerProgress() {
  if (!appState || !appState.current || !timer) return;
  appState.current.timeRemainingMs = Math.max(0, timer.remaining);
  appState.current.savedAt = Date.now();
  saveState();
}

function handleTimeUp() {
  if (!appState || !appState.current) return;
  const current = appState.current;
  if (current.status !== 'answering') return;

  stopTimer();
  current.status = 'timeUp';
  current.timeRemainingMs = 0;
  current.selectedIndex = null;
  current.correct = false;
  current.revealed = false;
  renderQuiz();
  saveState();
  playBuzzer();
  showToast("Time's up. The host can pass or reveal the answer.", 3800);
}

function selectOption(index) {
  if (!appState || !appState.current) return;
  const current = appState.current;
  if (current.status !== 'answering') return;

  const question = getCurrentQuestion();
  if (!question) return;

  const isCorrect = index === question.answerIndex;
  current.status = 'resolved';
  current.selectedIndex = index;
  current.correct = isCorrect;
  current.points = isCorrect ? 2 : -1;
  current.revealed = true;
  current.timeRemainingMs = 0;

  if (isCorrect) appState.stats[current.activeTeam].correct += 1;
  else appState.stats[current.activeTeam].wrong += 1;
  appState.scores[current.activeTeam] += current.points;

  appState.history.push({
    id: question.id,
    questionNumber: current.questionNumber,
    text: question.text,
    answerIndex: question.answerIndex,
    team: current.activeTeam,
    points: current.points,
    correct: isCorrect,
    passCount: current.passCount,
    status: 'answered'
  });

  stopTimer();
  renderQuiz();
  saveState();
  playResultTone(isCorrect);
  showToast(`${TEAM_NAMES[current.activeTeam]}: ${isCorrect ? 'correct +2' : 'wrong -1'}.`);
}

function revealAnswer() {
  if (!appState || !appState.current) return;
  const current = appState.current;
  if (current.status === 'resolved') return;

  const question = getCurrentQuestion();
  current.status = 'revealed';
  current.revealed = true;
  current.selectedIndex = null;
  current.correct = false;
  current.points = 0;
  current.timeRemainingMs = 0;

  appState.history.push({
    id: question ? question.id : current.id,
    questionNumber: current.questionNumber,
    text: question ? question.text : '',
    answerIndex: question ? question.answerIndex : null,
    team: null,
    points: 0,
    correct: false,
    passCount: current.passCount,
    status: 'revealed'
  });

  stopTimer();
  renderQuiz();
  saveState();
  showToast('Answer revealed. No points awarded.');
}

function passQuestion() {
  if (!appState || !appState.current) return;
  const current = appState.current;
  if (current.status === 'resolved') return;

  const question = getCurrentQuestion();
  const team = current.activeTeam;
  appState.stats[team].passes += 1;
  current.passCount += 1;
  current.selectedIndex = null;
  current.correct = false;
  current.points = 0;

  if (current.passCount >= 3) {
    current.activeTeam = team;
    current.status = 'resolved';
    current.revealed = true;
    current.timeRemainingMs = 0;

    appState.history.push({
      id: question ? question.id : current.id,
      questionNumber: current.questionNumber,
      text: question ? question.text : '',
      answerIndex: question ? question.answerIndex : null,
      team: null,
      points: 0,
      correct: false,
      passCount: 3,
      status: 'all-passed'
    });

    stopTimer();
    renderQuiz();
    saveState();
    playResultTone(false);
    showToast('All three teams passed. Answer revealed — 0 points.');
    return;
  }

  const next = nextTeam(team);
  current.passedTo = next;
  current.activeTeam = next;

  if (current.status === 'timeUp' || !settings.keepTimeOnPass || current.timeRemainingMs <= 0) {
    current.timeRemainingMs = TIMER_SECONDS * 1000;
  }
  current.status = 'answering';

  startTimer(current.timeRemainingMs);
  renderQuiz();
  saveState();
  playPassTone();
  showToast(`Passed to ${TEAM_NAMES[next]}. ${Math.ceil(current.timeRemainingMs / 1000)} seconds left.`);
}

function nextQuestion() {
  if (!appState || !appState.current) return;
  if (appState.current.status !== 'resolved') return;

  let nextIndex = appState.cursor + 1;
  while (nextIndex < appState.order.length && appState.askedIds.includes(appState.order[nextIndex])) {
    nextIndex += 1;
  }

  if (nextIndex >= appState.order.length) {
    finishQuiz();
    return;
  }
  const nextTeamName = nextTeam(appState.current.activeTeam);
  presentQuestionAt(nextIndex, nextTeamName);
}

function finishQuiz() {
  if (!appState) return;
  stopTimer();
  appState.phase = 'results';
  appState.updatedAt = Date.now();
  saveState();
  renderResults();
  showScreen('results');
  showToast('Quiz complete. Results are ready.');
}

function adjustScore(team, delta) {
  if (!appState || appState.phase !== 'quiz' || !TEAM_NAMES[team]) return;
  appState.scores[team] = (appState.scores[team] || 0) + delta;
  appState.stats[team].manual = (appState.stats[team].manual || 0) + delta;
  saveState();
  showToast(`${TEAM_NAMES[team]}: ${formatScore(appState.scores[team])} (manual ${delta > 0 ? '+' : ''}${delta}).`);
}

function endQuizEarly() {
  if (!appState || appState.phase !== 'quiz') return;
  if (!window.confirm('End the quiz now and show the leaderboard? Unanswered questions will not be scored.')) return;
  appState.endedEarly = true;
  finishQuiz();
}

/* --------------------------------------------------------------------------
   Results, leaderboard, and CSV
   -------------------------------------------------------------------------- */

function getSortedTeams() {
  const rows = TEAMS.map((team) => ({
    team,
    score: appState.scores[team] || 0,
    stats: appState.stats[team] || emptyStats()
  }));

  rows.sort((a, b) => b.score - a.score || a.team.localeCompare(b.team));
  let rank = 0;
  rows.forEach((row, index) => {
    if (index === 0 || row.score !== rows[index - 1].score) rank = index + 1;
    row.rank = rank;
  });
  return rows;
}

function renderResults() {
  if (!appState) return;
  const sorted = getSortedTeams();
  const highest = sorted.length ? sorted[0].score : 0;
  const winners = sorted.filter((row) => row.score === highest);
  const title = winners.length === 1
    ? `Winner: ${TEAM_NAMES[winners[0].team]}`
    : `Co-winners: ${winners.map((row) => TEAM_NAMES[row.team]).join(' & ')}`;

  if (dom.resultsTitle) dom.resultsTitle.textContent = title;

  const completed = appState.history.length;
  let subtitle = `Final score after ${completed} of ${appState.order.length} questions.`;
  if (appState.endedEarly) {
    subtitle = `The quiz was ended early after ${completed} of ${appState.order.length} questions.`;
    if (completed === appState.order.length) {
      subtitle = `Final score after ${completed} of ${appState.order.length} questions.`;
    }
  }
  if (dom.resultsSubtitle) dom.resultsSubtitle.textContent = subtitle;

  if (dom.resultsWarning) {
    dom.resultsWarning.hidden = !appState.endedEarly;
    if (appState.endedEarly) {
      dom.resultsWarning.textContent = 'This leaderboard reflects an early end. Unanswered questions were not scored.';
    }
  }

  renderPodium(sorted);
  renderLeaderboard(sorted);
  renderStats(sorted);
  renderAnswerLog();
}

function renderPodium(sorted) {
  if (!dom.podiumCards) return;
  dom.podiumCards.replaceChildren();

  sorted.slice(0, 3).forEach((row, index) => {
    const placeClass = ['place-1', 'place-2', 'place-3'][index];
    const tied = sorted.filter((item) => item.score === row.score).length > 1;
    const rankLabel = row.rank === 1 ? '1st' : row.rank === 2 ? '2nd' : '3rd';

    const card = document.createElement('article');
    card.className = `podium-card ${placeClass}`;

    const rank = document.createElement('span');
    rank.className = 'podium-rank';
    rank.textContent = tied ? `${rankLabel} · tied` : rankLabel;

    const team = document.createElement('strong');
    team.className = 'podium-team';
    team.textContent = TEAM_NAMES[row.team];

    const score = document.createElement('span');
    score.className = 'podium-score';
    score.textContent = formatScore(row.score);

    const meta = document.createElement('span');
    meta.className = 'podium-meta';
    meta.textContent = `${row.stats.correct} correct · ${row.stats.wrong} wrong · ${row.stats.passes} passes`;

    card.append(rank, team, score, meta);
    if (tied) {
      const tie = document.createElement('span');
      tie.className = 'podium-tie';
      tie.textContent = 'Tied';
      card.append(tie);
    }
    dom.podiumCards.append(card);
  });
}

function appendCell(row, text, className = '') {
  const cell = document.createElement('td');
  if (className) cell.className = className;
  cell.textContent = text;
  row.append(cell);
  return cell;
}

function renderLeaderboard(sorted) {
  if (!dom.leaderboardBody) return;
  dom.leaderboardBody.replaceChildren(...sorted.map((row) => {
    const tr = document.createElement('tr');
    if (row.rank === 1) tr.classList.add('is-winner');
    appendCell(tr, String(row.rank), 'rank-cell');

    const teamCell = document.createElement('td');
    teamCell.className = 'team-cell';
    teamCell.textContent = TEAM_NAMES[row.team];
    tr.append(teamCell);

    const scoreCell = document.createElement('td');
    scoreCell.className = `score-cell${row.score < 0 ? ' negative' : ''}`;
    scoreCell.textContent = formatScore(row.score);
    tr.append(scoreCell);

    appendCell(tr, String(row.stats.correct), 'num-cell');
    appendCell(tr, String(row.stats.wrong), 'num-cell');
    appendCell(tr, String(row.stats.passes), 'num-cell');
    return tr;
  }));
  if (dom.leaderboardPill) {
    dom.leaderboardPill.textContent = `${sorted.length} team${sorted.length === 1 ? '' : 's'}`;
  }
}

function renderStats(sorted) {
  if (!dom.statsBody) return;
  dom.statsBody.replaceChildren(...sorted.map((row) => {
    const tr = document.createElement('tr');

    const teamCell = document.createElement('td');
    teamCell.className = 'team-cell';
    teamCell.textContent = TEAM_NAMES[row.team];
    tr.append(teamCell);

    const scoreCell = document.createElement('td');
    scoreCell.className = `score-cell${row.score < 0 ? ' negative' : ''}`;
    scoreCell.textContent = formatScore(row.score);
    tr.append(scoreCell);

    appendCell(tr, formatScore(row.stats.manual), 'num-cell');
    appendCell(tr, String(row.stats.passes), 'num-cell');
    return tr;
  }));
}

function renderAnswerLog() {
  if (!dom.answerLogBody) return;
  const rows = [];
  const loggedIds = new Set(appState.history.map((entry) => entry.id));

  appState.history.forEach((entry) => rows.push(buildLogRow(entry)));

  const current = appState.current;
  if (current && !loggedIds.has(current.id)) {
    const question = getCurrentQuestion();
    rows.push(buildLogRow({
      id: current.id,
      questionNumber: current.questionNumber,
      text: question ? question.text : '',
      answerIndex: question ? question.answerIndex : null,
      team: null,
      points: 0,
      correct: false,
      passCount: current.passCount,
      status: current.status === 'timeUp' ? 'timeUp' : 'inProgress'
    }));
  }

  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.className = 'muted';
    cell.textContent = 'No questions have been completed yet.';
    tr.append(cell);
    rows.push(tr);
  }

  dom.answerLogBody.replaceChildren(...rows);
}

function buildLogRow(entry) {
  const question = appState.questions.find((item) => item.id === entry.id) || null;
  const tr = document.createElement('tr');

  appendCell(tr, String(entry.questionNumber ?? '—'));

  const questionCell = document.createElement('td');
  questionCell.className = 'log-question';
  const questionText = question ? question.text : entry.text || '';
  questionCell.textContent = questionText;
  questionCell.title = questionText;
  tr.append(questionCell);

  const answerCell = document.createElement('td');
  answerCell.className = 'log-answer';
  if (question && entry.answerIndex !== null && entry.answerIndex !== undefined) {
    answerCell.textContent = `${OPTION_LETTERS[entry.answerIndex] || '?'}) ${question.options[entry.answerIndex] || ''}`;
  } else {
    answerCell.textContent = '—';
  }
  tr.append(answerCell);

  const teamCell = document.createElement('td');
  if (entry.team) {
    teamCell.textContent = entry.passCount > 0
      ? `${TEAM_NAMES[entry.team]} · ${entry.passCount} pass${entry.passCount === 1 ? '' : 'es'}`
      : TEAM_NAMES[entry.team];
  } else if (entry.status === 'all-passed') {
    teamCell.textContent = 'All teams passed';
  } else if (entry.status === 'revealed') {
    teamCell.textContent = 'Host revealed';
  } else if (entry.status === 'timeUp') {
    teamCell.textContent = 'Time up — host decision';
  } else {
    teamCell.textContent = 'In progress';
  }
  tr.append(teamCell);

  const resultCell = document.createElement('td');
  if (entry.status === 'all-passed') resultCell.textContent = 'All passed';
  else if (entry.status === 'revealed') resultCell.textContent = 'Revealed';
  else if (entry.status === 'timeUp') resultCell.textContent = 'Time up';
  else if (entry.status === 'inProgress') resultCell.textContent = 'In progress';
  else resultCell.textContent = entry.correct ? 'Correct' : 'Incorrect';
  tr.append(resultCell);

  const pointsCell = document.createElement('td');
  pointsCell.className = 'log-points';
  if (entry.points > 0) pointsCell.classList.add('positive');
  else if (entry.points < 0) pointsCell.classList.add('negative');
  pointsCell.textContent = entry.points > 0 ? `+${entry.points}` : entry.points < 0 ? `${entry.points}` : '0';
  tr.append(pointsCell);

  return tr;
}

function csvCell(value) {
  const text = String(value === undefined || value === null ? '' : value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function downloadCSV() {
  if (!appState || appState.phase !== 'results') return;
  const sorted = getSortedTeams();
  const rows = [
    ['Rank', 'Team', 'Score', 'Correct', 'Wrong', 'Passes', 'Manual Adjustments'],
    ...sorted.map((row) => [
      row.rank,
      TEAM_NAMES[row.team],
      row.score,
      row.stats.correct,
      row.stats.wrong,
      row.stats.passes,
      row.stats.manual
    ])
  ];
  const csv = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8;' });
  downloadBlob(blob, `quiz-arena-results-${new Date().toISOString().slice(0, 10)}.csv`);
  showToast('CSV download started.');
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function playAgain() {
  if (!appState || appState.phase !== 'results') return;
  const bank = appState.questions.slice();
  bank.forEach((question, index) => {
    if (!question.id) question.id = `q${index + 1}`;
  });
  shuffleArray(bank);

  appState.order = bank.map((question) => question.id);
  appState.cursor = 0;
  appState.askedIds = [];
  appState.scores = zeroScores();
  appState.stats = { A: emptyStats(), B: emptyStats(), C: emptyStats() };
  appState.history = [];
  appState.phase = 'quiz';
  appState.endedEarly = false;
  appState.current = null;
  appState.updatedAt = Date.now();

  saveState();
  presentQuestionAt(0);
  showScreen('quiz');
  showToast('New game started. The bank has been reshuffled.');
}

function newUpload() {
  if (!window.confirm('Clear the current results and start over with a new question file?')) return;
  clearSavedState();
  appState = null;
  uploadedQuestions = [];
  activeQuestions = [];
  currentFile = null;
  parsedInfo = { warnings: [], skipped: 0, detected: 0, capped: false };
  selectedSubset = null;
  resetUploadUI();
  updateHeader();
  showScreen('setup');
}

function changeFile() {
  showScreen('setup');
  updateSetupFileUI();
  showToast('Choose a different file to replace the current question bank.');
}

function backToReview() {
  if (parsedInfo.detected > 0) {
    renderReview();
    showScreen('review');
  }
}

function resetSavedGame() {
  const hasContent = Boolean(appState) || parsedInfo.detected > 0 || Boolean(currentFile);
  if (!hasContent) return;
  const message = appState
    ? 'Reset the saved game and return to setup? Scores and progress will be lost.'
    : 'Clear the loaded question file and return to setup?';
  if (!window.confirm(message)) return;

  clearSavedState();
  appState = null;
  uploadedQuestions = [];
  activeQuestions = [];
  currentFile = null;
  parsedInfo = { warnings: [], skipped: 0, detected: 0, capped: false };
  selectedSubset = null;
  resetUploadUI();
  updateHeader();
  showScreen('setup');
  showToast('Saved game cleared.');
}

/* --------------------------------------------------------------------------
   Audio (optional)
   -------------------------------------------------------------------------- */

let audioContext = null;

function ensureAudio() {
  if (!settings.sound) return null;
  try {
    if (!audioContext) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return null;
      audioContext = new AudioContextClass();
    }
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    return audioContext;
  } catch (error) {
    return null;
  }
}

function playTone(frequency, duration, type = 'sine', gain = 0.03, delay = 0) {
  if (!settings.sound) return;
  const context = ensureAudio();
  if (!context) return;
  try {
    const start = context.currentTime + delay;
    const oscillator = context.createOscillator();
    const gainNode = context.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, start);
    gainNode.gain.setValueAtTime(0.0001, start);
    gainNode.gain.exponentialRampToValueAtTime(gain, start + 0.01);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    oscillator.connect(gainNode).connect(context.destination);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.02);
  } catch (error) {
    // Sound effects are optional; never let audio break the quiz.
  }
}

function playTick() {
  playTone(1180, 0.035, 'sine', 0.018);
}

function playBuzzer() {
  playTone(220, 0.18, 'sawtooth', 0.035);
  playTone(180, 0.22, 'sawtooth', 0.035, 0.16);
}

function playResultTone(correct) {
  if (correct) {
    playTone(660, 0.09, 'sine', 0.035);
    playTone(880, 0.12, 'sine', 0.035, 0.09);
  } else {
    playTone(220, 0.16, 'sawtooth', 0.03);
    playTone(180, 0.2, 'sawtooth', 0.03, 0.12);
  }
}

function playPassTone() {
  playTone(520, 0.06, 'sine', 0.025);
}

/* --------------------------------------------------------------------------
   Downloadable samples
   -------------------------------------------------------------------------- */

function downloadHtmlSample() {
  const sample = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Sample Quiz — Quiz Arena</title>
</head>
<body>
  <!-- Each .question block needs 2-4 options and one detectable answer.
       data-answer accepts a letter (A-D) or a 1-based option number (1-4). -->
  <div class="question" data-answer="1">
    <p class="question-text">What is the capital of France?</p>
    <ul class="options">
      <li class="option">Paris</li>
      <li class="option">London</li>
      <li class="option">Berlin</li>
      <li class="option">Madrid</li>
    </ul>
  </div>

  <div class="question" data-answer="3">
    <p class="question-text">Which planet is known as the Red Planet?</p>
    <ul class="options">
      <li class="option">Venus</li>
      <li class="option">Mercury</li>
      <li class="option">Mars</li>
      <li class="option">Jupiter</li>
    </ul>
  </div>

  <div class="question" data-answer="B">
    <p class="question-text">Which of these is a prime number?</p>
    <ul class="options">
      <li class="option">9</li>
      <li class="option">11</li>
      <li class="option">15</li>
      <li class="option">21</li>
    </ul>
  </div>
</body>
</html>`;
  downloadBlob(new Blob([sample], { type: 'text/html;charset=utf-8' }), 'sample-quiz.html');
  showToast('HTML sample downloaded.');
}

function docxParagraph(text) {
  return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildSampleDocxBlob() {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:wordDocument xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
${docxParagraph('1. What is the capital of France?')}
${docxParagraph('A) Paris')}
${docxParagraph('B) London')}
${docxParagraph('C) Berlin')}
${docxParagraph('D) Madrid')}
${docxParagraph('Answer: A')}
${docxParagraph('2. Which planet is known as the Red Planet?')}
${docxParagraph('A) Venus')}
${docxParagraph('B) Mars')}
${docxParagraph('C) Jupiter')}
${docxParagraph('D) Mercury')}
${docxParagraph('Answer: B')}
${docxParagraph('3. Which of these is a prime number?')}
${docxParagraph('A) 9')}
${docxParagraph('B) 11')}
${docxParagraph('C) 15')}
${docxParagraph('D) 21')}
${docxParagraph('Answer: B')}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
</w:body>
</w:wordDocument>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const documentRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;

  return createZipBlob([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/_rels/document.xml.rels', data: documentRelsXml }
  ]);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function createZipBlob(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate());

  entries.forEach((entry) => {
    const nameBytes = encoder.encode(entry.name);
    const data = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localParts.push(local, data);

    centralParts.push({ nameBytes, crc, size: data.length, offset });
    offset += local.length + data.length;
  });

  let centralSize = 0;
  const centralChunks = centralParts.map((entry) => {
    const chunk = new Uint8Array(46 + entry.nameBytes.length);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, dosTime, true);
    view.setUint16(14, dosDate, true);
    view.setUint32(16, entry.crc, true);
    view.setUint32(20, entry.size, true);
    view.setUint32(24, entry.size, true);
    view.setUint16(28, entry.nameBytes.length, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, entry.offset, true);
    chunk.set(entry.nameBytes, 46);
    centralSize += chunk.length;
    return chunk;
  });

  const endOfCentral = new Uint8Array(22);
  const endView = new DataView(endOfCentral.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralChunks, endOfCentral], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  });
}

function downloadDocxSample() {
  try {
    const blob = buildSampleDocxBlob();
    downloadBlob(blob, 'sample-quiz.docx');
    showToast('DOCX sample downloaded.');
  } catch (error) {
    showToast('Could not build the DOCX sample. Please try again.', 3600);
  }
}

/* --------------------------------------------------------------------------
   Startup, restore, and event wiring
   -------------------------------------------------------------------------- */

function cacheDom() {
  const ids = [
    'saveStatus', 'saveStatusQuiz', 'soundToggle', 'resetSaved', 'toast',
    'screen-setup', 'screen-review', 'screen-quiz', 'screen-results',
    'dropZone', 'fileInput', 'dropTitle', 'dropHint', 'fileMeta',
    'downloadHtmlSample', 'downloadDocxSample', 'uploadError', 'parsingStatus',
    'backToReview', 'setupFileHint', 'soundToggleSetup', 'keepTimeToggleSetup',
    'reviewTitle', 'reviewSubtitle', 'changeFile', 'capBanner', 'capBannerText',
    'reviewSuccess', 'reviewSuccessText', 'validCount', 'activeCount',
    'skippedCount', 'limitCount', 'warningsBox', 'warningsCount', 'warningsList',
    'subsetOptions', 'quizMeta', 'startQuiz',
    'quizFileName', 'quizMetaShort', 'questionCounter', 'questionTotal',
    'quizProgress', 'quizProgressBar', 'timerBox', 'timerText', 'timerMode',
    'timerBar', 'timerHint', 'timeUpBanner', 'activeTeamBadge', 'passChain',
    'questionText', 'optionsList', 'feedback', 'hostPrompt', 'hostPromptText',
    'passButton', 'revealButton', 'nextQuestion', 'teamCards',
    'keepTimeToggleQuiz', 'passModeHint', 'quitQuiz',
    'resultsTitle', 'resultsSubtitle', 'resultsWarning', 'playAgain',
    'downloadCsv', 'newUpload', 'podiumCards', 'leaderboardPill',
    'leaderboardBody', 'statsBody', 'answerLogBody'
  ];
  ids.forEach((id) => {
    dom[id] = document.getElementById(id);
  });
}

function isValidGameState(state) {
  if (!state || state.version !== STATE_VERSION) return false;
  if (state.phase !== 'quiz' && state.phase !== 'results') return false;
  if (!Array.isArray(state.questions) || !Array.isArray(state.order)) return false;
  if (state.questions.length === 0 || state.order.length === 0) return false;
  if (state.questions.length > MAX_QUESTIONS || state.order.length > MAX_QUESTIONS) return false;

  const validIds = new Set(state.order);
  if (!state.questions.every((question) => (
    question
    && typeof question.id === 'string'
    && typeof question.text === 'string'
    && Array.isArray(question.options)
    && question.options.length >= 2
    && question.options.length <= 4
    && Number.isInteger(question.answerIndex)
    && question.answerIndex >= 0
    && question.answerIndex < question.options.length
  ))) return false;

  if (!state.order.every((id) => validIds.has(id))) return false;
  if (!state.askedIds || !Array.isArray(state.askedIds)) return false;
  if (!state.scores || typeof state.scores !== 'object') return false;
  if (!TEAMS.every((team) => typeof state.scores[team] === 'number')) return false;
  if (!state.stats || typeof state.stats !== 'object') return false;
  if (!TEAMS.every((team) => state.stats[team] && typeof state.stats[team] === 'object')) return false;

  if (state.phase === 'quiz') {
    if (!state.current || typeof state.current.id !== 'string') return false;
    if (!validIds.has(state.current.id)) return false;
    if (!['answering', 'timeUp', 'resolved'].includes(state.current.status)) return false;
    if (!Number.isFinite(state.current.timeRemainingMs)) return false;
  }
  return true;
}

function restoreGame() {
  let raw = null;
  try {
    raw = localStorage.getItem(STORAGE_GAME);
  } catch (error) {
    return false;
  }
  if (!raw) return false;

  let state;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    clearSavedState();
    return false;
  }

  if (!isValidGameState(state)) {
    clearSavedState();
    return false;
  }

  appState = state;
  uploadedQuestions = state.questions;
  activeQuestions = state.questions;
  currentFile = { name: state.fileName || 'quiz', size: 0, ext: state.fileExt || 'html' };
  parsedInfo = {
    warnings: [],
    skipped: 0,
    detected: state.questions.length,
    capped: false
  };

  if (state.phase === 'results') {
    renderResults();
    showScreen('results');
    updateHeader();
    return true;
  }

  const current = state.current;
  if (!current) {
    finishQuiz();
    return true;
  }

  showScreen('quiz');

  if (current.status === 'answering') {
    const elapsed = Math.max(0, Date.now() - (current.savedAt || 0));
    const remaining = Math.max(0, current.timeRemainingMs - elapsed);
    if (remaining <= 0) {
      current.status = 'timeUp';
      current.timeRemainingMs = 0;
      renderQuiz();
      saveState();
      showToast("Saved game restored — time has run out. The host can pass or reveal.", 4200);
    } else {
      current.timeRemainingMs = remaining;
      renderQuiz();
      startTimer(remaining);
      showToast('Saved game restored.', 2500);
    }
  } else {
    renderQuiz();
    showToast('Saved game restored.', 2500);
  }

  updateHeader();
  return true;
}

function init() {
  cacheDom();
  bindEvents();
  syncSetupSettings();
  updateHeader();

  if (storageAvailable()) {
    restoreGame();
  } else {
    showScreen('setup');
    setSaveStatus('Auto-save unavailable in this browser', true);
  }
}

function bindEvents() {
  if (dom.dropZone) {
    dom.dropZone.addEventListener('click', () => {
      if (!isParsing && dom.fileInput) dom.fileInput.click();
    });
    dom.dropZone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!isParsing && dom.fileInput) dom.fileInput.click();
      }
    });

    ['dragenter', 'dragover'].forEach((eventName) => {
      dom.dropZone.addEventListener(eventName, (event) => {
        event.preventDefault();
        event.stopPropagation();
        dom.dropZone.classList.add('dragover');
      });
    });

    ['dragleave', 'dragend'].forEach((eventName) => {
      dom.dropZone.addEventListener(eventName, () => dom.dropZone.classList.remove('dragover'));
    });

    dom.dropZone.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      dom.dropZone.classList.remove('dragover');
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) handleFile(file);
    });
  }

  if (dom.fileInput) {
    dom.fileInput.addEventListener('change', () => {
      const file = dom.fileInput.files && dom.fileInput.files[0];
      if (file) handleFile(file);
      dom.fileInput.value = '';
    });
  }

  ['dragover', 'drop'].forEach((eventName) => {
    window.addEventListener(eventName, (event) => event.preventDefault());
  });

  if (dom.downloadHtmlSample) dom.downloadHtmlSample.addEventListener('click', downloadHtmlSample);
  if (dom.downloadDocxSample) dom.downloadDocxSample.addEventListener('click', downloadDocxSample);
  if (dom.changeFile) dom.changeFile.addEventListener('click', changeFile);
  if (dom.backToReview) dom.backToReview.addEventListener('click', backToReview);
  if (dom.startQuiz) dom.startQuiz.addEventListener('click', startGame);

  if (dom.subsetOptions) {
    dom.subsetOptions.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-count]');
      if (!button || !dom.subsetOptions.contains(button)) return;
      selectedSubset = Number(button.dataset.count);
      [...dom.subsetOptions.children].forEach((child) => {
        if (child instanceof HTMLButtonElement) {
          child.setAttribute('aria-pressed', String(Number(child.dataset.count) === selectedSubset));
        }
      });
      updateStartMeta();
    });
  }

  if (dom.soundToggle) dom.soundToggle.addEventListener('click', () => setSoundEnabled(!settings.sound));
  if (dom.soundToggleSetup) dom.soundToggleSetup.addEventListener('change', (event) => setSoundEnabled(event.target.checked));
  if (dom.keepTimeToggleSetup) dom.keepTimeToggleSetup.addEventListener('change', (event) => setKeepTimeOnPass(event.target.checked));
  if (dom.keepTimeToggleQuiz) dom.keepTimeToggleQuiz.addEventListener('change', (event) => setKeepTimeOnPass(event.target.checked));

  if (dom.passButton) dom.passButton.addEventListener('click', passQuestion);
  if (dom.revealButton) dom.revealButton.addEventListener('click', revealAnswer);
  if (dom.nextQuestion) dom.nextQuestion.addEventListener('click', nextQuestion);
  if (dom.quitQuiz) dom.quitQuiz.addEventListener('click', endQuizEarly);
  if (dom.playAgain) dom.playAgain.addEventListener('click', playAgain);
  if (dom.downloadCsv) dom.downloadCsv.addEventListener('click', downloadCSV);
  if (dom.newUpload) dom.newUpload.addEventListener('click', newUpload);
  if (dom.resetSaved) dom.resetSaved.addEventListener('click', resetSavedGame);

  if (dom.teamCards) {
    dom.teamCards.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-team]');
      if (!button) return;
      adjustScore(button.dataset.team, Number(button.dataset.delta));
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      saveState();
      return;
    }
    if (timer && appState && appState.current && appState.current.status === 'answering') {
      const remaining = Math.max(0, timer.deadline - Date.now());
      timer.remaining = remaining;
      updateTimerUI();
      if (remaining <= 0) {
        stopTimer();
        handleTimeUp();
      }
    }
  });

  window.addEventListener('pagehide', () => {
    if (appState) saveState();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
