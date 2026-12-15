import type { ChatAnswer, ChatCandidate, ChatTarget } from "../chat-search-contract";

const message: Record<ChatAnswer["status"], string> = {
  busy: "Сейчас идёт другой поиск. Повторите чуть позже.",
  found: "Совпадения в выбранной папке.",
  native: "Ссылка ведёт к файлу.",
  missing: "В выбранной области совпадений нет.",
  partial: "Поиск охватил часть области. Выберите папку или найденный путь.",
  deferred: "Выберите папку, чтобы продолжить поиск.",
  unavailable: "Хост недоступен. Выберите другую папку или повторите поиск позже.",
  error: "Поиск прервался. Выберите другую папку или повторите поиск позже.",
  expired: "Результат устарел. Начните поиск заново.",
};

export function showChatSearch(
  trigger: HTMLButtonElement,
  candidate: ChatCandidate,
  initial: ChatAnswer,
  more: (scope: string, cursor?: string) => Promise<ChatAnswer | undefined>,
  choose: (target: ChatTarget) => void,
  dispose: () => void,
): () => void {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-label", "Поиск в дереве файлов");
  dialog.style.cssText = "max-width:min(36rem,90vw);padding:1rem;background:var(--popover,Canvas);color:var(--popover-foreground,CanvasText);border:1px solid var(--border,GrayText);border-radius:.5rem";
  const heading = document.createElement("h2");
  heading.textContent = candidate.text;
  heading.style.overflowWrap = "anywhere";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const targets = document.createElement("ul");
  const label = document.createElement("label");
  label.textContent = "Папка поиска ";
  const select = document.createElement("select");
  label.append(select);
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "Продолжить поиск";
  const projects = document.createElement("button");
  projects.type = "button";
  projects.textContent = "Другие проекты";
  projects.hidden = true;
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Закрыть";
  dialog.append(heading, status, targets, label, go, projects, cancel);
  document.body.append(dialog);
  let cursor: string | undefined;
  let scopeCursor = initial.scopeCursor;
  let completed: string | undefined;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    dispose();
    dialog.remove();
    if (trigger.isConnected) trigger.focus();
  }

  function render(result: ChatAnswer, replaceScopes = false) {
    projects.hidden = !scopeCursor;
    status.textContent = result.targets.length > 1
      ? "Найдено несколько совпадений. Выберите путь."
      : message[result.status];
    targets.replaceChildren();
    for (const destination of result.targets) {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `${destination.label} · ${destination.hostId} · ${destination.rootPath}/${destination.relativePath}`;
      button.style.overflowWrap = "anywhere";
      button.addEventListener("click", () => { close(); choose(destination); });
      row.append(button);
      targets.append(row);
    }
    if (replaceScopes || select.options.length === 0 || (result.scopes?.length ?? 0) > 1) {
      const selected = select.value;
      select.replaceChildren();
      for (const root of result.scopes ?? []) {
        const option = document.createElement("option");
        option.value = root.id;
        option.textContent = `${root.label} · ${root.hostId} · ${root.rootPath}`;
        select.append(option);
      }
      if (select.options.length === 0) {
        const option = document.createElement("option");
        option.value = "all";
        option.textContent = "Найти адрес или выбрать папку";
        select.append(option);
      }
      if (Array.from(select.options).some((option) => option.value === selected)) select.value = selected;
    }
    go.disabled = completed === select.value && !cursor;
  }

  select.addEventListener("change", () => { cursor = undefined; go.disabled = completed === select.value; });
  cancel.addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  projects.addEventListener("click", async () => {
    select.disabled = go.disabled = projects.disabled = true;
    try {
      const result = await more("projects", scopeCursor);
      if (closed) return;
      if (!result) { close(); return; }
      if (result.status === "busy") {
        status.textContent = "Сейчас идёт другой поиск. Повторите чуть позже.";
        return;
      }
      scopeCursor = result.scopeCursor;
      cursor = undefined;
      completed = undefined;
      render(result, Boolean(result.scopes?.length));
    } catch { status.textContent = message.error; }
    finally { select.disabled = projects.disabled = false; go.disabled = completed === select.value; }
  });
  go.addEventListener("click", async () => {
    const area = select.value;
    select.disabled = go.disabled = projects.disabled = true;
    status.textContent = "Ищем файлы…";
    try {
      const result = await more(area, cursor);
      if (closed) return;
      if (!result) { close(); return; }
      if (result.status === "busy") { render(result); return; }
      cursor = result.cursor;
      if (result.scopeCursor) scopeCursor = result.scopeCursor;
      if (area === "all" && result.targets.length === 1 && ["found", "native"].includes(result.status)) {
        close();
        choose(result.targets[0]!);
        return;
      }
      if (area === "all" && result.scopes?.length) { render(result, true); return; }
      if (result.status === "expired") cursor = undefined;
      else if (result.status === "partial" && !cursor) {
        completed = area;
        render(result);
        status.textContent = "Достигнут предел поиска в этой папке. Выберите другую папку или найденный путь.";
        return;
      } else if (result.status === "found" || result.status === "missing" || result.status === "native") completed = area;
      render(result);
    } catch {
      cursor = undefined;
      status.textContent = message.error;
      go.disabled = false;
    } finally { select.disabled = projects.disabled = false; }
  });
  render(initial);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  return close;
}
