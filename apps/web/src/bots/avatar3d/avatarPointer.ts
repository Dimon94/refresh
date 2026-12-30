type Point = { readonly x: number; readonly y: number };
type Listener = (point: Point | null) => void;

function createSource(doc: Document) {
  const listeners = new Set<Listener>();
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let last: Point | null = null;
  function leave() {
    last = null;
    for (const listener of listeners) listener(null);
  }
  doc.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType !== "mouse" || event.buttons || doc.hidden) return;
      if (last?.x === event.clientX && last.y === event.clientY) return;
      last = { x: event.clientX, y: event.clientY };
      for (const listener of listeners) listener(last);
    },
    options,
  );
  doc.addEventListener(
    "pointerout",
    (event) => {
      if (event.pointerType === "mouse" && !event.relatedTarget) leave();
    },
    options,
  );
  doc.defaultView?.addEventListener("blur", leave, { signal: controller.signal });
  return (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        controller.abort();
        sources.delete(doc);
      }
    };
  };
}

const sources = new WeakMap<Document, ReturnType<typeof createSource>>();

export function subscribeAvatarPointer(doc: Document, listener: Listener) {
  let subscribe = sources.get(doc);
  if (!subscribe) {
    subscribe = createSource(doc);
    sources.set(doc, subscribe);
  }
  return subscribe(listener);
}
