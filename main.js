'use strict';

/*
 * Canvas Edge LaTeX: формулы LaTeX в подписях стрелок холста Obsidian.
 *
 * Плагин не меняет исходный текст подписи ни на экране, ни в файле .canvas.
 * Рядом с подписью он создаёт второй элемент, где вместо $…$ стоят формулы,
 * а styles.css показывает один из двух: формулы в покое, исходный текст при правке.
 */

const { Plugin, finishRenderMath, loadMathJax, renderMath } = require('obsidian');

/** Обёртка подписи; внутри неё Obsidian держит элемент .canvas-path-label с исходным текстом. */
const WRAPPER = '.canvas-path-label-wrapper';
/** Класс элемента с формулами. */
const OVERLAY = 'canvas-edge-latex';
const SOURCE = `:scope > .canvas-path-label:not(.${OVERLAY})`;
/** Признак того, что подпись правят; на нём же построен styles.css. */
const EDITING = '[contenteditable="true"], [contenteditable="plaintext-only"]';

/**
 * Синтаксис как в заметках; границы строчной формулы определяются по правилам Pandoc:
 *   \x      экранированный символ, поэтому \$ не открывает формулу;
 *   $$…$$   выключная формула (группа 1);
 *   $…$     строчная формула (группа 2): изнутри к знакам $ не примыкают пробелы,
 *           а сразу за закрывающим $ не стоит цифра. Поэтому «от $20 до $30»
 *           и «$20–$30» остаются текстом.
 */
const MATH =
  /\\[^]|\$\$([^]+?)\$\$|\$((?:[^\s\\$]|\\[^])(?:(?:[^\\$]|\\[^])*(?:[^\s\\$]|\\[^]))?)\$(?!\d)/g;

function findMath(label) {
  return Array.from(label.matchAll(MATH), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
    tex: (match[1] ?? match[2] ?? '').trim(),
    display: match[1] !== undefined,
  })).filter(({ tex }) => tex);
}

/** Текст подписи. Перевод строки после правки хранится как <br> или отдельный <div>. */
function readLabel(node) {
  let text = '';
  for (const child of node.childNodes) {
    if (child.nodeType === 3) text += child.data;
    else if (child.nodeName === 'BR') text += '\n';
    else text += (text ? '\n' : '') + readLabel(child);
  }
  return text;
}

/** Что сейчас лежит в обёртке: исходный текст, его формулы и уже нарисованный элемент. */
function inspect(wrapper) {
  const source = wrapper.querySelector(SOURCE);
  const overlay = wrapper.querySelector(`:scope > .${OVERLAY}`);
  const label = source ? readLabel(source) : '';
  return { source, overlay, label, math: findMath(label), isDrawn: overlay?.dataset.label === label };
}

/** Содержимое подписи, в котором формулы заменены результатом MathJax. */
function typeset(label, math, doc) {
  const content = doc.createDocumentFragment();
  let position = 0;
  const addText = (end) => content.append(label.slice(position, end).replace(/\\\$/g, '$'));
  for (const { start, end, tex, display } of math) {
    addText(start);
    content.append(renderMath(tex, display));
    position = end;
  }
  addText(label.length);
  return content;
}

/** Переносит на формулы оформление, которое Obsidian и другие плагины задают подписи. */
function copyAppearance(source, overlay) {
  const className = `${source.className} ${OVERLAY}`;
  if (overlay.className !== className) overlay.className = className;
  if (overlay.style.cssText !== source.style.cssText) overlay.style.cssText = source.style.cssText;
}

module.exports = class CanvasEdgeLatexPlugin extends Plugin {
  onload() {
    this.roots = new WeakSet();
    this.observer = new MutationObserver((records) => this.onMutations(records));
    this.register(() => this.removeAll());

    const scan = () => this.scan();
    this.registerEvent(this.app.workspace.on('layout-change', scan));
    this.registerEvent(this.app.workspace.on('active-leaf-change', scan));
    this.app.workspace.onLayoutReady(scan);
  }

  /** Начинает следить за вновь открытыми холстами. */
  scan() {
    if (!this.observer) return;
    for (const leaf of this.app.workspace.getLeavesOfType('canvas')) {
      const root = leaf.view.containerEl;
      if (leaf.isDeferred || this.roots.has(root)) continue;
      this.roots.add(root);
      this.observer.observe(root, { childList: true, subtree: true });
      this.update(root.querySelectorAll(WRAPPER));
    }
  }

  onMutations(records) {
    const wrappers = new Set();
    for (const { target, addedNodes } of records) {
      const element = target.nodeType === 1 ? target : target.parentElement;
      if (!element || element.closest('.canvas-node')) continue; // содержимое карточек
      const wrapper = element.closest(WRAPPER);
      if (wrapper) {
        wrappers.add(wrapper);
        continue;
      }
      for (const node of addedNodes) {
        if (node.nodeType !== 1 || node.matches('.canvas-node')) continue;
        if (node.matches(WRAPPER)) wrappers.add(node);
        else for (const inner of node.querySelectorAll(WRAPPER)) wrappers.add(inner);
      }
    }
    if (wrappers.size) this.update(wrappers);
  }

  /** Сверяет формулы с текущим текстом подписей; устаревшие перерисовывает. */
  update(wrappers) {
    if (!this.observer) return;
    const outdated = [];
    for (const wrapper of wrappers) {
      const { source, overlay, math, isDrawn } = inspect(wrapper);
      if (!source) continue;
      this.observer.observe(source, {
        childList: true,
        characterData: true,
        subtree: true,
        attributeFilter: ['class', 'style', 'contenteditable'],
      });
      // Изменения рядом с полем ввода дробят историю отмены (Ctrl+Z), поэтому во время правки
      // ничего не делается. Её конец виден по атрибуту contenteditable.
      if (source.matches(EDITING)) continue;

      if (!math.length) overlay?.remove();
      else if (isDrawn) copyAppearance(source, overlay);
      else outdated.push(wrapper);
    }
    if (outdated.length) this.draw(outdated);
  }

  async draw(wrappers) {
    await loadMathJax();
    if (!this.observer) return; // плагин отключили, пока загружался MathJax

    for (const wrapper of wrappers) {
      // За время загрузки подпись могли изменить, поэтому её состояние читается заново.
      const { source, overlay, label, math, isDrawn } = inspect(wrapper);
      if (!math.length || isDrawn || source.matches(EDITING)) continue;
      overlay?.remove(); // если MathJax не справится, останется виден исходный текст
      try {
        const next = wrapper.ownerDocument.createElement('div');
        next.dataset.label = label;
        next.append(typeset(label, math, wrapper.ownerDocument));
        copyAppearance(source, next);
        source.after(next);
      } catch (error) {
        const report = (reason) => console.error('Canvas Edge LaTeX:', label, reason);
        // MathJax догружает шрифты и пакеты по мере надобности и тогда просит повторить вызов.
        if (error?.retry) error.retry.then(() => this.update([wrapper]), report);
        else report(error);
      }
    }
    await finishRenderMath();
  }

  removeAll() {
    this.observer.disconnect();
    this.observer = null;
    for (const { view } of this.app.workspace.getLeavesOfType('canvas')) {
      // Подписи вне экрана холст может держать вне документа, поэтому обходятся и сами стрелки.
      const edges = Array.from(view.canvas?.edges?.values() ?? []);
      for (const root of [view.containerEl, ...edges.map((edge) => edge.labelElement?.wrapperEl)]) {
        root?.querySelectorAll(`.${OVERLAY}`).forEach((overlay) => overlay.remove());
      }
    }
  }
};
