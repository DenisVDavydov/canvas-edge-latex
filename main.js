'use strict';

/*
 * Canvas Edge LaTeX: формулы LaTeX в подписях стрелок холста Obsidian.
 *
 * Плагин не меняет исходный текст подписи ни на экране, ни в файле .canvas.
 * Рядом с подписью он создаёт второй элемент, где вместо $…$ стоят формулы,
 * а styles.css показывает один из двух: формулы в покое, исходный текст при правке.
 *
 * При правке подписи курсор встаёт туда, где щёлкнули, $ берёт выделенное в знаки формулы,
 * Tab и Shift+Tab открывают соседнюю подпись, Escape заканчивает правку.
 */

const { Plugin, finishRenderMath, loadMathJax, renderMath } = require('obsidian');

/** Обёртка подписи; внутри неё Obsidian держит элемент .canvas-path-label с исходным текстом. */
const WRAPPER = '.canvas-path-label-wrapper';
/** Класс элемента с формулами. */
const OVERLAY = 'canvas-edge-latex';
/** Класс каждой формулы внутри него. */
const FORMULA = 'canvas-edge-latex-formula';
/** Класс обёртки, в которой есть формулы: по нему styles.css скрывает исходный текст. */
const DRAWN = 'has-canvas-edge-latex';
const SOURCE = `:scope > .canvas-path-label:not(.${OVERLAY})`;
/** Признак того, что подпись правят; на нём же построен styles.css. */
const EDITING = '[contenteditable="true"], [contenteditable="plaintext-only"]';
/** Подписи, центры которых по высоте ближе этого (в единицах холста), стоят в одной строке. */
const ROW_HEIGHT = 40;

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

/** Участки подписи по порядку: текст и формулы через один; у текста нет tex. */
function splitLabel(label) {
  const parts = [];
  let position = 0;
  for (const formula of findMath(label)) {
    parts.push({ start: position, end: formula.start }, formula);
    position = formula.end;
  }
  parts.push({ start: position, end: label.length });
  return parts;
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
  const isDrawn = wrapper.classList.contains(DRAWN) && overlay?.dataset.label === label;
  return { source, overlay, label, math: findMath(label), isDrawn };
}

/** Убирает формулы; снова виден исходный текст. */
function erase(wrapper) {
  wrapper.querySelector(`:scope > .${OVERLAY}`)?.remove();
  wrapper.classList.toggle(DRAWN, false); // если класса нет, атрибут не перезаписывается
}

/** Содержимое подписи, в котором формулы заменены результатом MathJax: по узлу на участок. */
function typeset(label, doc) {
  const content = doc.createDocumentFragment();
  for (const { start, end, tex, display } of splitLabel(label)) {
    if (tex) {
      const formula = renderMath(tex, display);
      formula.classList.add(FORMULA);
      content.append(formula);
    } else {
      content.append(label.slice(start, end).replace(/\\\$/g, '$'));
    }
  }
  return content;
}

/** Переносит на формулы оформление, которое Obsidian и другие плагины задают подписи. */
function copyAppearance(source, overlay) {
  const className = `${source.className} ${OVERLAY}`;
  if (overlay.className !== className) overlay.className = className;
  if (overlay.style.cssText !== source.style.cssText) overlay.style.cssText = source.style.cssText;
}

/**
 * Место в тексте подписи, по которому щёлкнули: [начало, конец].
 * В тексте это промежуток между буквами, в формуле — весь её код без знаков $.
 */
function locate(overlay, label, x, y) {
  const doc = overlay.ownerDocument;
  const range = doc.createRange();
  const nodes = Array.from(overlay.childNodes);
  const rects = nodes.map((node) => {
    range.selectNode(node);
    return Array.from(range.getClientRects());
  });
  const distances = rects.map((list) =>
    Math.min(
      ...list.map(({ left, right, top, bottom }) =>
        Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom)),
      ),
    ),
  );
  const nearest = distances.indexOf(Math.min(...distances));
  const { start, end, tex } = splitLabel(label)[nearest];
  if (tex) {
    const code = label.indexOf(tex, start);
    return [code, code + tex.length];
  }

  const node = nodes[nearest];
  const caret = doc.caretRangeFromPoint(x, y);
  let offset = caret?.startOffset;
  if (caret?.startContainer !== node) {
    const isBefore = x - rects[nearest][0].left < rects[nearest].at(-1).right - x;
    offset = isBefore ? 0 : node.length;
  }
  // На экране вместо \$ стоит один знак, в исходном тексте — два.
  const typed = label.slice(start, end).match(/\\\$|[^]/g) ?? [];
  const position = start + typed.slice(0, offset).join('').length;
  return [position, position];
}

/** Выделяет участок текста в поле подписи; при совпадении границ просто ставит курсор. */
function select(source, label, [start, end]) {
  // Перевод строки в поле бывает символом, <br> или <div>, поэтому счёт идёт без переводов.
  const places = [];
  const walker = source.ownerDocument.createTreeWalker(source, 4 /* NodeFilter.SHOW_TEXT */);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    for (let i = 0; i < node.length; i++) if (node.data[i] !== '\n') places.push([node, i]);
  }
  const toPlace = (position) => {
    const count = label.slice(0, position).replace(/\n/g, '').length;
    const isLineStart = position === 0 || label[position - 1] === '\n';
    if (isLineStart && count < places.length) return places[count];
    const [node, offset] = places[count - 1];
    return [node, offset + 1];
  };
  source.ownerDocument.getSelection().setBaseAndExtent(...toPlace(start), ...toPlace(end));
}

/** Поле подписи, которое сейчас правят, если событие пришло из него. */
function editedField({ target }) {
  const source = target.closest?.(`.canvas-path-label:not(.${OVERLAY})`);
  return source?.matches(EDITING) ? source : null;
}

/** Стрелки в порядке чтения их подписей: сверху вниз, в одной строке слева направо. */
function inReadingOrder(edges) {
  const labels = edges.map((edge) => ({ edge, center: edge.getCenter() }));
  labels.sort((a, b) => a.center.y - b.center.y);
  let row = -Infinity;
  for (const item of labels) {
    if (item.center.y - row > ROW_HEIGHT) row = item.center.y;
    item.row = row;
  }
  labels.sort((a, b) => a.row - b.row || a.center.x - b.center.x);
  return labels.map(({ edge }) => edge);
}

module.exports = class CanvasEdgeLatexPlugin extends Plugin {
  onload() {
    this.watched = new WeakSet();
    this.observer = new MutationObserver((records) => this.onMutations(records));
    this.register(() => this.removeAll());
    this.registerEvent(this.app.workspace.on('window-open', ({ doc }) => this.watch(doc)));
    this.app.workspace.onLayoutReady(() => this.documents().forEach((doc) => this.watch(doc)));
  }

  /** Документы всех окон Obsidian: главного и отдельных. */
  documents() {
    const { workspace } = this.app;
    const documents = new Set([workspace.containerEl.ownerDocument]);
    workspace.iterateAllLeaves(({ view }) => documents.add(view.containerEl.ownerDocument));
    return documents;
  }

  /**
   * Следит за окном целиком, а не за вкладками с холстами: другие плагины показывают холст
   * внутри заметки и внутри карточки другого холста.
   */
  watch(doc) {
    if (!this.observer || this.watched.has(doc)) return;
    this.watched.add(doc);
    this.observer.observe(doc.body, { childList: true, subtree: true });
    this.registerDomEvent(doc, 'click', (event) => this.onClick(event), true);
    this.registerDomEvent(doc, 'keydown', (event) => this.onKeydown(event), true);
    this.registerDomEvent(doc, 'beforeinput', (event) => this.onBeforeInput(event), true);
    this.update(doc.querySelectorAll(WRAPPER));
  }

  onMutations(records) {
    const wrappers = new Set();
    for (const { target, addedNodes } of records) {
      const wrapper = (target.nodeType === 1 ? target : target.parentElement)?.closest(WRAPPER);
      if (wrapper) {
        wrappers.add(wrapper);
        continue;
      }
      for (const node of addedNodes) {
        if (node.nodeType !== 1) continue;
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
      const { source, overlay, label, math, isDrawn } = inspect(wrapper);
      if (!source) continue;
      this.observer.observe(source, {
        childList: true,
        characterData: true,
        subtree: true,
        attributeFilter: ['class', 'style', 'contenteditable'],
      });
      // Изменения рядом с полем ввода дробят историю отмены (Ctrl+Z), поэтому во время правки
      // ставится только курсор. Начало и конец правки видны по атрибуту contenteditable.
      if (source.matches(EDITING)) {
        this.placeCaret(source, label);
        continue;
      }

      if (!math.length) erase(wrapper);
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
      const { source, label, math, isDrawn } = inspect(wrapper);
      if (!math.length || isDrawn || source.matches(EDITING)) continue;
      erase(wrapper); // если MathJax не справится, останется виден исходный текст
      try {
        const next = wrapper.ownerDocument.createElement('div');
        next.dataset.label = label;
        next.append(typeset(label, wrapper.ownerDocument));
        copyAppearance(source, next);
        source.after(next);
        wrapper.classList.add(DRAWN);
      } catch (error) {
        const report = (reason) => console.error('Canvas Edge LaTeX:', label, reason);
        // MathJax догружает шрифты и пакеты по мере надобности и тогда просит повторить вызов.
        if (error?.retry) error.retry.then(() => this.update([wrapper]), report);
        else report(error);
      }
    }
    await finishRenderMath();
  }

  /**
   * Щелчок, который открывает правку, Obsidian переводит в место исходного текста под указателем.
   * Но щёлкали по формулам, а исходный текст лежит под ними иначе. Поэтому место находится
   * заранее, пока формулы видны, а курсор переставляется, как только откроется правка.
   */
  onClick(event) {
    this.clicked = null;
    this.closing = null;
    const wrapper = event.target.closest?.(WRAPPER);
    if (!wrapper) return;
    const { source, overlay, label, isDrawn } = inspect(wrapper);
    if (!isDrawn || source.matches(EDITING)) return;
    const place = locate(overlay, label, event.clientX, event.clientY);
    this.clicked = { source, label, place };
  }

  placeCaret(source, label) {
    const { clicked } = this;
    if (clicked?.source !== source) return; // правку открыл не щелчок по формулам
    this.clicked = null;
    if (clicked.label === label) select(source, label, clicked.place);
  }

  onKeydown(event) {
    const isTab = event.key === 'Tab';
    if (!isTab && event.key !== 'Escape') return;
    if (event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const source = editedField(event);
    const edge = source && this.findEdge(source);
    if (!edge) return;
    event.preventDefault();
    event.stopPropagation();
    this.closing = null;
    if (isTab) {
      this.editNeighbour(edge, event.shiftKey ? -1 : 1);
    } else {
      edge.labelElement.blur();
      edge.canvas.wrapperEl.focus({ preventScroll: true }); // клавиши снова достаются холсту
    }
  }

  /**
   * $ при выделенном тексте берёт его в знаки формулы; второе нажатие даст $$…$$.
   * Бывает, что выделенное хотят не обернуть, а заменить, и набирают «$x$» поверх него.
   * Закрывающий $ тогда уже стоит, поэтому набранный перед ним $ только переступает через него.
   */
  onBeforeInput(event) {
    if (event.inputType !== 'insertText' || event.data !== '$' || event.defaultPrevented) return;
    if (!editedField(event)) return;
    const doc = event.target.ownerDocument;
    const selection = doc.getSelection();
    const [, before, body, after] = /^(\s*)([^]*?)(\s*)$/.exec(selection.toString());
    if (body) {
      event.preventDefault();
      // Вставка командой отменяется по Ctrl+Z за один раз.
      doc.execCommand('insertText', false, `${before}$${body}$${after}`);
      const { focusNode, focusOffset } = selection;
      const end = focusOffset - after.length - 1;
      const start = end - body.length;
      if (focusNode.data?.slice(start, end) !== body) return;
      selection.setBaseAndExtent(focusNode, start, focusNode, end);
      this.closing = { node: focusNode, text: focusNode.data.slice(end) };
      return;
    }
    const { closing } = this;
    const { focusNode, focusOffset } = selection;
    if (!closing?.text.startsWith('$') || closing.node !== focusNode) return;
    if (!selection.isCollapsed || focusNode.data.slice(focusOffset) !== closing.text) return;
    event.preventDefault();
    selection.collapse(focusNode, focusOffset + 1);
    closing.text = closing.text.slice(1);
  }

  /**
   * Стрелка, подпись которой правят. Холст и его стрелки не описаны в API Obsidian,
   * поэтому ими пользуются только клавиши Tab и Escape; формулы рисуются без них.
   */
  findEdge(source) {
    const edges = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view.canvas?.edges instanceof Map) edges.push(...view.canvas.edges.values());
    });
    return edges.find(({ labelElement }) => labelElement?.wrapperEl === source.parentElement);
  }

  /** Открывает следующую (step = 1) или предыдущую (step = -1) подпись того же холста. */
  editNeighbour(edge, step) {
    const { canvas } = edge;
    const isShown = ({ label, labelElement }) => label && labelElement?.wrapperEl.offsetParent;
    const edges = inReadingOrder(
      Array.from(canvas.edges.values()).filter((other) => other === edge || isShown(other)),
    );
    const next = edges[(edges.indexOf(edge) + step + edges.length) % edges.length];
    if (next === edge) return;
    edge.labelElement.blur();
    canvas.selectOnly(next);
    next.editLabel();
    const { x, y } = next.getCenter();
    const { offsetWidth, offsetHeight } = next.labelElement.textareaEl;
    canvas.panIntoView({
      minX: x - offsetWidth / 2,
      minY: y - offsetHeight / 2,
      maxX: x + offsetWidth / 2,
      maxY: y + offsetHeight / 2,
    });
  }

  removeAll() {
    this.observer.disconnect();
    this.observer = null;
    for (const doc of this.documents()) doc.querySelectorAll(WRAPPER).forEach(erase);
  }
};
