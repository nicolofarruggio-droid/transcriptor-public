// Subtitles over every app: a small always-on-top window (Document
// Picture-in-Picture, Chrome and Edge 116+) that shows the live transcript
// like video subtitles, two lines at a time, scrolling up as words arrive.
// Only the words: no speaker names. Optionally a second box shows the
// simultaneous translation in a chosen language. The window stays on top
// while you use other pages and apps; it can be moved and resized, and the
// text grows with it.

export function subtitlesSupported() {
  return 'documentPictureInPicture' in globalThis;
}

const ONE_BOX = { width: 860, height: 130 };
const TWO_BOXES = { width: 860, height: 250 };

const STYLE = `
  :root { color-scheme: dark; }
  html, body { margin: 0; height: 100%; background: #0b0b0f; overflow: hidden; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff; }
  .frame { box-sizing: border-box; height: 100%; padding: 10px 18px; display: flex; flex-direction: column; justify-content: flex-end; gap: 8px; }
  /* Each box: two lines, the text sits at the bottom and older lines leave from the top. */
  .box { --size: clamp(14px, calc((100vh - 24px) / 2.7), 64px); flex: 0 0 auto; display: flex; flex-direction: column; justify-content: flex-end; }
  .two .box { --size: clamp(13px, calc((100vh - 40px) / 5.6), 56px); }
  .box.translation { border-top: 1px solid rgba(255, 255, 255, 0.16); padding-top: 6px; }
  .box.translation .lines { color: #fde68a; }
  .lines { font-size: var(--size); line-height: 1.3; font-weight: 600; max-height: calc(var(--size) * 1.3 * 2); overflow: hidden;
    display: flex; flex-direction: column; justify-content: flex-end; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6); overflow-wrap: anywhere; }
  .flow { margin: 0; }
  .pending { opacity: 0.75; }
  .empty { color: rgba(255, 255, 255, 0.45); font-weight: 500; }
  .controls { position: fixed; top: 6px; right: 8px; display: flex; align-items: center; gap: 6px; opacity: 0.3; transition: opacity 0.15s; z-index: 1; }
  body:hover .controls, .controls:focus-within { opacity: 1; }
  .controls label { font: 600 11px system-ui, sans-serif; color: rgba(255, 255, 255, 0.8); }
  .controls select { font: 600 11px system-ui, sans-serif; color: #fff; background: #26262e; border: 1px solid rgba(255, 255, 255, 0.25); border-radius: 999px; padding: 2px 8px; }
  .note { position: fixed; left: 18px; top: 6px; font: 500 11px system-ui, sans-serif; color: #fca5a5; }
`;

export class Subtitles {
  /**
   * @param {object} handlers
   * @param {()=>{original:{text:string,pending?:boolean}[], translation:{text:string,pending?:boolean}[]|null,
   *   translateTo:string|null, languages:[string,string][], note:string}} handlers.content
   * @param {(code:string|null)=>void} handlers.setTranslation the language of the translation box (null: none)
   * @param {(open:boolean)=>void} handlers.onChange
   */
  constructor(handlers) {
    this.h = handlers;
    this.win = null;
    this.frame = 0;
    this.boxes = 1;
  }

  get open() {
    return Boolean(this.win && !this.win.closed);
  }

  /** Must be called from a click. */
  async show() {
    if (this.open) {
      this.win.focus?.();
      return;
    }
    const size = this.h.content().translateTo ? TWO_BOXES : ONE_BOX;
    const win = await globalThis.documentPictureInPicture.requestWindow(size);
    this.win = win;
    this.boxes = size === TWO_BOXES ? 2 : 1;
    const doc = win.document;
    doc.title = 'Subtitles · Transcriptor';
    const style = doc.createElement('style');
    style.textContent = STYLE;
    doc.head.append(style);
    doc.body.innerHTML = `
      <div class="controls"><label for="lang">Translation</label><select id="lang"></select></div>
      <div class="note" hidden></div>
      <div class="frame">
        <div class="box original"><div class="lines"><p class="flow"></p></div></div>
        <div class="box translation" hidden><div class="lines"><p class="flow"></p></div></div>
      </div>`;
    doc.querySelector('#lang').addEventListener('change', (e) => {
      const code = e.target.value || null;
      this.resizeFor(code ? 2 : 1);
      this.h.setTranslation(code);
    });
    win.addEventListener('pagehide', () => {
      if (this.win !== win) return;
      this.win = null;
      this.h.onChange(false);
    });
    this.h.onChange(true);
    this.render();
  }

  close() {
    const win = this.win;
    this.win = null;
    win?.close();
    this.h.onChange(false);
  }

  /** Taller with the translation box, shorter without (when the browser allows it). */
  resizeFor(boxes) {
    if (!this.open || boxes === this.boxes) return;
    this.boxes = boxes;
    const size = boxes === 2 ? TWO_BOXES : ONE_BOX;
    try {
      this.win.resizeTo(Math.max(this.win.outerWidth, size.width), size.height + (this.win.outerHeight - this.win.innerHeight));
    } catch {
      // the user can still resize it by hand
    }
  }

  /** Something changed in the transcript: redrawn at the next frame. */
  refresh() {
    if (!this.open || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  render() {
    if (!this.open) return;
    const doc = this.win.document;
    const { original, translation, translateTo, languages, note } = this.h.content();

    const select = doc.querySelector('#lang');
    const wanted = [['', 'Off'], ...languages];
    if (select.options.length !== wanted.length) {
      select.replaceChildren(
        ...wanted.map(([code, label]) => {
          const option = doc.createElement('option');
          option.value = code;
          option.textContent = label;
          return option;
        }),
      );
    }
    if (doc.activeElement !== select) select.value = translateTo || '';
    const noteEl = doc.querySelector('.note');
    noteEl.hidden = !note;
    noteEl.textContent = note || '';

    doc.querySelector('.frame').classList.toggle('two', Boolean(translateTo));
    this.fill(doc.querySelector('.original .flow'), original, 'Subtitles will appear here when someone speaks.');
    const box = doc.querySelector('.box.translation');
    box.hidden = !translateTo;
    if (translateTo) this.fill(box.querySelector('.flow'), translation || [], 'The translation will appear here.');
  }

  fill(flow, parts, emptyText) {
    const doc = flow.ownerDocument;
    flow.replaceChildren();
    for (const part of parts) {
      const text = part.text.trim();
      if (!text) continue;
      if (flow.childNodes.length) flow.append(doc.createTextNode(' '));
      const span = doc.createElement('span');
      if (part.pending) span.className = 'pending';
      span.textContent = text;
      flow.append(span);
    }
    if (!flow.childNodes.length) {
      const empty = doc.createElement('span');
      empty.className = 'empty';
      empty.textContent = emptyText;
      flow.append(empty);
    }
  }
}
