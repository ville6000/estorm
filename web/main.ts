/**
 * The estorm editor: edit a board on the left, see it on the right. Runs
 * entirely in the browser; the build inlines everything into one HTML file.
 *
 * This file holds the app's state and wires the page to it; the parts live in
 * codemirror.ts (the source editor), files.ts (open, save, export), html.ts
 * (panel contents), viewport.ts (the board's pane: zoom, fit, pan.ts gestures),
 * split.ts (resizing the editor), fullscreen.ts (the board alone), trace.ts
 * (picking out a step's causes and effects), prefs.ts (local storage) and
 * share.ts (links).
 */
import { EditorView } from '@codemirror/view';
import {
  layout,
  lint,
  parse,
  parseAll,
  ParseError,
  summarize,
  svg,
  timeline,
  type Board,
  type Layout,
} from '../src/index.ts';
import { trace } from '../src/trace.ts';
import { createState, goToLine, setErrorLines, setVimKeys, Vim } from './codemirror.ts';
import { canPick, download, type FileHandle, pickFile, pickSaveFile, svgToPng, writeTo } from './files.ts';
import { copies } from './copy.ts';
import { fullScreen } from './fullscreen.ts';
import { errorsHtml, summaryHtml, warningsHtml } from './html.ts';
import * as prefs from './prefs.ts';
import { decode, encode } from './share.ts';
import { splitter } from './split.ts';
import { showTrace } from './trace.ts';
import { viewport } from './viewport.ts';

// Where links from the downloaded file point, since file:// links don't work for others.
const PUBLIC_URL = 'https://ville6000.github.io/estorm/';

const examples = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../examples/*.estorm', { query: '?raw', import: 'default', eager: true }),
  ).map(([path, text]) => [path.split('/').pop()!, text]),
);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const board = $<HTMLDivElement>('board');
const errorList = $<HTMLDivElement>('errors');
const fileName = $<HTMLSpanElement>('file-name');
const fileInput = $<HTMLInputElement>('file-input');
const examplePicker = $<HTMLSelectElement>('examples');
const exportPicker = $<HTMLSelectElement>('export');
const cheatsheet = $<HTMLElement>('cheatsheet');
const helpButton = $<HTMLButtonElement>('help');
const vimButton = $<HTMLButtonElement>('vim');
const timelineButton = $<HTMLButtonElement>('timeline');
const zoomReset = $<HTMLButtonElement>('zoom-reset');
const summaryPanel = $<HTMLElement>('summary');
const summaryBody = $<HTMLDivElement>('summary-body');
const warningList = $<HTMLDivElement>('warnings');
const summaryButton = $<HTMLButtonElement>('summary-toggle');

const state = {
  name: 'untitled.estorm',
  handle: null as FileHandle | null,
  saved: '',
  vim: prefs.loadVim(),
  timeline: prefs.loadTimeline(),
  summary: '',
  /** The board on screen, or null while the source has errors and the board is stale. */
  ast: null as Board | null,
  /** The line whose causes and effects the board picks out, if any. */
  traced: null as number | null,
};

const view = new EditorView({ parent: $('source') });
const boardView = viewport(board.parentElement!, board, zoomReset);
const boardOnly = fullScreen($('full-screen'), (on) => {
  // Keys mustn't go to the hidden editor.
  if (on) view.contentDOM.blur();
  boardView.fit();
});
splitter($('splitter'), board.closest('.workspace')!, $('editor-pane'));

function sourceText(): string {
  return view.state.doc.toString();
}

// --- rendering ---------------------------------------------------------------

/** The board's layout in the current view. */
function boardLayout(ast: Board): Layout {
  return state.timeline ? timeline(ast) : layout(ast);
}

/** Picks out the causes and effects of the step on LINE on the board; null, or a line without a step, clears it. */
function traceLine(line: number | null): void {
  state.traced = line;
  showTrace(board, state.ast && line !== null ? trace(state.ast, line) : null);
}

/** Draws the board, or lists the errors and leaves the last board dimmed. */
function renderBoard(): void {
  const text = sourceText();
  const { board: ast, errors } = parseAll(text);
  errorList.innerHTML = errorsHtml(errors);
  errorList.hidden = !errors.length;
  board.classList.toggle('stale', errors.length > 0);
  summaryPanel.classList.toggle('stale', errors.length > 0);
  state.ast = errors.length ? null : ast;
  if (!errors.length) {
    boardView.show(svg(boardLayout(ast), { theme: 'auto' }));
    state.summary = summarize(ast);
    summaryBody.innerHTML = summaryHtml(state.summary);
    const warnings = lint(ast);
    warningList.innerHTML = warningsHtml(warnings);
    summaryButton.textContent = warnings.length ? `Summary (${warnings.length})` : 'Summary';
  }
  traceLine(state.traced);
  view.dispatch({ effects: setErrorLines.of(errors.map((e) => e.line)) });
  fileName.textContent = state.name;
  fileName.classList.toggle('dirty', text !== state.saved);
  prefs.saveDraft({ name: state.name, text });
}

let pending = 0;
function scheduleRender(): void {
  clearTimeout(pending);
  pending = window.setTimeout(renderBoard, 120);
}

// --- files -------------------------------------------------------------------

/** Replaces the source with TEXT, as file NAME; SAVED is what's on disk, to tell if there are changes. */
function load(text: string, name: string, handle: FileHandle | null, saved = text): void {
  // Typing clears the trace: the board is about to change under it.
  const onChange = () => {
    traceLine(null);
    scheduleRender();
  };
  view.setState(createState(text, { vim: state.vim, onChange, onCursor: traceLine }));
  state.traced = null;
  state.name = name;
  state.handle = handle;
  state.saved = saved;
  renderBoard();
}

function confirmDiscard(): boolean {
  return sourceText() === state.saved || confirm('Discard unsaved changes?');
}

async function open(): Promise<void> {
  if (!confirmDiscard()) return;
  if (!canPick()) return fileInput.click();
  const picked = await pickFile();
  if (picked) load(picked.text, picked.handle.name, picked.handle);
}

function markSaved(): void {
  state.saved = sourceText();
  renderBoard();
}

async function saveAs(): Promise<void> {
  if (canPick()) {
    const handle = await pickSaveFile(state.name);
    if (!handle) return;
    await writeTo(handle, sourceText());
    state.handle = handle;
    state.name = handle.name;
  } else {
    download(state.name, sourceText(), 'text/plain');
  }
  markSaved();
}

async function save(): Promise<void> {
  if (!state.handle) return saveAs();
  await writeTo(state.handle, sourceText());
  markSaved();
}

/** The board as SVG in the theme on screen, or null after telling the user to fix the parse error first. */
function boardSvg(): string | null {
  const theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  try {
    return svg(boardLayout(parse(sourceText())), { theme });
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    alert(`Fix the error first: line ${e.line}: ${e.message}`);
    return null;
  }
}

async function exportBoard(format: string): Promise<void> {
  const text = boardSvg();
  if (text === null) return;
  const base = state.name.replace(/\.estorm$/, '');
  if (format === 'svg') download(`${base}.svg`, text + '\n', 'image/svg+xml');
  else if (format === 'png') download(`${base}.png`, await svgToPng(text), 'image/png');
}

/**
 * Opens the board in the URL's fragment, if any, then drops the fragment so a
 * reload opens the draft.
 */
async function openShared(): Promise<void> {
  const shared = await decode(location.hash);
  if (!shared) return;
  window.history.replaceState(null, '', location.pathname + location.search);
  if (shared.text !== sourceText() && !confirmDiscard()) return;
  load(shared.text, shared.name, null, '');
  boardView.fit();
}

async function shareLink(): Promise<string> {
  const base = location.protocol === 'file:' ? PUBLIC_URL : location.origin + location.pathname;
  return `${base}#${await encode({ name: state.name, text: sourceText() })}`;
}

// --- page --------------------------------------------------------------------

const on = (id: string, f: () => unknown) => $(id).addEventListener('click', () => void f());

/** Clicks on anything in EL with a data-line attribute jump to that line, unless the editor is hidden. */
function jumpsToLines(el: HTMLElement): void {
  el.addEventListener('click', (e) => {
    const target = (e.target as Element).closest('[data-line]');
    if (target && !boardOnly.active()) goToLine(view, Number(target.getAttribute('data-line')));
  });
}

/** Shows PANEL, or hides it if shown; the panels share a corner, so one at a time. */
function togglePanel(panel: HTMLElement): void {
  const show = panel.hidden;
  for (const [p, button] of [
    [cheatsheet, helpButton],
    [summaryPanel, summaryButton],
  ] as const) {
    p.hidden = !(show && p === panel);
    button.setAttribute('aria-expanded', String(!p.hidden));
  }
}

function setVim(vim: boolean): void {
  state.vim = vim;
  setVimKeys(view, vim);
  vimButton.setAttribute('aria-pressed', String(vim));
  prefs.saveVim(vim);
}

function setTimeline(timeline: boolean): void {
  state.timeline = timeline;
  timelineButton.setAttribute('aria-pressed', String(timeline));
  prefs.saveTimeline(timeline);
}

// A sticky jumps to its line, and so traces it; with the editor hidden it is traced directly. Elsewhere clears.
board.addEventListener('click', (e) => {
  const target = (e.target as Element).closest('[data-line]');
  const line = target ? Number(target.getAttribute('data-line')) : null;
  if (line === null || boardOnly.active()) traceLine(line);
  else goToLine(view, line);
});
jumpsToLines(warningList);
jumpsToLines(errorList);

on('new', () => confirmDiscard() && load('', 'untitled.estorm', null));
on('open', open);
on('save', save);
on('save-as', saveAs);
on('zoom-in', () => boardView.step(1));
on('zoom-out', () => boardView.step(-1));
on('zoom-reset', () => boardView.setZoom(1));
on('zoom-fit', boardView.fit);
on('timeline', () => {
  setTimeline(!state.timeline);
  renderBoard();
  boardView.fit();
});
on('vim', () => {
  setVim(!state.vim);
  view.focus();
});
on('help', () => togglePanel(cheatsheet));
on('summary-toggle', () => togglePanel(summaryPanel));
copies($('share'), shareLink, 'Link copied');
copies($('copy-summary'), () => state.summary, 'Copied');

exportPicker.addEventListener('change', () => {
  const format = exportPicker.value;
  exportPicker.value = '';
  void exportBoard(format);
});

for (const name of Object.keys(examples).sort()) {
  examplePicker.append(new Option(name, name));
}
examplePicker.addEventListener('change', () => {
  const name = examplePicker.value;
  examplePicker.value = '';
  if (name && confirmDiscard()) load(examples[name]!, name, null, '');
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (file) load(await file.text(), file.name, null);
  fileInput.value = '';
});

document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file && confirmDiscard()) load(await file.text(), file.name, null);
});

document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey)) return;
  const key = e.key.toLowerCase();
  if (key === 's') {
    e.preventDefault();
    void (e.shiftKey ? saveAs() : save());
  } else if (key === 'o') {
    e.preventDefault();
    void open();
  }
});

// :w and :saveas in vim mode.
Vim.defineEx('write', 'w', () => void save());
Vim.defineEx('saveas', 'sav', () => void saveAs());

// Changes the draft keeps are safe, unless they belong in a file. Every tab saves to the one draft,
// so another tab may have replaced this one's, and blocked storage keeps none.
window.addEventListener('beforeunload', (e) => {
  const text = sourceText();
  if (text !== state.saved && (state.handle || prefs.loadDraft()?.text !== text)) e.preventDefault();
});
window.addEventListener('hashchange', () => void openShared());

// --- start -------------------------------------------------------------------

vimButton.setAttribute('aria-pressed', String(state.vim));
timelineButton.setAttribute('aria-pressed', String(state.timeline));

const draft = prefs.loadDraft();
if (draft) {
  load(draft.text, draft.name, null, '');
} else {
  load(examples['checkout.estorm'] ?? '', 'checkout.estorm', null);
  boardView.fit();
}
void openShared();
