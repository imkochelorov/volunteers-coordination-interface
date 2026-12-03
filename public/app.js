import { $, $$, esc, icon } from "./ui.js";
import { renderLoginScreen as renderLogin } from "./login-screen.js";

const initialFilters = () => ({status:"", assignment:"", q:"", blocked:false, openQuestions:false,
  tagIds:[], tagSet:""});
const state = {boot:null,view:'tasks',teamId:null,taskPeriod:'current',inboxView:'pending',teamInbox:[],scope:'all',hallId:'',tagId:'',box:'incoming',tasks:[],questions:[],volunteers:[],deliveries:[],filters:initialFilters(),detailId:null,detail:null,modalType:null,offline:false,polling:false};
const statusNames = {queued:'В очереди',in_progress:'В процессе',done:'Выполнена',cancelled:'Отменена'};
const roleNames = {admin:'Администратор',organizer:'Организатор',manager:'Менеджер',volunteer:'Волонтёр'};
const eventNames = {created:'Задача опубликована',task_created:'Задача опубликована',claimed:'Задача взята в работу',task_claimed:'Задача взята в работу',assigned:'Назначены волонтёры',task_assigned:'Назначены волонтёры',accepted:'Волонтёр начал выполнение',task_accepted:'Волонтёр начал выполнение',completed:'Задача выполнена',task_completed:'Задача выполнена',done:'Задача выполнена',cancelled:'Задача отменена',task_cancelled:'Задача отменена',reset:'Задача возвращена в очередь',task_reset:'Задача возвращена в очередь',question_created:'Задан вопрос',question_replied:'Добавлен ответ',question_answered:'Добавлен ответ',question_forwarded:'Вопрос передан адресатам',question_closed:'Вопрос решён'};
const mobileViewport = matchMedia('(max-width: 800px)');
const listFrom = (value, key) => Array.isArray(value) ? value : value?.[key] || [];
const ids = values => [...new Set((values || []).map(Number).filter(Number.isFinite))];
const me = () => state.boot?.user || {};
const localPreferences = new Map();
const preferenceKey = key => `nerc:${me().id ?? "guest"}:${key}`;
function readPreference(key, fallback) {
  const name = preferenceKey(key);
  try { return localStorage.getItem(name) ?? localPreferences.get(name) ?? fallback; }
  catch { return localPreferences.get(name) ?? fallback; }
}
function writePreference(key, value) {
  const name = preferenceKey(key);
  localPreferences.set(name, value);
  try { localStorage.setItem(name, value); } catch { /* Private sessions can still switch views. */ }
}
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
function applyAppearance() {
  const saved = readPreference("theme", "system");
  const choice = ["dark", "light"].includes(saved) ? saved : "system";
  const effective = choice === "system" ? (darkScheme.matches ? "dark" : "light") : choice;
  document.documentElement.dataset.theme = effective;
  document.querySelector('meta[name="theme-color"]').content = effective === "dark" ? "#191a1e" : "#f7f7f8";
  const select = $("#workspace-theme");
  if (select) select.value = choice;
  const shape = readPreference("progressStyle", "ring") === "bar" ? "bar" : "ring";
  document.documentElement.dataset.progressStyle = shape;
  const indicator = $("#workspace-progress");
  if (indicator) indicator.value = shape;
}
darkScheme.addEventListener("change", applyAppearance);
applyAppearance();
const hasRole = role => (me().roles || []).includes(role);
const personalWorkspace = (user = me()) => user.roles?.length === 1 && user.roles[0] === "volunteer";
const canManage = () => hasRole('manager') || hasRole('admin');
let usersById = new Map();
let tagsById = new Map();
let directorySignature;
let directoryVersion = 0;
const getUser = id => usersById.get(Number(id));
const userName = id => getUser(id)?.name || (id ? `Участник #${id}` : '—');
const getTag = id => tagsById.get(Number(id));
const tagName = id => getTag(id)?.name || `Тег #${id}`;
const displayCode = (id, identifier) => identifier || `#${Number(id)}`;
const taskCode = task => displayCode(task.id, task.identifier);
const linkedTaskCode = item => displayCode(item.taskId ?? item.task_id, item.taskIdentifier);
const hallTags = () => (state.boot?.tags || []).filter(tag => tag.kind === 'hall');
const directionTags = () => (state.boot?.tags || []).filter(tag => tag.kind !== 'hall');
const dateFormat = new Intl.DateTimeFormat('ru-RU',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
const dateText = value => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateFormat.format(date);
};
const initials = name => (String(name || "").match(/[\p{L}\p{N}]+/gu) || ["?"])
  .slice(0,2).map(word => [...word][0]).join("").toUpperCase();
function progressTrack(value, max, label) {
  if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(value)) return "";
  const count = Math.max(0, Math.min(value, max));
  return `<span class="progress-indicator" style="--progress-ratio:${count / max}"><progress class="progress-track" value="${count}" max="${max}" aria-label="${esc(label)}" aria-valuetext="${count} из ${max}">${count} / ${max}</progress></span>`;
}
const userAvatar = id => `<span class="avatar" title="${esc(userName(id))}">${esc(initials(userName(id)))}</span>`;
const tagColor = tag => /^#[0-9a-f]{6}$/i.test(tag?.color || "") ? tag.color : "";
function tagBadge(tag) {
  const color = tagColor(tag);
  const classes = ["tag", tag.kind === "hall" ? "hall" : "", color ? "tag-colored" : ""].filter(Boolean).join(" ");
  return `<span class="${classes}"${color ? ` style="--tag-color:${color}"` : ""}>${esc(tag.name)}</span>`;
}
const tagList = tagIds => (tagIds || []).map(id => tagBadge(getTag(id) || {name: tagName(id)})).join("");
function taskStatusControl(task, label = statusNames[task.status] || task.status, compact = false) {
  const name = esc(label), code = esc(task.status === "queued" && label === "Ждёт принятия" ? "waiting" : task.status);
  if (task.canSetStatus !== true) return `<span class="status ${code}">${name}</span>`;
  const title = `Изменить статус: ${name} (задача ${esc(taskCode(task))})`;
  return `<button class="status task-status-control ${code}${compact ? " task-row-status" : ""}" type="button"
    data-action="edit-task-status" data-id="${Number(task.id)}" aria-label="${title}" title="${title}">${compact ? `<i class="task-state-icon" aria-hidden="true"></i><span class="task-row-status-label">${name}</span>` : name}<span aria-hidden="true">▾</span></button>`;
}
const isTerminal = task => ['done','cancelled'].includes(task.status);
const isParticipant = task => hasRole('admin') || [task.authorId,task.claimedBy,task.assignedBy].some(id=>Number(id)===Number(me().id));
const canWork = task => {
  if (typeof task.canWork === 'boolean') return task.canWork;
  if (hasRole('admin') || !task.hallId) return true;
  const myHalls = me().homeHallId ? [Number(me().homeHallId)] : ids(me().tagIds).filter(id=>getTag(id)?.kind==='hall');
  return myHalls.includes(Number(task.hallId)) || !!state.boot?.settings?.crossHall;
};
function toast(message, error = false) {
  const node = $('#toast');node.textContent=message;node.className=`toast${error?' error':''}`;node.hidden=false;
  clearTimeout(toast.timer);toast.timer=setTimeout(()=>node.hidden=true,error?7000:4000);
}
function canAssignTask(task) {
  if (!task || !canManage() || !canWork(task)) return false;
  return task.canAssign ?? (task.status === "queued" && !task.claimedBy && !task.assignedBy && !task.assignments?.length);
}
class SessionChanged extends Error {}
let sessionVersion = 0;

function showLogin(message) {
  sessionVersion++;
  state.boot = null;
  document.title = "Вход · Штаб волонтёров NERC";
  applyAppearance();
  closeModal();
  renderLogin(message);
}

function reportError(error) {
  if (!(error instanceof SessionChanged)) toast(error.message, true);
}

const requestKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, "0")).join("");
async function api(path, options = {}) {
  const session = sessionVersion;
  const headers = {Accept:"application/json", ...options.headers};
  if (options.method && options.method !== "GET") {
    headers["Content-Type"] = "application/json";
    if (state.boot?.csrf) headers["X-CSRF-Token"] = state.boot.csrf;
    headers["Idempotency-Key"] ??= requestKey();
  }
  let response, result;
  try {
    response = await fetch(path, {credentials:"same-origin", ...options, headers,
      body:options.body === undefined ? undefined : JSON.stringify(options.body)});
    result = await response.json().catch(() => {
      const message = "Сервер вернул непонятный ответ. Попробуйте ещё раз.";
      if (response.ok) throw new Error(message);
      return {error:message};
    });
  } catch (error) {
    if (session !== sessionVersion) throw new SessionChanged();
    throw error;
  }
  if (session !== sessionVersion) throw new SessionChanged();
  if (response.status === 401 && state.boot) {
    showLogin("Сессия завершилась. Войдите снова.");
    throw new SessionChanged();
  }
  if (!response.ok) throw Object.assign(new Error(result.error || "Не удалось выполнить действие"), {status:response.status});
  return result;
}
const post = (path, body={}, headers={}) => api(path,{method:'POST',body,headers});
function empty(title,description,action='') {return `<div class="empty"><div class="empty-icon">${icon('inbox')}</div><h3>${esc(title)}</h3><p>${esc(description)}</p>${action}</div>`;}
const workTeam = (id = state.teamId) => state.boot?.teams?.find(team => Number(team.id) === Number(id));
function teamDashboardTools() {
  const team = workTeam();
  if (!team) return "";
  return `<div class="team-dashboard-tools"><nav class="team-tabs" aria-label="Разделы команды">
    ${[["tasks","Задачи"], ...(canManage() ? [["volunteers","Волонтёры"]] : [])].map(([view,label]) =>
      `<button type="button" data-team-tab="${view}" ${state.view === view ? 'aria-current="page"' : ""}>${label}</button>`).join("")}</nav>
    ${team.canManage ? `<div class="team-dashboard-actions">
      ${state.view === "tasks" && state.taskPeriod === "current" ? '<button type="button" class="muted-link" data-action="close-team-shift">Закрыть смену</button>' : ""}
      <button type="button" class="icon-button" data-action="edit-work-team" title="Настроить команду" aria-label="Настроить команду">${icon("settings")}</button></div>` : ""}</div>`;
}
function titleForView() {
  if (workTeam()) return workTeam().name;
  if (state.view === "teamInbox") return "На разбор";
  if (state.view === "checks") return "Проверки залов";
  if (state.view === "tasks") {
    if (state.scope === "watching") return "Наблюдаю";
    if (personalWorkspace()) return "Мои задачи";
    if (state.scope === "created") return "Созданные мной";
    if (state.scope === "assigned") return "Назначенные мне";
    if (state.scope === "home") return "Мой холл";
    if (state.scope === "hall") return tagName(state.hallId);
    return state.tagId ? tagName(state.tagId) : "Все задачи";
  }
  return {questions:{incoming:'Входящие вопросы',outgoing:'Исходящие вопросы',volunteer:'Вопросы волонтёров',unaddressed:'Вопросы без тегов'}[state.box],volunteers:'Мои волонтёры',admin:'Администрирование',deliveries:'Доставка в Telegram',account:'Мой профиль',notifications:'Уведомления'}[state.view] || 'связь?';
}
function inboxPendingCount() {
  const count = state.boot?.teamInboxPending;
  return Number.isInteger(count) && count > 0 ? count : 0;
}
function syncInboxCount() {
  const unread = (state.boot?.notifications || []).filter(item => !item.readAt).length;
  for (const button of $$('[data-nav="notifications"]')) {
    button.setAttribute("aria-description", unread ? "Непрочитанные уведомления" : "Все уведомления прочитаны");
    button.toggleAttribute("data-unread",unread > 0);
  }
  const badge = $(".team-inbox-count");
  if (!badge) return;
  const count = inboxPendingCount();
  badge.textContent = String(count);
  badge.hidden = !count;
  const button = badge.closest("button");
  button.title = count ? `Ждут вашего решения: ${count}` : "Нет задач на разбор";
  button.setAttribute("aria-description",button.title);
}
function navButton(view,label,iconName,extra={}) {
 const active=!state.teamId && state.view===view && Object.entries(extra).every(([key,val])=>String(state[key])===String(val));
 return `<button type="button" class="nav-button ${active?'active':''}" data-nav="${view}" ${active?'aria-current="page"':''} ${Object.entries(extra).map(([key,val])=>`data-${key.toLowerCase()}="${esc(val)}"`).join(' ')}>${icon(iconName)}<span>${esc(label)}</span>${view === "teamInbox" ? `<span class="team-inbox-count" aria-hidden="true" ${inboxPendingCount() ? "" : "hidden"}>${inboxPendingCount()}</span>` : ""}</button>`;
}
function setMenu(requested, restoreFocus=false) {
 const sidebar=$('#sidebar');if(!sidebar)return;
 const open=mobileViewport.matches&&requested;
 const trigger=$('.mobile-menu');
 sidebar.classList.toggle('open',open);
 sidebar.inert=mobileViewport.matches&&!open;
 $('.main').inert=open;
 $('.menu-scrim').hidden=!open;
 trigger.setAttribute('aria-expanded',String(open));
 if(open)$('.drawer-close').focus({preventScroll:true});
 else if(restoreFocus)trigger.focus({preventScroll:true});
}
const shortcutModifier = /Mac|iPad|iPhone/i.test(navigator.platform) ? "⌘" : "Ctrl";
function renderNavigation(user) {
  const all = { scope: "all", hallId: "", tagId: "" };
  const search = `<button class="nav-button command-trigger" type="button" data-action="command-palette" aria-haspopup="dialog"
      aria-keyshortcuts="Meta+K Control+K" title="Поиск и команды (⌘K / Ctrl+K)">${icon("search")}<span>Поиск и команды</span><kbd aria-hidden="true">${shortcutModifier} K</kbd></button>`;
  if (personalWorkspace(user)) return `<nav aria-label="Разделы приложения">${search}${navButton("tasks","Мои задачи","list",all)}${navButton("tasks","Наблюдаю","bell",{...all,scope:"watching"})}</nav>`;
  return `<nav aria-label="Разделы приложения">
    ${search}
    <div class="nav-label">Рабочее пространство</div>
    ${navButton("tasks", "Все задачи", "list", all)}
    ${navButton("tasks", "Назначенные мне", "check", {...all, scope: "assigned"})}
    ${navButton("tasks", "Созданные мной", "plus", {...all, scope: "created"})}
    ${navButton("tasks", "Наблюдаю", "bell", {...all, scope:"watching"})}
    ${state.boot.hallChecksEnabled ? navButton("checks", "Проверки залов", "hall") : ""}
    ${canManage() ? navButton("teamInbox","На разбор","inbox") : ""}
    ${canManage() ? navButton("volunteers", "Мои волонтёры", "users") : ""}
    ${navButton("questions", "Входящие вопросы", "inbox", {box: "incoming"})}
    ${canManage() ? navButton("questions", "Вопросы волонтёров", "message", {box: "volunteer"}) : ""}
    ${Array.isArray(state.boot.teams) ? `<details class="nav-group team-nav" data-nav-group="teams" open>
      <summary>${icon("users")}Команды</summary>
      ${state.boot.teams.map(team => `<button type="button" class="nav-button team-entry ${state.teamId === Number(team.id) ? "active" : ""}"
        data-team-dashboard="${Number(team.id)}" ${state.teamId === Number(team.id) ? 'aria-current="page"' : ""}>
        <span class="team-mark" aria-hidden="true">${esc(team.prefix)}</span><span>${esc(team.name)}</span></button>`).join("")}
      ${canManage() ? `<button type="button" class="nav-button team-create" data-action="create-work-team">${icon("plus")}<span>Создать команду</span></button>` : ""}
    </details>` : ""}
    <div class="nav-label">Площадка</div>
    ${user.homeHallId ? navButton("tasks", "Мой холл", "hall", {...all, scope: "home"}) : ""}
    <details class="nav-group sidebar-directions" data-nav-group="halls" ${state.hallId ? "open" : ""}>
      <summary>${icon("hall")}Залы</summary>
      ${hallTags().map(tag => navButton("tasks", tag.name, "hall", {...all, scope: "hall", hallId: tag.id})).join("")}
    </details>
    <details class="nav-group sidebar-directions" data-nav-group="directions" ${state.tagId ? "open" : ""}>
      <summary>${icon("tag")}Направления</summary>
      ${directionTags().map(tag => navButton("tasks", tag.name, "tag", {...all, tagId: tag.id})).join("")}
    </details>
    ${canManage() ? `<div class="nav-label">Управление</div>${navButton("deliveries", "Доставка в Telegram", "send")}` : ""}
    ${hasRole("admin") ? navButton("admin", "Администрирование", "settings") : ""}
  </nav>`;
}

function renderShell() {
  const sidebarScroll = $("#sidebar nav")?.scrollTop ?? 0;
  const user = me();
  const roles = (user.roles || []).map(role => roleNames[role]).join(" · ");
  $("#app").innerHTML = `<div class="app-shell">
    <div class="menu-scrim" data-action="dismiss-menu" hidden></div>
    <aside class="sidebar" id="sidebar">
      <button class="icon-button drawer-close" type="button" data-action="dismiss-menu"
        aria-label="Закрыть навигацию">${icon("close")}</button>
      <div class="workspace-brand"><span class="brand-mark" aria-hidden="true"><span class="signal-mark"><i></i><i></i><i></i></span></span>
        <span class="workspace-title">Штаб волонтёров<small>NERC · ICPC</small></span></div>
      ${renderNavigation(user)}
      <div class="sidebar-account">
        ${navButton("notifications", "Уведомления", "bell")}
        ${navButton("account", "Мой профиль", "users")}
        <button type="button" class="nav-button" data-action="logout">${icon("logout")}<span>Выйти</span></button>
      </div>
      <div class="sidebar-footer">
        <details class="appearance-settings">
          <summary>${icon("settings")}Оформление</summary>
          <label class="workspace-appearance" for="workspace-theme"><span>Тема</span>
          <select id="workspace-theme" aria-label="Тема оформления">
            <option value="system">Системная</option><option value="light">Светлая</option><option value="dark">Тёмная</option>
          </select>
          </label>
          <label class="workspace-appearance" for="workspace-progress"><span>Прогресс</span>
          <select id="workspace-progress" aria-label="Форма индикаторов прогресса">
            <option value="ring">Круги</option><option value="bar">Полосы</option>
          </select>
          </label>
        </details>
        <div class="connection" id="connection" role="status" ${state.offline ? "" : "hidden"}>Нет связи · повторяем подключение</div>
      </div>
    </aside>
    <main class="main">
      <header class="topbar ${state.view === "tasks" ? "topbar--board" : ""}">
        <button class="icon-button mobile-menu" data-action="menu" aria-label="Открыть навигацию"
          aria-controls="sidebar" aria-expanded="false">${icon("menu")}</button>
        <h1 class="workspace-heading ${state.view === "tasks" ? "board-title" : ""}" tabindex="-1">${esc(titleForView())}</h1>
        ${state.view === "tasks" ? `<button type="button" class="icon-button board-create-mobile" data-action="create-task" aria-label="Создать задачу" title="Создать задачу (C)" aria-keyshortcuts="C">${icon("plus")}</button>` : ""}
        <div class="top-right">
          ${personalWorkspace(user) ? "" : `<button class="icon-button" data-nav="notifications" aria-label="Уведомления" id="notification-button">${icon("bell")}</button>`}
          <button class="profile" data-nav="account" aria-label="Мой профиль">
            <span class="avatar">${esc(initials(user.name))}</span>
            <span><span class="profile-name">${esc(user.name)}</span><span class="profile-role">${esc(roles)}</span></span>
          </button>
          <button class="icon-button" data-action="logout" aria-label="Выйти">${icon("logout")}</button>
        </div>
      </header>
      <div id="page" class="page"></div>
    </main>
  </div>`;
  applyAppearance();
  syncInboxCount();
  setMenu(false);
  $("#sidebar nav").scrollTop = sidebarScroll;
  return renderPage();
}

function telegramNotice() {
  const telegram = state.boot.telegram;
  if (telegram?.mode === "external") return telegram.deliveryPausedReason || (telegram.configured ? "" : "Доставка ожидает подключения Shemplo.");
  return state.view === "tasks" && telegram?.configured === false ? "Telegram не настроен" : "";
}
const externalDeliveryPaused = () => state.boot.telegram?.mode === "external" && !state.boot.telegram.configured;

function telegramStatusLabel() {
  const message = telegramNotice();
  return `<small id="telegram-status" ${message ? "" : "hidden"}>${esc(message)}</small>`;
}

function syncTelegramStatus() {
  const label = $("#telegram-status");
  if (label) {
    const message = telegramNotice();
    if (label.textContent !== message) label.textContent = message;
    label.hidden = !message;
  }
  for (const button of $$("[data-telegram-link]")) button.disabled = externalDeliveryPaused();
}

function renderPage() {
 document.title = `${titleForView()} · Штаб волонтёров NERC`;
 const notice = ["volunteers", "deliveries"].includes(state.view) ? telegramStatusLabel() : "";
 $("#page").innerHTML = `${teamDashboardTools()}${notice}<div id="page-content"></div>`;

 if(state.view==='tasks')renderTasksPage();
 else if(state.view==='checks')renderChecksPage();
 else if(state.view==='teamInbox') {
   $("#page-content").innerHTML = `<nav class="question-box-tabs team-inbox-tabs" aria-label="Решения по задачам">
     ${[["pending","Ждут моего решения"],["reviewed","Просмотренные"]].map(([value,label]) =>
       `<button type="button" data-inbox-view="${value}" ${state.inboxView === value ? 'aria-current="page"' : ""}>${label}</button>`).join("")}</nav>
     <div id="team-inbox-results"><p class="loading-line" role="status">Загружаем задачи…</p></div>`;
 }
 else if(state.view==='questions'){
   const boxes = [["incoming","Входящие"],["outgoing","Исходящие"],
     ...(canManage() ? [["volunteer","От волонтёров"]] : []),["unaddressed","Без адресата"]];
   $('#page-content').innerHTML = `<nav class="question-box-tabs" aria-label="Очереди вопросов">${boxes.map(([box,label]) =>
     `<button type="button" data-question-box="${box}" ${state.box === box ? 'aria-current="page"' : ""}>${label}</button>`).join("")}</nav>
     <div id="questions-results" class="questions-list"><div class="loading-line">Загружаем вопросы…</div></div>`;
 }
 else if(state.view==='volunteers')$('#page-content').innerHTML=`${!state.teamId && hasRole("admin") ? `<div class="section-toolbar"><button class="button secondary small" data-action="neerc-import">Импорт из NEERC</button></div><p id="neerc-import-receipt" class="notice" role="status" tabindex="-1" hidden></p>` : ""}
   <div id="volunteers-results" class="volunteer-grid"><div class="loading-line">Загружаем волонтёров…</div></div>`;
 else if(state.view==='deliveries')$('#page-content').innerHTML='<div id="deliveries-results" class="panel"><div class="loading-line">Загружаем доставки…</div></div>';
 return loadCurrent().catch(error=>{
  if (error instanceof SessionChanged) throw error;
  const loading=$('#page-content .loading-line');
  if(loading)loading.outerHTML='<div class="empty load-error"><h3>Не удалось загрузить данные</h3><button type="button" class="button secondary" data-action="reload-view">Повторить</button></div>';
  toast(error.message,true);
 });
}
const boardColumns = [
  {status: "queued", label: "В очереди"},
  {status: "in_progress", label: "В работе"},
  {status: "done", label: "Выполнено"},
  {status: "cancelled", label: "Отменено"},
];

const boardSortLabels = {priority: "По приоритету", newest: "Сначала новые", oldest: "Сначала старые", updated: "По обновлению"};
const boardTagSets = {assign: "Назначать", watch: "Наблюдать"};

function boardTagIds() {
  const {tagIds, tagSet} = state.filters;
  return tagSet ? state.boot.boardTagSets?.[tagSet] || [] : tagIds;
}

function boardFilterCount() {
  const {status, assignment, blocked, openQuestions} = state.filters;
  return [status, assignment, blocked, openQuestions, boardTagIds().length].filter(Boolean).length;
}

const assignmentLabels = {"": "Все назначения", free: "Без назначений", assigned: "С назначениями", waiting: "Ожидают принятия"};

function assignmentFilter(selected) {
  return `<details class="assignment-filter">
    <summary><span id="assignment-filter-value" data-assignment-state="${selected}">${assignmentLabels[selected]}</span></summary>
    <div class="assignment-filter-options" role="group" aria-label="Назначения">
      ${Object.entries(assignmentLabels).map(([value, label]) => `<label data-assignment-state="${value}">
        <input type="radio" name="assignment" value="${value}" ${selected === value ? "checked" : ""}><span>${label}</span>
      </label>`).join("")}
    </div>
  </details>`;
}

function boardReadOnly() {
  const otherHall = state.scope === "hall" && me().homeHallId && Number(state.hallId) !== Number(me().homeHallId);
  return otherHall && !state.boot.settings.crossHall && !hasRole("admin");
}

function taskListLayout() {
  return readPreference("taskLayout", "list") === "board" ? "board" : "list";
}

function taskDisplayOptions() {
  const sort = readPreference("taskSort", "priority");
  return {sort:Object.hasOwn(boardSortLabels, sort) ? sort : "priority",
    hall:readPreference("taskHall", "true") !== "false",
    priority:readPreference("taskPriority", "true") !== "false",
    emptyColumns:readPreference("taskEmptyColumns", "true") !== "false"};
}

function renderDisplayMenu(display) {
  return `<details class="task-display" name="task-toolbar-menu">
    <summary title="Настроить вид (Shift+V)" aria-keyshortcuts="Shift+V">${icon("settings")}<span>Вид</span></summary>
    <div class="task-display-panel">
      <label class="field">Сортировка<select id="task-display-sort" name="sort" form="task-filters">
        ${Object.entries(boardSortLabels).map(([value,label]) => `<option value="${value}" ${value === display.sort ? "selected" : ""}>${label}</option>`).join("")}
      </select></label>
      <fieldset><legend>Поля задачи</legend>
        <label><input type="checkbox" data-task-property="hall" ${display.hall ? "checked" : ""}>Холл</label>
        <label><input type="checkbox" data-task-property="priority" ${display.priority ? "checked" : ""}>Приоритет</label>
      </fieldset>
      <label><input type="checkbox" data-show-empty-columns ${display.emptyColumns ? "checked" : ""}>Пустые колонки доски</label>
    </div>
  </details>`;
}

function renderTasksPage() {
  const filters = state.filters;
  const layout = taskListLayout();
  const history = state.taskPeriod === "history";
  $("#page-content").innerHTML = `
    <div class="board-tools">
      <form id="task-filters" class="filters">
        <label class="search">${icon("search")}
          <input type="search" name="q" value="${esc(filters.q)}" placeholder="Поиск" aria-label="Поиск по названию, описанию или номеру"
            title="Поиск задач в этом виде (⌘F / Ctrl+F)" aria-keyshortcuts="Meta+F Control+F">
          <kbd aria-hidden="true">${shortcutModifier} F</kbd>
        </label>
        <details class="board-filter-panel" name="task-toolbar-menu">
          <summary>${icon("filters")}<span>Фильтры</span><span id="board-filter-count" class="board-count" hidden></span></summary>
          <div class="board-filter-content">
            <fieldset class="board-status-filter" ${history ? "hidden" : ""}><legend>Статус</legend>
              <div class="board-status-bar">
                ${[{status:"", label:"Все"}, ...boardColumns].map(({status,label}) =>
                  `<button type="button" data-board-status="${status}" aria-pressed="${status === filters.status}">${label}</button>`).join("")}
              </div>
            </fieldset>
            ${assignmentFilter(filters.assignment)}
            <div class="filter-advanced">
              <label class="toggle-filter" ${history ? "hidden" : ""}><input type="checkbox" name="blocked" ${filters.blocked ? "checked" : ""}>Заблокированы</label>
              <label class="toggle-filter"><input type="checkbox" name="openQuestions" ${filters.openQuestions ? "checked" : ""}>Есть вопросы</label>
            </div>
            ${personalWorkspace() ? "" : `<div class="board-tag-sets" aria-label="Личные списки тегов" role="group">
              ${Object.entries(boardTagSets).map(([key, label]) => `<button class="button secondary small" type="button" data-board-tag-set="${key}" aria-pressed="${filters.tagSet === key}">${label}</button>`).join("")}
              <button class="muted-link" type="button" data-action="edit-board-tags">Настроить списки</button>
            </div>`}
            <fieldset class="board-tag-filter"><legend>Теги задач</legend>
              <div class="check-grid">${checkTags("tagIds", boardTagIds())}</div>
            </fieldset>
          </div>
        </details>
      </form>
      <div class="task-layout-switch" role="group" aria-label="Вид задач" aria-keyshortcuts="Meta+B Control+B">
        ${[["list", "list", "Список"], ["board", "grid", "Доска"]].map(([value, symbol, label]) =>
          `<button type="button" data-task-layout="${value}" aria-label="${label}" title="${label} (⌘B / Ctrl+B)" aria-pressed="${layout === value}">${icon(symbol)}</button>`).join("")}
      </div>
      ${renderDisplayMenu(taskDisplayOptions())}
      <button class="button primary board-create-desktop" data-action="create-task" title="Создать задачу (C)" aria-keyshortcuts="C">${icon("plus")} Создать задачу</button>
    </div>
    <div class="notice warning" id="board-read-only" ${boardReadOnly() ? "" : "hidden"}>Задачи этого холла доступны для просмотра.</div>
    <div class="board-summary">
      <div class="task-period-tabs" role="group" aria-label="Период задач">
        ${[["current","Текущая смена"],["history","Все выполненные"]].map(([value,label]) =>
          `<button type="button" data-task-period="${value}" aria-pressed="${state.taskPeriod === value}">${label}</button>`).join("")}
      </div>
      <span id="task-count"></span>
      <span id="visible-task-progress" ${history ? "hidden" : ""}></span>
      <button type="button" class="attention-filter" data-action="toggle-blocked" aria-pressed="${filters.blocked}" hidden>${icon("lock")}<span></span></button>
      ${telegramStatusLabel()}
      <button class="muted-link" type="button" data-action="clear-filters" id="clear-task-filters" hidden>Сбросить фильтры</button>
      <small id="sync-label" class="sync-label offline" role="status" ${state.offline ? "" : "hidden"}>Нет связи</small>
    </div>
    <div id="tasks-results"><div class="loading-line" role="status">Загружаем задачи…</div></div>`;
  syncTaskFilters();
}

function syncTaskFilters() {
  const assignment = $("#assignment-filter-value");
  assignment.textContent = assignmentLabels[state.filters.assignment];
  assignment.dataset.assignmentState = state.filters.assignment;
  $(".attention-filter").setAttribute("aria-pressed", String(state.filters.blocked));
  for (const button of $$("[data-board-status]")) {
    button.setAttribute("aria-pressed", String(button.dataset.boardStatus === state.filters.status));
  }
  for (const button of $$("[data-board-tag-set]")) {
    button.setAttribute("aria-pressed", String(button.dataset.boardTagSet === state.filters.tagSet));
  }
  const selected = new Set(boardTagIds());
  for (const input of $$("#task-filters [name=tagIds]")) input.checked = selected.has(Number(input.value));
  const count = $("#board-filter-count");
  const active = boardFilterCount();
  count.textContent = active;
  count.hidden = active === 0;
}

const priorityLabels = {low: "Низкий", normal: "Обычный", high: "Высокий"};

function taskOptionBadges(task) {
  const priority = Object.hasOwn(priorityLabels, task.priority) ? task.priority : "normal";
  const priorityBadge = priority !== "normal"
    ? `<span class="tag task-priority" data-priority="${priority}">Приоритет: ${priorityLabels[priority].toLowerCase()}</span>` : "";
  const strong = task.needsStrongVolunteers ? '<span class="tag strong-volunteers">Нужны сильные волонтёры</span>' : "";
  const count = task.volunteerTarget ? `<span class="tag volunteer-target">${icon("users")} Нужно: ${esc(task.volunteerTarget)}</span>` : "";
  return priorityBadge + strong + count;
}

const taskDescription = task => task.description?.trim() || task.title?.trim() || "Описание отсутствует";

function boardTitle(task) {
  const firstLine = (task.title?.trim() || task.description?.trim() || "").split(/\r?\n/, 1)[0];
  if (!firstLine) return `Задача ${taskCode(task)}`;
  const characters = Array.from(firstLine);
  if (characters.length <= 88) return firstLine;
  const prefix = characters.slice(0, 87).join("");
  const lastSpace = prefix.lastIndexOf(" ");
  return (lastSpace > 50 ? prefix.slice(0, lastSpace) : prefix).trimEnd() + "…";
}

const priorityRank = {low: 0, normal: 1, high: 2};
const taskTags = task => task.tagIds?.length ? task.tagIds : task.hallId ? [task.hallId] : [];
const hasActiveBlocker = task => task.blocked && !isTerminal(task);

function sortBoardTasks(a, b, order) {
  const newest = Number(b.id) - Number(a.id);
  switch (order) {
    case "newest": return newest;
    case "oldest": return -newest;
    case "updated": return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || newest;
    default: return Number(Boolean(b.blocked)) - Number(Boolean(a.blocked)) ||
      (priorityRank[b.priority] ?? 1) - (priorityRank[a.priority] ?? 1) || newest;
  }
}

function combineHallTasks(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    const key = task.groupId ? `group:${task.groupId}` : `task:${task.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  return [...groups.values()].map(members => {
    if (members.length === 1) return members[0];
    const representative = members.reduce((latest, task) => Number(task.id) > Number(latest.id) ? task : latest);
    const statuses = new Set(members.map(task => task.status));
    const partiallyFinished = statuses.has("queued") && (statuses.has("done") || statuses.has("cancelled"));
    const status = statuses.has("in_progress") || partiallyFinished ? "in_progress"
      : statuses.has("queued") ? "queued" : statuses.has("done") ? "done" : "cancelled";
    const highest = members.reduce((best, task) => (priorityRank[task.priority] ?? 1) > (priorityRank[best.priority] ?? 1) ? task : best);
    const updated = members.reduce((latest, task) => Date.parse(task.updatedAt) > Date.parse(latest.updatedAt) ? task : latest);
    return {...representative, title:representative.publicationTitle || representative.title, status, priority:highest.priority, updatedAt:updated.updatedAt,
      blocked:members.some(hasActiveBlocker), openQuestions:members.reduce((count, task) => count + (Number(task.openQuestions) || 0), 0),
      needsStrongVolunteers:members.some(task => task.needsStrongVolunteers),
      tagIds:ids(members.flatMap(taskTags)).filter(id => getTag(id)?.kind !== "hall"), hallMembers:members};
  });
}

function taskCompletion(tasks, label) {
  const total = tasks.length;
  if (!total) return '<span class="progress-caption">Нет задач для расчёта</span>';
  let done = 0, cancelled = 0;
  for (const task of tasks) {
    if (task.status === "done") done++;
    else if (task.status === "cancelled") cancelled++;
  }
  const completedText = `Выполнено ${done} из ${total}`;
  const cancelledText = cancelled ? `Отменено ${cancelled} из ${total}` : "";
  return `<span class="task-completion workflow-progress">
    <span class="progress-label progress-caption">${completedText}</span>
    ${progressTrack(done, total, `${label}. ${completedText}`)}
    ${cancelledText ? `<small class="progress-cancelled">${cancelledText}</small>` : ""}</span>`;
}

const awaitsAcceptance = task => task.awaitingAcceptance ?? task.assignments?.some(person => !person.acceptedAt);

function taskStaffing(task) {
  if (task.status === "in_progress" && Array.isArray(task.assignments) && !task.assignments.length && !task.claimedBy && !task.assignedBy) {
    return {state:"unassigned", label:"Нужен исполнитель"};
  }
  if (task.status !== "queued") return null;
  if (awaitsAcceptance(task)) return {state:"assigned", label:"Ждёт принятия"};
  if (task.claimedBy || task.assignedBy || task.assignments?.length) return {state:"assigned", label:"Есть исполнитель"};
  return {state:"unassigned", label:"Нужен исполнитель"};
}

function hallStaffing(halls) {
  const states = halls.map(taskStaffing);
  const unassigned = states.filter(item => item?.state === "unassigned").length;
  if (unassigned) return {state:unassigned === halls.length ? "unassigned" : "mixed",
    label:`Без исполнителя: ${unassigned} из ${halls.length}`};
  if (states.length && states.every(item => item?.state === "assigned")) {
    return {state:"assigned", label:halls.every(awaitsAcceptance) ? "Ждут принятия" : "Есть исполнители"};
  }
  return null;
}

const staffingAttribute = staffing => staffing ? ` data-staffing="${staffing.state}"` : "";
const staffingLabel = staffing => staffing ? `<span class="task-staffing-label"${staffingAttribute(staffing)}>${esc(staffing.label)}</span>` : "";

function taskRowOwner(task) {
  if (task.hallMembers) return taskCompletion(task.hallMembers, "Выполнение по холлам");
  const people = [...new Set([task.claimedBy, ...(task.assignments || []).map(item => item.volunteerId)].filter(Boolean))];
  if (!people.length) return "";
  const names = people.map(userName);
  return `<span class="task-owner-avatar" aria-hidden="true">${esc(initials(names[0]))}</span>
    <span class="task-owner-name" title="${esc(names.join(", "))}">${esc(names[0])}${names.length > 1 ? ` +${names.length - 1}` : ""}</span>`;
}

function renderTaskCard(task) {
  const members = task.hallMembers;
  const staffing = members ? hallStaffing(members) : taskStaffing(task);
  const id = Number(task.id);
  const priority = Object.hasOwn(priorityLabels, task.priority) ? task.priority : "normal";
  const location = members ? `Холлов: ${members.length}` : task.hallId ? tagName(task.hallId) : "Общая очередь";
  const assignable = !members && canAssignTask(task);
  const editable = !members && task.canSetStatus === true;
  const blocked = hasActiveBlocker(task) ? `<span class="task-row-blocked">${icon("lock")} Блокировка</span>` : "";
  const questions = task.openQuestions ? `<span class="board-card-questions" title="Открытых вопросов: ${Number(task.openQuestions)}" aria-label="Открытых вопросов: ${Number(task.openQuestions)}">${icon("message")} ${Number(task.openQuestions)}</span>` : "";
  return `<li class="task-row"${staffingAttribute(staffing)}>
    <button class="board-card"${staffingAttribute(staffing)} ${members ? "data-open-task-group" : "data-open-task"}="${id}" type="button" aria-keyshortcuts="ArrowDown ArrowUp J K Space Enter" title="Открыть задачу · Пробел для просмотра">
      <span class="task-code">${esc(taskCode(task))}${members ? ` <small title="Ещё задач по холлам">+${members.length - 1}</small>` : ""}</span>
      <span class="board-card-heading">
        <span class="board-card-description">${esc(boardTitle(task))}</span>
        ${staffingLabel(staffing)}
        ${blocked || questions ? `<span class="task-row-flags">${blocked}${questions}</span>` : ""}
      </span>
      <span class="task-row-location">${esc(location)}</span>
      <span class="task-row-priority" data-priority="${priority}" title="Приоритет: ${priorityLabels[priority]}"><span class="task-priority-meter" aria-hidden="true"><i></i><i></i><i></i></span><span class="task-priority-label">${priorityLabels[priority]}</span></span>
      <span class="task-row-owner"${assignable ? " hidden" : ""}>${assignable ? "" : taskRowOwner(task)}</span>
    </button>
    ${editable ? taskStatusControl(task, undefined, true) : `<span class="task-row-status-static" role="img" aria-label="${esc(statusNames[task.status])}" title="${esc(statusNames[task.status])}"><i class="task-state-icon" aria-hidden="true"></i></span>`}
    ${assignable ? `<button class="task-row-assign" type="button" data-action="assign" data-id="${id}" aria-label="Назначить на задачу ${esc(taskCode(task))}">${icon("users")} Назначить</button>` : ""}
  </li>`;
}

function renderTaskResults() {
  const results = $("#tasks-results");
  if (!results) return;
  const statusFilter = state.taskPeriod === "history" ? "done" : state.filters.status;
  const layout = taskListLayout();
  const selectedTags = new Set(boardTagIds());
  const {checkSource} = state.filters;
  const matching = state.tasks.filter(task => (!statusFilter || task.status === statusFilter) &&
    (!checkSource || task.description?.endsWith("\n\n" + checkSource)) &&
    (!state.filters.blocked || hasActiveBlocker(task)) &&
    (!selectedTags.size || taskTags(task).some(id => selectedTags.has(Number(id)))));
  const boardTasks = state.scope === "all" && !state.hallId && !state.tagId ? combineHallTasks(matching) : matching;
  const display = taskDisplayOptions();
  const tasks = boardTasks.sort((a,b) => sortBoardTasks(a,b,display.sort));
  const visibleTasks = tasks.flatMap(task => task.hallMembers || [task]);
  const taskCount = visibleTasks.length;
  const itemLabel = layout === "list" ? "Строк" : "Карточек";
  $("#task-count").textContent = taskCount === tasks.length ? `Задач: ${taskCount}` : `Задач: ${taskCount} · ${itemLabel}: ${tasks.length}`;
  $("#visible-task-progress").innerHTML = taskCompletion(visibleTasks, "Выполнение задач в текущей выборке");
  const blockerCount = visibleTasks.filter(hasActiveBlocker).length;
  const attentionFilter = $(".attention-filter");
  $("span", attentionFilter).textContent = `Блокировки · ${blockerCount}`;
  attentionFilter.hidden = !blockerCount && !state.filters.blocked;
  const filtered = Boolean(boardFilterCount() || state.filters.q);
  $("#clear-task-filters").hidden = !filtered;
  const columns = boardColumns.filter(column => !statusFilter || column.status === statusFilter)
    .map(column => ({...column, cards:tasks.filter(task => task.status === column.status)}))
    .filter(column => column.cards.length || layout === "board" && display.emptyColumns);
  results.innerHTML = `<div class="task-board" data-layout="${layout}" data-period="${state.taskPeriod}"
      data-show-hall="${display.hall}" data-show-priority="${display.priority}" style="--column-count:${columns.length || 1}">
    ${layout === "list" && tasks.length ? `<div class="task-list-head" aria-hidden="true">
      <span>№</span><span>Задача</span><span class="hall-heading">Холл</span><span class="priority-heading">Приоритет</span><span>Исполнитель</span></div>` : ""}
    ${columns.map(({status, label, cards}) => {
      return `<section class="board-column" data-status="${status}" aria-labelledby="board-${status}">
        <header class="board-column-header">
          <h2 id="board-${status}">${label}</h2>
          <span class="board-count" aria-label="${itemLabel}: ${cards.length}">${cards.length}</span>
        </header>
        ${cards.length ? `<ul class="board-cards">${cards.map(renderTaskCard).join("")}</ul>`
          : '<p class="board-empty">Нет задач</p>'}
      </section>`;
    }).join("") || `<p class="board-empty task-list-empty">${filtered ? "По этим фильтрам задач нет" : state.taskPeriod === "history" ? "Выполненных задач пока нет" : "Задач пока нет"}</p>`}
  </div>`;
}

function taskTeamNames(task) {
  const links = ids(task.teamIds);
  return links.length ? links.map(id => esc(workTeam(id)?.name || `Команда #${id}`)).join(" · ") : "Без команды";
}
function taskTeamLine(task) {
  return task.teamIds?.length ? `<span>Команды</span> ${taskTeamNames(task)}` : "Без команды";
}

function syncTeamChoices(form, linked = [], initial) {
  const teams = state.boot.teams || [];
  const pickup = form.id === "team-pickup-form";
  const existing = new Set(ids(linked));
  const curated = new Set(ids(pickup ? state.teamInbox.find(task => Number(task.id) === Number(form.dataset.taskId))?.curatedTeamIds : []));
  const container = $(".team-destination-options",form);
  const selected = initial || $$('input[name=teamIds]:checked:not(:disabled)',form).map(input => Number(input.value));
  const signature = JSON.stringify([teams.map(({id,name}) => [id,name]), [...existing], [...curated]]);
  if (container.dataset.snapshot !== signature) {
    const focused = container.contains(document.activeElement) ? document.activeElement.value : null;
    const selectedIds = new Set(selected);
    container.innerHTML = teams.map(team => {
      const id = Number(team.id);
      return `<label class="team-choice"><input type="checkbox" name="teamIds" value="${id}" ${selectedIds.has(id) ? "checked" : ""}>
        <span>${esc(team.name)}</span>${curated.has(id) ? "<small>Закреплена в дашборде</small>" : existing.has(id) ? "<small>Уже включена другим решением</small>" : ""}</label>`;
    }).join("") || '<span class="muted">Команд пока нет</span>';
    container.dataset.snapshot = signature;
    if (focused) $(`input[value="${CSS.escape(focused)}"]:not(:disabled)`,container)?.focus({preventScroll:true});
    const notice = $(".team-selection-notice",form);
    if (selected.some(id => !teams.some(team => Number(team.id) === id))) {
      notice.textContent = "Выбранная команда удалена. Проверьте получателей.";
    } else if (pickup) {
      notice.textContent = "";
    }
  }
  if (pickup) $("[type=submit]",form).disabled = form.stale || !$('input[name=teamIds]:checked:not(:disabled)',form);
}

const inboxRequests = new Map();
const inboxRequestId = id => `${sessionVersion}:${id}`;
function renderTeamInbox() {
  const target = $("#team-inbox-results");
  if (!target || !canManage()) return;
  const reviewed = state.inboxView === "reviewed";
  const teams = state.boot.teams || [];
  const focus = document.activeElement?.closest(".team-inbox-row button");
  const taskFocused = focus?.closest(".team-inbox-row")?.dataset.inboxTask;
  target.innerHTML = state.teamInbox.length ? state.teamInbox.map(task => {
    const id = Number(task.id);
    const disabled = inboxRequests.get(inboxRequestId(id))?.busy ? "disabled" : "";
    const title = boardTitle(task);
    const review = {take:"Принято вами",reject:"Отклонено вами"}[task.myReview];
    return `<article class="team-inbox-row" data-inbox-task="${id}">
      <div class="inbox-task-main"><button class="inbox-task-title" type="button" data-open-task="${id}"><small>${esc(taskCode(task))}</small> ${esc(title)}</button>
        <div class="inbox-task-meta">${taskStatusControl(task)} ${task.hallId ? tagBadge(getTag(task.hallId) || {name:tagName(task.hallId)}) : ""}
        <span class="inbox-team-links">${taskTeamNames(task)}</span>${reviewed && review ? `<small class="inbox-review-result">${review}</small>` : ""}</div></div>
      <div class="inbox-actions"><button type="button" class="button secondary small" data-action="take-inbox-task" data-id="${id}" ${reviewed || teams.length ? disabled : 'disabled title="Сначала создайте команду"'}>${reviewed ? "Изменить решение" : "Принять"}</button>
        ${reviewed ? "" : `<button type="button" class="button ghost small" data-action="skip-inbox-task" data-id="${id}" title="Записать ваш отказ от участия. Остальные менеджеры смогут принять задачу." ${disabled}>Отклонить</button>`}</div></article>`;
  }).join("") : reviewed ? empty("Просмотренных задач пока нет","Здесь появятся задачи, по которым вы приняли решение.") :
    empty("Все задачи разобраны","Новые задачи без команды появятся здесь.");
  if (taskFocused) {
    const row = $(`[data-inbox-task="${CSS.escape(taskFocused)}"]`,target);
    (row && (focus.dataset.action ? $(`[data-action="${CSS.escape(focus.dataset.action)}"]`,row) : $("[data-open-task]",row)))?.focus({preventScroll:true});
  }
  const form = $("#team-pickup-form");
  if (form && isCurrentDialogForm(form) && !form.attempt) {
    const task = state.teamInbox.find(item => Number(item.id) === Number(form.dataset.taskId));
    if (task) {
      if (form.reviewVersion !== task.reviewVersion) staleTeamDecision(form);
      syncTeamChoices(form,task.otherTeamIds);
    } else { closeModal(); toast("Задача больше не ждёт вашего решения."); }
  }
}

function staleTeamDecision(form) {
  form.stale = true;
  $("[type=submit]",form).disabled = true;
  $("[data-action=reject-team-decision]",form)?.setAttribute("disabled","");
  $("[data-action=reload-team-decision]",form).hidden = false;
  workTeamNotice(form, "Ваше решение изменилось. Обновите данные перед сохранением.");
}

function showTeamPickup(id) {
  const task = state.teamInbox.find(item => Number(item.id) === id);
  const previous = inboxRequests.get(inboxRequestId(id));
  if (!canManage() || !task || previous?.busy) return;
  const editing = Boolean(task.myReview);
  showModal("team-pickup",`${modalHead(editing ? "Изменить решение" : "Принять задачу для команд",`${taskCode(task)} · ${boardTitle(task)}`)}
    <form class="modal-body form-stack" id="team-pickup-form" data-task-id="${id}">
      <fieldset class="team-destinations"><legend>Мой выбор команд</legend><div class="team-destination-options"></div></fieldset>
      ${task.myReview === "take" && !task.myTeamIds?.length ? '<p class="field-hint">У прежнего решения не сохранён список команд. Укажите свой текущий выбор.</p>' : ''}
      <p class="team-selection-notice field-hint" role="status"></p><p class="team-form-notice notice" role="alert" hidden></p>
      <button type="button" class="button secondary small" data-action="reload-team-decision" hidden>Обновить данные</button>
      <div class="modal-footer">${task.myReview === "take" ? '<button type="button" class="button danger small" data-action="reject-team-decision">Отклонить</button>' : ''}
      <button type="button" class="button secondary" data-action="close-modal">Отмена</button>
      <button type="submit" class="button primary" disabled>${editing ? "Сохранить" : "Принять"}</button></div></form>`);
  const form = $("#team-pickup-form");
  form.reviewVersion = task.reviewVersion;
  syncTeamChoices(form,task.otherTeamIds,previous?.body.teamIds || task.myTeamIds || []);
  if (previous) {
    form.attempt = previous;
    uncertainTeamDecision(form);
  }
  $('input:not(:disabled),button:not([hidden]):not(:disabled)',form)?.focus();
}
function uncertainTeamDecision(form) {
  for (const control of $$("input,[data-action=reject-team-decision]",form)) control.disabled = true;
  const retry = $("[type=submit]",form);
  retry.disabled = false;
  retry.textContent = "Повторить отправку";
  const action = form.attempt?.action === "reject" ? "отказ" : "выбор команд";
  workTeamNotice(form,`Сервер не подтвердил решение. Повторите отправку, чтобы проверить ваш ${action}.`);
}
async function decideInbox(id, form, requestedAction) {
  const key = inboxRequestId(id);
  const previous = inboxRequests.get(key);
  if (!canManage() || state.view !== "teamInbox" || previous?.busy || form?.stale) return;
  const task = state.teamInbox.find(item => Number(item.id) === id);
  if (!task && !form?.attempt || !form && state.inboxView !== "pending") return;
  const action = form?.attempt?.action || requestedAction || (form ? "take" : "reject");
  if (!form && previous && previous.action !== action) {
    showTeamPickup(id);
    return;
  }
  const choices = form && $$('input[name=teamIds]:checked',form).map(input => Number(input.value));
  if (action === "take" && !form.attempt && !choices.length) return;
  const version = form ? form.reviewVersion : task.reviewVersion;
  const body = action === "take" ? {teamIds:choices,reviewVersion:version} : {reviewVersion:version};
  const attempt = form?.attempt || previous || {action,body,key:requestKey()};
  if (form) {
    form.attempt = attempt;
    for (const control of $$("input,[type=submit],[data-action=reject-team-decision]",form)) control.disabled = true;
  }
  attempt.busy = true;
  inboxRequests.set(key,attempt);
  renderTeamInbox();
  try {
    await post(`/api/team-inbox/${id}/${attempt.action}`,attempt.body,{"Idempotency-Key":attempt.key});
  } catch (error) {
    if (error instanceof SessionChanged) return;
    attempt.busy = false;
    const uncertain = !error.status || error.status >= 500;
    if (!uncertain) inboxRequests.delete(key);
    if (form && isCurrentDialogForm(form)) {
      if (uncertain) uncertainTeamDecision(form);
      else {
        form.attempt = null;
        delete $(".team-destination-options",form).dataset.snapshot;
        syncTeamChoices(form,task?.otherTeamIds,choices);
        const reject = $("[data-action=reject-team-decision]",form);
        if (reject) reject.disabled = false;
        if (error.status === 409) staleTeamDecision(form);
        else workTeamNotice(form,error.message);
      }
    } else if (!form) reportError(error);
    if (!uncertain) await refreshAfterAction(null);
    else renderTeamInbox();
    return;
  }
  inboxRequests.delete(key);
  const stillHere = state.view === "teamInbox" && (!form || isCurrentDialogForm(form));
  if (form && isCurrentDialogForm(form)) closeModal();
  if (stillHere) toast(attempt.action === "take" ? "Участие команд подтверждено" : "Ваш отказ записан.");
  await refreshAfterAction(null);
}

const listViews = {
  tasks: {render: renderUpdatedBoard, path: taskListPath},
  teamInbox: {render:renderTeamInbox, field:"tasks", path:() => `/api/team-inbox?view=${state.inboxView}`},
  checks: {render: renderHallChecks, path: () => "/api/hall-checks"},
  questions: {render: renderQuestionResults, path: () => `/api/questions?box=${encodeURIComponent(state.box)}`},
  volunteers: {render: renderVolunteers, path: () => state.teamId ? `/api/volunteers?teamId=${state.teamId}` : "/api/volunteers"},
  deliveries: {render: renderDeliveries, path: () => "/api/deliveries"},
};

function taskListPath() {
  const {scope, hallId, tagId, filters: {q, assignment, blocked, openQuestions}} = state;
  const params = new URLSearchParams({scope});
  for (const [key, value] of Object.entries({teamId:state.teamId, hallId, tagId, q, assignment, blocked, openQuestions})) {
    if (value) params.set(key, value === true ? "1" : value);
  }
  if (state.taskPeriod === "history") params.set("status","done");
  else if (!state.filters.checkSource) params.set("shift","current");
  return `/api/tasks?${params}`;
}

let pageRequest = 0;
let pageRevision;
let renderedPage;

function editingPage() {
  if (state.view !== "questions" && state.view !== "admin") return false;
  const page = $("#page-content");
  return hasDraft(page) || (page?.contains(document.activeElement) && document.activeElement.matches("input,textarea,select"));
}

async function loadCurrent(preserveQuestionDrafts = false) {
  if (!state.boot) return;
  const {view, boot} = state;
  const page = $("#page-content");
  const request = ++pageRequest;
  pageRevision = undefined;
  const current = () => request === pageRequest && page.isConnected && state.boot?.csrf === boot.csrf;
  const list = listViews[view];
  const path = list?.path();
  let items, deliveryProgress;
  if (list) {
    try {
      const data = await api(path);
      if (view === "deliveries") deliveryProgress = data.progress;
      if (view === "checks" && !Array.isArray(data.checks)) throw new Error("Не удалось прочитать проверки залов.");
      items = listFrom(data, list.field || view);
    } catch (error) {
      if (view === "checks" && current() && !(error instanceof SessionChanged)) {
        setChecksUnavailable(true);
        return;
      }
      if (error instanceof SessionChanged || current()) throw error;
      return;
    }
    if (!current() || path !== list.path()) return;
    if (view === "checks") setChecksUnavailable(false);
  }
  // An unchanged result must leave the DOM (including focus and unsent form data) intact.
  let context = [directoryVersion, state.teamId];
  if (view === "tasks") context = [context, path, boardTagIds(), state.filters.checkSource];
  if (view === "teamInbox") context = [context, path, boot.teams?.map(({id,name}) => [id,name])];
  if (view === "notifications") context = [boot.notifications,canManage(),boot.teamInboxPending];
  if (view === "account") context = null;
  if (view === "deliveries") context = [context, deliveryProgress];
  const signature = JSON.stringify([context, items]);
  if (renderedPage?.page !== page || renderedPage.signature !== signature) {
    if (editingPage() && !(view === "questions" && preserveQuestionDrafts)) return;
    if (list) {
      state[view] = items;
      if (view === "deliveries") state.deliveryProgress = deliveryProgress;
      list.render();
    }
    else if (view === "admin") renderAdmin();
    else if (view === "account") renderAccount();
    else if (view === "notifications") renderNotifications();
    renderedPage = {page, signature};
  }
  pageRevision = boot.revision;
}

function renderUpdatedBoard() {
  const control = document.activeElement?.closest(".board-card, .task-row-assign, .task-row-status");
  let focusSelector;
  if (control?.dataset.action) focusSelector = `#tasks-results [data-action="${CSS.escape(control.dataset.action)}"][data-id="${CSS.escape(control.dataset.id)}"]`;
  else if (control) {
    const attr = control.hasAttribute("data-open-task-group") ? "data-open-task-group" : "data-open-task";
    focusSelector = `.board-card[${attr}="${CSS.escape(control.getAttribute(attr))}"]`;
  }
  const scrollTop = window.scrollY;
  syncTaskFilters();
  renderTaskResults();
  if (window.scrollY !== scrollTop) window.scrollTo({top: scrollTop, behavior: "instant"});
  if (focusSelector) {
    const restored = $(focusSelector) || (control.dataset.id && $(`[data-open-task="${CSS.escape(control.dataset.id)}"]`, $("#tasks-results")));
    (restored || $(".workspace-heading"))?.focus({preventScroll:true});
  }
}
const pageScroll = new Map();

function pageKey({view, scope, hallId, tagId, box, teamId, inboxView, taskPeriod}) {
  if (view === "teamInbox") return `${view}:${inboxView}`;
  if (view === "tasks") return `${view}:${teamId || ""}:${scope}:${hallId}:${tagId}:${taskPeriod}`;
  if (teamId) return `team:${teamId}:${view}`;
  return view === "questions" ? `${view}:${box}` : view;
}

function navigate(view, options = {}) {
  options = {teamId:null, taskPeriod:"current", ...options};
  if (options.taskPeriod !== state.taskPeriod && !options.filters) options.filters = initialFilters();
  if (state.teamId !== options.teamId) options = {scope:"all", hallId:"", tagId:"", filters:initialFilters(), ...options};
  const from = pageKey(state);
  const to = pageKey({...state, ...options, view});
  if (from === to) {
    setMenu(false, mobileViewport.matches);
    return;
  }
  clearTimeout(searchTimer);
  pageScroll.set(from, window.scrollY);
  if (state.teamId !== options.teamId) Object.assign(state, {tasks:[], volunteers:[]});
  Object.assign(state, options, {view});
  const ready = renderShell();
  const page = $("#page");
  const scrollTop = pageScroll.get(to) ?? 0;
  window.scrollTo({top: 0, behavior: "instant"});
  $(".main h1")?.focus({preventScroll: true});
  ready.then(() => {
    if (!scrollTop) return;
    if ($("#page") === page && window.scrollY === 0) {
      window.scrollTo({top: scrollTop, behavior: "instant"});
    }
  }).catch(reportError);
}
function showModal(type,html) {
 const modal = $("#modal");
 const scrollTop = modal.open && state.modalType === type ? modal.scrollTop : 0;
 state.modalType = type;
 const layout = currentTaskLayout();
 if (layout) state.taskLayout = layout;
 modal.className = "modal";
 modal.dataset.kind = type;
 modal.setAttribute("aria-label", type === "commands" ? "Поиск и команды" : "Диалог");
 modal.innerHTML = html;
 if (!modal.open) modal.showModal();
 modal.scrollTop = scrollTop;
}
function closeModal(){const modal=$('#modal');if(modal.open)modal.close();state.modalType=null;state.detailId=null;state.detail=null;state.taskGroupEntry=null;}
const modalHead=(title,subtitle='')=>`<div class="modal-head"><div><h2>${esc(title)}</h2>${subtitle?`<small>${esc(subtitle)}</small>`:''}</div><button type="button" class="icon-button" data-action="close-modal" aria-label="Закрыть">${icon('close')}</button></div>`;
function focusTaskSearch() {
  if (state.view !== "tasks") navigate("tasks",{scope:"all", hallId:"", tagId:"", filters:initialFilters()});
  const field = $('#task-filters [name="q"]');
  field?.focus();
  field?.select();
}

function showCommandPalette() {
  const modal = $("#modal");
  if (!state.boot || modal.open) return;
  showModal("commands", `<div class="command-palette">
    <div class="command-field">${icon("search")}
      <input id="command-input" role="combobox" aria-label="Поиск задач и команд" aria-controls="command-options"
        aria-expanded="true" aria-autocomplete="list" autocomplete="off" placeholder="Поиск задач и команд…" maxlength="250">
      <button class="icon-button" type="button" data-action="close-modal" aria-label="Закрыть">${icon("close")}</button>
    </div>
    <div id="command-options" role="listbox" aria-label="Результаты"></div>
    <p class="command-message" role="status" hidden></p>
  </div>`);
  const input = $("#command-input"), list = $("#command-options"), message = $(".command-message",modal);
  let rows = [], matches = [], active = 0, pending, search;
  const live = () => modal.open && input.isConnected && state.modalType === "commands";
  function navRows() {
    const selectors = ['[data-nav="tasks"][data-scope="all"][data-tagid=""]','[data-nav="tasks"][data-scope="assigned"]',
      '[data-nav="tasks"][data-scope="created"]','[data-nav="teamInbox"]','[data-nav="volunteers"]'];
    return selectors.map(selector => $(selector, $("#sidebar nav"))).filter(Boolean).map(button => ({
      group:"Переход", label:$("span",button).textContent, glyph:$("svg",button).outerHTML,
      run:() => button.isConnected && button.click(),
    }));
  }
  function render(note = "") {
    if (!live()) return;
    const q = input.value.trim().toLowerCase();
    const layout = $('.task-layout-switch [aria-pressed="false"]');
    const display = $(".task-display > summary");
    const period = $('[data-task-period][aria-pressed="false"]');
    const commands = [
      {group:"Действия", label:"Создать задачу", glyph:icon("plus"), run:showCreateTask},
      {group:"Действия", label:"Поиск задач в этом виде", glyph:icon("search"), run:focusTaskSearch},
      ...(layout ? [{group:"Действия", label:layout.dataset.taskLayout === "board" ? "Показать доску" : "Показать список",
        glyph:icon(layout.dataset.taskLayout === "board" ? "grid" : "list"), run:() => layout.click()}] : []),
      ...(display ? [{group:"Действия", label:"Настроить вид", glyph:icon("settings"), run:() => {
        if (!display.parentElement.open) display.click();
        display.focus();
      }}] : []),
      ...(period ? [{group:"Переход", label:period.textContent, glyph:icon("clock"), run:() => period.click()}] : []),
      ...navRows(),
    ].filter(row => row.label.toLowerCase().includes(q));
    const teams = personalWorkspace() ? [] : (state.boot.teams || []).filter(team => team.name.toLowerCase().includes(q)).slice(0,8);
    rows = [...commands, ...teams.map(team => ({
      group:"Команды", label:team.name, glyph:icon("users"), run:() => workTeam(team.id) && navigate("tasks",{teamId:Number(team.id)}),
    })), ...matches.map(task => ({
      group:"Задачи", label:boardTitle(task), glyph:icon("list"), detail:`${taskCode(task)} · ${statusNames[task.status] || ""}`,
      run:() => openTask(task.id).catch(reportError),
    }))];
    active = Math.min(active, Math.max(0,rows.length-1));
    list.innerHTML = rows.map((row,i) => `${i === 0 || row.group !== rows[i-1].group ? `<div class="command-group" role="presentation">${row.group}</div>` : ""}
      <div role="option" class="command-option" id="command-option-${i}" data-index="${i}" aria-selected="${i === active}">
        ${row.glyph}<span>${esc(row.label)}</span>${row.detail ? `<small>${esc(row.detail)}</small>` : ""}
      </div>`).join("");
    if (rows.length) input.setAttribute("aria-activedescendant",`command-option-${active}`);
    else input.removeAttribute("aria-activedescendant");
    message.textContent = note || (rows.length ? "" : "Совпадений нет");
    message.hidden = !message.textContent;
  }
  function update() {
    clearTimeout(pending);
    search?.abort();
    matches = [];
    active = 0;
    const q = input.value.trim();
    if (!q || q === "#") { render(); return; }
    render("Ищем задачи…");
    const controller = search = new AbortController();
    pending = setTimeout(async () => {
      if (!live() || controller.signal.aborted) return;
      try {
        const data = await api(`/api/task-suggestions?q=${encodeURIComponent(q)}`,{signal:controller.signal});
        if (!live() || controller.signal.aborted) return;
        matches = listFrom(data,"tasks").slice(0,8);
        render();
      } catch (error) {
        if (live() && !controller.signal.aborted && !(error instanceof SessionChanged)) render("Не удалось загрузить задачи.");
      }
    },180);
  }
  function activate(i) {
    if (!live() || !rows[i]) return;
    const action = rows[i].run;
    clearTimeout(pending);
    search?.abort();
    closeModal();
    setMenu(false, mobileViewport.matches);
    action();
  }
  input.addEventListener("input",event => { if (!event.isComposing) update(); });
  input.addEventListener("compositionstart",() => { clearTimeout(pending); search?.abort(); });
  input.addEventListener("compositionend",update);
  input.addEventListener("keydown",event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); closeModal(); return; }
    if (event.key === "Enter") { event.preventDefault(); activate(active); return; }
    if (!rows.length || !["ArrowDown","ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    list.children.namedItem(`command-option-${active}`).setAttribute("aria-selected","false");
    active = (active + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    const option = list.children.namedItem(`command-option-${active}`);
    option.setAttribute("aria-selected","true");
    input.setAttribute("aria-activedescendant",option.id);
    option.scrollIntoView({block:"nearest"});
  });
  function cleanupOnClose() {
    // A close event from the previous dialog can arrive after this palette has opened.
    if (live()) return;
    clearTimeout(pending);
    search?.abort();
    modal.removeEventListener("close", cleanupOnClose);
  }
  modal.addEventListener("close", cleanupOnClose);
  list.addEventListener("mousedown",event => event.preventDefault());
  list.addEventListener("click",event => {
    const option = event.target.closest("[data-index]");
    if (option) {
      event.stopPropagation();
      activate(Number(option.dataset.index));
    }
  });
  render();
  input.focus();
}

function checkTags(name,selected=[],tags=state.boot.tags){const checked=new Set(ids(selected));return tags.map(tag=>`<label class="check-pill"><input type="checkbox" name="${name}" value="${Number(tag.id)}" ${checked.has(Number(tag.id))?'checked':''}>${tagBadge(tag)}</label>`).join('');}
function selectedValues(form,name){return $$(`[name="${name}"]:checked`,form).map(input=>Number(input.value));}
function taskOptionsFields(task = {}) {
  return `<label class="field">Приоритет<select name="priority">
    ${Object.entries(priorityLabels).map(([key, label]) => `<option value="${key}" ${(task.priority || "normal") === key ? "selected" : ""}>${label}</option>`).join("")}
  </select></label>
  <label class="field">Сколько волонтёров<input name="volunteerTarget" maxlength="20" value="${esc(task.volunteerTarget || "")}" placeholder="2 или 2–3"></label>
  <label class="check-line"><input type="checkbox" name="needsStrongVolunteers" ${task.needsStrongVolunteers ? "checked" : ""}>Нужны сильные волонтёры</label>`;
}

function taskOptionsFrom(formData) {
  return {priority: formData.get("priority"), needsStrongVolunteers: formData.has("needsStrongVolunteers"),
    volunteerTarget: formData.get("volunteerTarget").trim()};
}

function showTaskOptions() {
  const task = state.detail;
  if (!task?.canEditOptions) return;
  showModal("task-options", `${modalHead("Приоритет и требования", `Задача ${taskCode(task)}`)}
    <form id="task-options-form" class="modal-body form-stack" data-task-id="${task.id}">
      ${taskOptionsFields(task)}
      <div class="modal-footer"><button type="button" class="button secondary" data-action="back-to-task">Отмена</button>
        <button type="submit" class="button primary">Сохранить</button></div>
    </form>`);
}

function showBoardTagSettings() {
  const tagSets = state.boot.boardTagSets || {};
  showModal("board-tags", `${modalHead("Личные списки тегов")}
    <form id="board-tags-form" class="modal-body form-stack">
      ${Object.entries(boardTagSets).map(([key, label]) => `<fieldset class="board-tag-filter">
        <legend>${label}</legend><div class="check-grid">${checkTags(key, tagSets[key])}</div>
      </fieldset>`).join("")}
      <div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button>
        <button class="button primary" type="submit">Сохранить</button></div>
    </form>`);
}

const hallCheckSource = (check, hall) => `Проверка Shemplo #tid${check.id} · зал ${hall.name}`;

function showCreateTask(followup) {
  const source = followup && hallCheckSource(followup.check, followup.hall);
  showModal("create-task", `${modalHead(source ? "Поручение по проверке" : "Новая задача", source)}
    <form id="create-task-form" class="modal-body form-stack">
      ${source ? `<div><strong>${esc(followup.check.title)}</strong><p>Ответ зала: ${esc(followup.hall.answer)}</p></div>` : ""}
      <label class="field">Описание<textarea name="description" rows="2" required maxlength="${source ? 15000 - source.length - 2 : 15000}" placeholder="Что и где нужно сделать?"></textarea></label>
      <fieldset class="team-destinations"><legend>Команды</legend><div class="team-destination-options"></div>
        <p class="field-hint">Без команды — на разбор всем менеджерам.</p><small class="team-selection-notice" role="status"></small></fieldset>
      ${source ? `<label class="field">Куда направить поручение<select name="checkDestination" required>
        <option value="">Выберите очередь трекера</option><option value="shared">Общая очередь</option>
        ${hallTags().map(tag => `<option value="${Number(tag.id)}">${esc(tag.name)}</option>`).join("")}
      </select></label>` : ""}
      <details class="task-fold create-task-more"><summary>Параметры задачи <span data-create-summary></span></summary>
        ${!source && hallTags().length ? `<fieldset class="create-task-destination"><legend>Холлы</legend>
          <label class="check-line"><input type="checkbox" name="allHalls">Все холлы</label>
          <div class="check-grid">${checkTags("hallIds", [], hallTags())}</div>
        </fieldset>` : ""}
        ${directionTags().length ? `<fieldset class="create-task-destination"><legend>Теги</legend>
          <div class="check-grid">${checkTags("tagIds", [], directionTags())}</div>
        </fieldset>` : ""}
        <fieldset class="create-task-destination"><legend>Приоритет и волонтёры</legend>
          <div class="task-create-options">${taskOptionsFields()}</div>
        </fieldset>
      </details>
      <div class="modal-footer task-modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button>
        <button class="button primary" type="submit">${icon("plus")} Опубликовать</button></div>
    </form>`);
  const form = $("#create-task-form");
  syncTeamChoices(form,[],state.teamId ? [state.teamId] : []);
  if (source) form.dataset.checkSource = source;
  form.elements.description.focus();
}
function renderTaskGroup(task) {
  const siblings = task.siblings || [task];
  const visible = new Set(state.tasks.map(item => Number(item.id)));
  const status = state.taskPeriod === "history" ? "done" : state.filters.status;
  const halls = siblings.filter(item => visible.has(Number(item.id)) && (!status || item.status === status));
  if (!halls.length) { closeModal(); return; }
  const sharedDescription = halls.every(hall => hall.description === task.description) &&
    (!task.publicationTitle || task.publicationTitle === task.title);
  const publication = sharedDescription ? taskDescription(task) : task.publicationTitle || boardTitle(task);
  const staffing = hallStaffing(halls);
  const hallRows = halls.map(hall => {
    const staffing = taskStaffing(hall);
    const owner = taskRowOwner(hall);
    return `<div class="task-group-hall-row"><button type="button" class="task-group-hall"${staffingAttribute(staffing)} data-open-task="${Number(hall.id)}">
      ${icon("hall")}<span><small class="task-code">${esc(taskCode(hall))}</small> <strong>${esc(hall.hallId ? tagName(hall.hallId) : "Общая очередь")}</strong>${task.publicationTitle && hall.title !== task.publicationTitle ? `<small class="hall-child-title">${esc(boardTitle(hall))}</small>` : ""}</span>
      <span class="tag-list">${hasActiveBlocker(hall) ? '<span class="status blocked">Заблокирована</span>' : ""}${hall.canSetStatus === true ? "" : taskStatusControl(hall)}${staffingLabel(staffing)}</span>
      ${owner ? `<span class="task-row-owner">${owner}</span>` : ""}${icon("arrow")}</button>${hall.canSetStatus === true ? taskStatusControl(hall) : ""}</div>`;
  }).join("");
  const focused = document.activeElement;
  const hallId = focused?.closest(".task-group-hall")?.dataset.openTask;
  const statusId = focused?.closest(".task-group-hall-row .task-status-control")?.dataset.id;
  const closeFocused = focused?.matches('#modal [data-action="close-modal"]');
  showModal("task-group", `${modalHead("Задача по холлам")}
    <div class="modal-body task-detail"${staffingAttribute(staffing)}>
      <div class="detail-description">${esc(publication)}</div>
      ${staffingLabel(staffing)}
      ${taskCompletion(halls, "Выполнение по холлам")}
      <div class="task-group-halls">${hallRows}</div>
    </div>`);
  if (hallId || closeFocused || statusId) {
    const row = statusId ? $(`.task-group-hall-row [data-action="edit-task-status"][data-id="${CSS.escape(statusId)}"]`) : hallId && $(`.task-group-hall[data-open-task="${CSS.escape(hallId)}"]`);
    (row || $('#modal [data-action="close-modal"]')).focus({preventScroll:true});
  }
}

let detailRevision;
let detailRequest = 0;
let detailDirectoryVersion;

async function openTask(id, modalType = "task", keyboardOrigin = null) {
  peekOrigin = keyboardOrigin;
  state.detailId = Number(id);
  state.detail = null;
  detailRevision = undefined;
  const group = modalType === "task-group";
  if (group) state.taskGroupEntry = state.detailId;
  showModal(modalType, `${modalHead(group ? "Задача по холлам" : "Загружаем задачу…")}
    <div class="loading-line" role="status">Получаем актуальные данные</div>`);
  $("#modal").scrollTop = 0;
  await loadTaskDetail();
}

function editingTask() {
  return document.activeElement?.closest("#modal form") || hasDraft($("#modal"));
}

async function loadTaskDetail(background = false) {
  const {detailId, modalType, boot} = state;
  if (!["task", "task-group"].includes(modalType) || !detailId || background && editingTask()) return;
  const content = $("#modal").firstElementChild;
  const request = ++detailRequest;
  const current = () => request === detailRequest && content.isConnected && $("#modal").open && state.boot?.csrf === boot.csrf;
  let result;
  try {
    result = await api(`/api/tasks/${detailId}`);
  } catch (error) {
    if (error instanceof SessionChanged) throw error;
    if (!current()) return;
    if (!background && modalType === "task-group") closeModal();
    throw error;
  }
  if (!current() || background && editingTask()) return;
  const detail = result.task || result;
  // Closing a shift can change the visible halls without changing any task detail.
  if (!background || directoryVersion !== detailDirectoryVersion || modalType === "task-group" || JSON.stringify(detail) !== JSON.stringify(state.detail)) {
    state.detail = detail;
    if (modalType === "task-group") renderTaskGroup(detail);
    else renderTaskDetail();
  }
  detailDirectoryVersion = directoryVersion;
  detailRevision = boot.revision;
}
function historyDetail(entry) {
 const data=entry.data || {};const parts=[];
 if (entry.event === "Изменены команды задачи") {
   if(data.addedTeamNames?.length) parts.push("Добавлены команды: "+data.addedTeamNames.map(esc).join(", "));
   if(data.removedTeamNames?.length) parts.push("Сняты команды: "+data.removedTeamNames.map(esc).join(", "));
 }
 if (entry.event === "Изменён текст задачи" && Array.isArray(data.fields)) {
   const names = {title:"название",description:"описание"};
   parts.push("Изменены поля: " + data.fields.map(key=>esc(names[key] || key)).join(", "));
 }
 if (entry.event === "Статус исправлен" && data.from && data.to) {
   parts.push(esc(statusNames[data.from] || data.from) + " → " + esc(statusNames[data.to] || data.to));
 }
 if(data.reason || entry.reason)parts.push(esc(data.reason || entry.reason));
 if(data.volunteerIds?.length)parts.push('Назначены: '+data.volunteerIds.map(userName).map(esc).join(', '));
 if(data.previousVolunteerIds?.length)parts.push('Прежние назначения: '+data.previousVolunteerIds.map(userName).map(esc).join(', '));
 if(data.addedVolunteerIds?.length)parts.push('Добавлены: '+data.addedVolunteerIds.map(userName).map(esc).join(', '));
 if(data.removedVolunteerIds?.length)parts.push('Сняты: '+data.removedVolunteerIds.map(userName).map(esc).join(', '));
 if(data.volunteerId && (data.sourceTaskId || data.targetTaskId))parts.push(esc(userName(data.volunteerId))+
   (data.sourceTaskId ? ' · из задачи '+esc(displayCode(data.sourceTaskId,data.sourceTaskIdentifier)) : ' · в задачу '+esc(displayCode(data.targetTaskId,data.targetTaskIdentifier))));
 if(data.questionId)parts.push('Вопрос #'+Number(data.questionId));
 return parts.length?`<div class="muted">${parts.join('<br>')}</div>`:'';
}
function currentTaskLayout() {
  const root = $("#task-detail");
  if (!root || Number(root.dataset.taskId) !== state.detailId) return null;
  return {
    taskId: state.detailId,
    open: new Set($$("details[data-task-section][open]", root).map(section => section.dataset.taskSection)),
    scrollTop: $("#modal").scrollTop,
    drafts: $$("form[data-dirty='1']", root).map(form => [form.id || form.dataset.replyId, new FormData(form)]),
  };
}

function restoreTaskDrafts(layout) {
  for (const [key, values] of layout?.drafts || []) {
    const form = key === "new-question-form" ? $("#task-detail #new-question-form") : $(`#task-detail form[data-reply-id="${CSS.escape(key)}"]`);
    if (!form) continue;
    for (const input of form.elements) {
      if (!input.name) continue;
      if (input.type === "checkbox") input.checked = values.getAll(input.name).includes(input.value);
      else if (values.has(input.name)) input.value = values.get(input.name);
    }
    form.dataset.dirty = "1";
  }
}

function taskFold(key, label, body, openSections, className = "") {
  return `<details class="task-fold ${className}" data-task-section="${key}" ${openSections?.has(key) ? "open" : ""}>
    <summary>${label}</summary>${body}</details>`;
}

function questionStateLabel(question) {
  return {open: "Ждёт ответа", answered: "Есть ответ", closed: "Решён"}[question.state] || question.state;
}

function taskThread(question, openSections) {
  const blocked = question.blocking && question.state !== "closed";
  const urgent = question.urgency === "urgent" && question.state !== "closed";
  const excerpt = question.messages?.[0]?.body || question.body || `Вопрос #${question.id}`;
  return taskFold(`question-${question.id}`, `<span class="task-thread-summary"><strong>${esc(excerpt)}</strong>
    ${urgent ? '<span class="status waiting">Срочно</span>' : ""}
    <span class="status ${blocked ? "blocked" : esc(question.state)}">${blocked ? "Блокирует" : esc(questionStateLabel(question))}</span></span>`,
    renderDiscussion(question, true), openSections, `task-thread${blocked ? " task-thread--blocking" : ""}`);
}

function taskQuestions(task, active, resolved, openSections) {
  const canAsk = isParticipant(task) && !isTerminal(task);
  const newQuestion = canAsk ? taskFold("new-question", `${icon("plus")} Задать вопрос`, `
    <form id="new-question-form" class="form-stack" data-task-id="${task.id}">
      <label class="field">Вопрос<textarea name="body" rows="2" required maxlength="10000"></textarea></label>
      <label class="check-line"><input type="checkbox" name="blocking">Блокирует работу</label>
      <details class="question-thread-options"><summary>Получатели и срочность</summary>
        <div class="check-grid">${checkTags("tagIds")}</div>
        <label class="field">Срочность<select name="urgency"><option value="normal">Обычная</option><option value="urgent">Срочная</option></select></label>
      </details>
      <button class="button primary small" type="submit">${icon("send")} Отправить</button>
    </form>`, openSections, "task-add-question") : "";
  if (!active.length && !resolved.length && !canAsk) return "";
  return `<section id="task-questions" class="task-detail-section" ${active.length || resolved.length ? 'aria-labelledby="task-questions-title"' : 'aria-label="Вопросы"'}>
    ${active.length || resolved.length ? `<h3 id="task-questions-title" tabindex="-1">Вопросы <span class="board-count">${active.length}</span></h3>` : ""}
    ${active.map(question => taskThread(question, openSections)).join("")}
    ${newQuestion}
    ${resolved.length ? taskFold("resolved", `Решённые · ${resolved.length}`,
      resolved.map(question => taskThread(question, openSections)).join(""), openSections) : ""}
  </section>`;
}

function taskStage(task, hasExecutor) {
  return task.status === "done" ? 4 : task.status === "in_progress" ? 3 :
    task.status === "queued" ? (hasExecutor ? 2 : 1) : 0;
}

function taskMilestones(task, participants, staffing) {
  const stage = taskStage(task, staffing?.state === "assigned");
  let stageBar = "";
  if (stage) {
    const label = ["Опубликована", "Есть исполнитель", "В работе", "Выполнена"][stage - 1];
    const count = `Этап ${stage} из 4`;
    stageBar = `<div class="workflow-progress task-workflow-progress">
      <span class="progress-caption">${label} <small>${count}</small></span>
      ${progressTrack(stage, 4, count + " · " + label)}</div>`;
  }
  if (participants.length < 2 || !participants.every(person => Object.hasOwn(person, "acceptedAt"))) return stageBar;
  const accepted = participants.filter(person => person.acceptedAt).length;
  const label = `Взяли в работу ${accepted} из ${participants.length}`;
  return stageBar + `<div class="workflow-progress task-workflow-progress"><span class="progress-caption">${label}</span>
    ${progressTrack(accepted, participants.length, label)}</div>`;
}

function intakeSummary(task) {
  if (Number(task.authorId) !== Number(me().id) || !task.teamIntake) return "";
  const {accepted,rejected,pending,total} = task.teamIntake;
  const reviewed = accepted + rejected;
  const status = !total ? "Нет менеджеров для разбора" : rejected === total ? "Все отклонили" :
    pending ? "Ожидаются решения" : "Разбор завершён";
  return `<section class="task-intake-summary" aria-label="Решения менеджеров"><div class="workflow-progress">
    <strong>${status}</strong>${progressTrack(reviewed,total,`Ответили ${reviewed} из ${total} менеджеров`)}</div>
    ${total ? `<span class="intake-accepted">Приняли: ${Number(accepted)}</span>
      <span class="intake-rejected">Отклонили: ${Number(rejected)}</span>
      <span class="intake-pending">Ожидается решений: ${Number(pending)}</span>` : ""}</section>`;
}
function subscriberControls(task) {
  const followers = task.subscriberIds || [];
  const count = followers.length;
  const candidates = state.boot.users.filter(user => user.active && (user.roles.some(role => role !== "volunteer") ||
    user.id === task.authorId || task.assignments?.some(a => a.volunteerId === user.id)));
  return `<details class="task-subscribers"><summary>${icon("users")}Наблюдатели · ${count}</summary>
    <div class="form-stack">${followers.map(id => `<div class="task-person">${userAvatar(id)}<span>${esc(userName(id))}</span>
      ${!personalWorkspace() || me().id === id ? `<button type="button" class="muted-link" data-action="subscriber-remove" data-id="${id}" aria-label="Убрать из наблюдателей: ${esc(userName(id))}">Убрать</button>` : ""}</div>`).join("")}
    ${!personalWorkspace() && candidates.some(user => !followers.includes(user.id)) ? `<label class="field">Добавить наблюдателя<select data-subscriber-picker><option value="">Выберите участника</option>${candidates.filter(user => !followers.includes(user.id)).map(user => `<option value="${user.id}">${esc(user.name)}</option>`).join("")}</select></label>` : ""}
    </div></details>`;
}

async function changeSubscriber(task, target, watching) {
  await post(`/api/tasks/${task.id}/watch`, {watching,userId:target});
  const fresh = await api(`/api/tasks/${task.id}`);
  if (state.detail?.id !== task.id || state.modalType !== "task") return;
  const expanded = $(".task-subscribers")?.open;
  state.detail = fresh;
  renderTaskDetail();
  if (expanded) $(".task-subscribers").open = true;
}

function renderTaskDetail() {
  const task = state.detail;
  if (!task || !$("#modal").open) return;
  const currentLayout = currentTaskLayout();
  const layout = currentLayout || (state.taskLayout?.taskId === Number(task.id) ? state.taskLayout : null);
  const openSections = layout?.open;
  const working = !personalWorkspace() && canWork(task);
  const participants = task.assignments || [];
  const staffing = taskStaffing(task);
  const free = task.canClaim ?? (working && task.status === "queued" && !task.claimedBy && !task.assignedBy && !participants.length);
  const canAssign = canAssignTask(task);
  const canFinish = task.canComplete ?? (working && task.status === "in_progress" && Number(task.claimedBy) === Number(me().id));
  const canReset = task.canReset ?? (!isTerminal(task) && isParticipant(task) && working);
  const siblings = task.siblings || [];
  const questions = task.questions || [];
  const active = questions.filter(question => question.state !== "closed").sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.id - a.id);
  const resolved = questions.filter(question => question.state === "closed");
  const blockers = active.filter(question => question.blocking);
  const history = task.history || [];
  const completion = task.status === "done" && (Object.hasOwn(task, "completion") ? task.completion : history.find(entry =>
    (eventNames[entry.event] || entry.event) === "Задача выполнена" && entry.actorId));
  const staffList = participants.map(assignment => `<div class="task-person">${userAvatar(assignment.volunteerId)}
    <span>${esc(userName(assignment.volunteerId))}</span>
    <small>${assignment.acceptedAt ? "Принял задачу" : isTerminal(task) ? "Назначен" : "Ждёт принятия"}</small></div>`).join("");
  const metadata = `<p class="task-metadata">Автор: ${esc(userName(task.authorId))} · ${esc(dateText(task.createdAt))}</p>`;
  const actions = [
    canAssign ? `<button class="button primary" data-action="assign" data-id="${task.id}">${icon("users")} Назначить</button>` : "",
    task.canReassign === true ? `<button class="button secondary" data-action="reassign-team" data-id="${task.id}">${icon("users")} Изменить исполнителей</button>` : "",
    free ? `<button class="button ${canAssign ? "secondary" : "primary"}" data-task-action="claim" data-id="${task.id}">${canAssign ? "Взять самому" : "Взять в работу"}</button>` : "",
    canFinish ? `<button class="button primary" data-task-action="complete" data-id="${task.id}">${icon("check")} Завершить</button>` : "",
    task.canEditText ? '<button type="button" class="muted-link" data-action="edit-task-text">Изменить текст</button>' : "",
    active.length && !blockers.length ? `<button class="button secondary" data-action="task-questions">${icon("message")} К вопросам</button>` : "",
  ].join("");
  const settings = [
    task.canEditOptions ? '<button class="button secondary small" data-action="edit-task-options">Приоритет и волонтёры</button>' : "",
    canReset ? `<button class="button secondary small" data-action="reset-task" data-id="${task.id}">Снять исполнителей и вернуть в очередь</button>
      <button class="button danger small" data-action="cancel-task" data-id="${task.id}">Отменить задачу</button>` : "",
  ].join("");
  const historyFold = history.length ? taskFold("history", `История · ${history.length}`, `<ol class="history">${history.slice().reverse().map(entry =>
    `<li>${esc(eventNames[entry.event || entry.action] || entry.event || entry.action || "Изменение задачи")}${entry.actorId ? ` · ${esc(userName(entry.actorId))}` : ""}${historyDetail(entry)}<small>${esc(dateText(entry.createdAt || entry.created_at))}</small></li>`).join("")}</ol>`, openSections) : "";
  const tags = ids([...(task.tagIds || []), task.hallId].filter(Boolean));
  const title = task.title?.trim();
  const description = task.description?.trim() || "";
  const firstLine = description.split(/\r?\n/, 1)[0];
  const body = title && firstLine === title ? description.slice(firstLine.length).trimStart() : description;
  showModal("task", `${modalHead(title || `Задача ${taskCode(task)}`, title ? `Задача ${taskCode(task)}` : "")}
    <div class="modal-body task-detail" id="task-detail"${staffingAttribute(staffing)} data-task-id="${task.id}">
      ${state.taskGroupEntry ? `<button type="button" class="muted-link task-group-back" data-action="back-to-task-group">${icon("back")} К списку холлов</button>` : ""}
      <div class="tag-list">${taskStatusControl(task)}${staffingLabel(staffing)}${taskOptionBadges(task)}${tagList(tags)}<button type="button" class="muted-link" data-action="watch-task" aria-pressed="${!!task.watching}" aria-label="${task.watching ? "Перестать наблюдать за задачей" : "Наблюдать за задачей"}">${task.watching ? "✓ Наблюдаю" : "Наблюдать"}</button></div>
      ${completion ? `<p class="task-metadata" id="task-completion">${completion.kind === "corrected" ? "Статус исправил" : "Отметка о выполнении:"} ${esc(userName(completion.actorId))} · ${esc(dateText(completion.createdAt))}</p>` : ""}
      ${Array.isArray(task.teamIds) ? `<p class="task-detail-teams">${taskTeamLine(task)}</p>` : ""}
      ${intakeSummary(task)}
      ${body ? `<div class="detail-description">${esc(body)}</div>` : ""}
      ${subscriberControls(task)}
      ${taskMilestones(task, participants, staffing)}
      ${task.blocked ? `<div class="task-blocker-banner">${icon("alert")}<strong>Задача заблокирована</strong>
        ${blockers.length ? `<button type="button" class="muted-link" data-action="task-blockers">К блокерам · ${blockers.length}</button>` : ""}</div>` : ""}
      ${actions ? `<div class="actions task-primary-actions">${actions}</div>` : ""}
      ${!working && !personalWorkspace() && !isTerminal(task) ? '<div class="notice warning">Этот холл доступен для просмотра.</div>' : ""}
      ${personalWorkspace() ? "" : taskQuestions(task, active, resolved, openSections)}
      ${participants.length || task.claimedBy || task.volunteerTarget ? `<section class="task-detail-section">
        <h3>Исполнители <span class="board-count">${participants.length || Number(Boolean(task.claimedBy))}</span></h3>
        ${staffList || (task.claimedBy ? `<div class="task-person">${userAvatar(task.claimedBy)}<span>${esc(userName(task.claimedBy))}</span></div>` : '<p class="muted">Пока нет</p>')}
      </section>` : ""}
      ${siblings.length > 1 ? taskFold("halls", `${state.teamId ? "Все холлы публикации" : "Выполнение по холлам"} · ${siblings.length}`, `<div class="siblings">${siblings.map(sibling => {
        const staffing = taskStaffing(sibling);
        return `<div class="task-sibling-row"><button type="button" class="sibling ${Number(sibling.id) === Number(task.id) ? "current" : ""}"${staffingAttribute(staffing)} data-open-task="${sibling.id}"><small class="task-code">${esc(taskCode(sibling))}</small><span>${esc(sibling.hallId ? tagName(sibling.hallId) : "Общая")}</span>${sibling.canSetStatus === true ? "" : taskStatusControl(sibling)}${staffingLabel(staffing)}${hasActiveBlocker(sibling) ? icon("alert") : ""}</button>${sibling.canSetStatus === true ? taskStatusControl(sibling) : ""}</div>`;
      }).join("")}</div>`, openSections) : ""}
      ${taskFold("settings", "Детали задачи", `${metadata}${settings ? `<div class="actions">${settings}</div>` : ""}${historyFold}`, openSections)}
    </div>`);
  restoreTaskDrafts(layout);
  if (!currentLayout && layout) $("#modal").scrollTop = layout.scrollTop;
}

function controlsQuestion(question) {
  return me().active !== false && (canManage() || hasRole("organizer")) &&
    (hasRole("admin") || Number(question?.controllerId) === Number(me().id));
}

function renderDiscussion(question, compact = false) {
  const messages = question.messages || [];
  const controls = controlsQuestion(question);
  const canForward = question.source === "volunteer" && Number(question.controllerId) === Number(me().id) && !question.forwarded;
  const running = question.state !== "closed";
  return `<article class="discussion${compact ? " discussion--compact" : ""}" data-question="${question.id}"${running && question.blocking ? ' data-attention="blocking"' : running && question.urgency === "urgent" ? ' data-attention="urgent"' : ""}>
    ${compact ? "" : `<div class="discussion-head"><div><h3>Вопрос #${question.id} · ${esc(userName(question.askedBy))}</h3>
      ${question.taskId && state.view === "questions" ? `<button class="muted-link" type="button" data-open-task="${question.taskId}">К задаче ${esc(linkedTaskCode(question))}</button>` : ""}
      <div class="discussion-tags">${question.blocking && running ? '<span class="status blocked">Блокирует работу</span>' : ""}
      ${question.urgency === "urgent" ? '<span class="status waiting">Срочно</span>' : ""}${tagList(question.tagIds)}</div></div>
      <span class="status ${esc(question.state)}">${esc(questionStateLabel(question))}</span></div>`}
    <div class="discussion-body">${messages.length ? messages.map(message => `<div class="thread-message">
      <div class="message-meta"><strong>${esc(userName(message.authorId))}</strong><span>${esc(dateText(message.createdAt))}</span></div>
      <div class="message-body">${esc(message.body)}</div></div>`).join("") : `<div class="message-body">${esc(question.body || "")}</div>`}</div>
    ${compact && running && !controls && (question.blocking || question.state === "answered") ? `<small class="task-thread-controller">Подтверждает: ${esc(userName(question.controllerId))}</small>` : ""}
    ${running ? `<form class="reply-form" data-reply-id="${question.id}">
      <textarea name="body" rows="${compact ? 1 : 2}" required placeholder="Ответить…" aria-label="Ответ на вопрос #${question.id}" maxlength="10000"></textarea>
      <div class="reply-buttons"><button class="button primary small" type="submit">${icon("send")} Ответить</button>
      ${controls ? `<button class="button secondary small" type="button" data-action="close-question" data-id="${question.id}">${question.blocking ? "Разблокировать" : "Решено"}</button>` : ""}
      ${canForward ? `<button class="button ghost small" type="button" data-action="forward-question" data-id="${question.id}">Передать</button>` : ""}</div>
    </form>` : controls && Number.isSafeInteger(question.resolutionVersion)
      ? `<button class="button secondary small" type="button" data-action="reopen-question" data-id="${Number(question.id)}">Возобновить обсуждение</button>` : ""}
  </article>`;
}
function renderQuestionResults() {
  const target = $("#questions-results");
  if (!target) return;
  const scroll = window.scrollY;
  const drafts = $$("form[data-reply-id][data-dirty]",target).map(form => [form.dataset.replyId, form.elements.body.value]);
  const focused = document.activeElement;
  const replyId = target.contains(focused) && focused.matches("textarea") && focused.form?.dataset.replyId;
  const selection = replyId && [focused.selectionStart,focused.selectionEnd];
  const questions = state.questions;
  const processed = questions.filter(q => q.state === "answered" || q.state === "closed").length;
  target.innerHTML = questions.length ? `<div class="workflow-progress">
    <span class="progress-caption">С ответом или решением <strong>${processed} из ${questions.length}</strong></span>
    ${progressTrack(processed, questions.length, "Вопросы с ответом или решением")}</div>` +
    questions.map(question => renderDiscussion(question)).join("") : empty("Вопросов пока нет", {
      incoming:"Здесь появятся вопросы по вашим направлениям.",
      outgoing:"Здесь будут вопросы, которые вы задали или переслали.",
      volunteer:"Здесь будут сообщения волонтёров вашего пула.",
      unaddressed:"Здесь будут общие вопросы, для которых ещё не выбрали адресата.",
    }[state.box]);
  for (const [id,value] of drafts) {
    const form = $(`form[data-reply-id="${CSS.escape(id)}"]`,target);
    if (form) { form.elements.body.value = value; form.dataset.dirty = "1"; }
  }
  if (replyId) {
    const area = $(`form[data-reply-id="${CSS.escape(replyId)}"] textarea`,target);
    if (area) { area.focus({preventScroll:true}); area.setSelectionRange(...selection); }
  }
  if (scroll !== window.scrollY) window.scrollTo({top:scroll,behavior:"instant"});
}
function volunteerTaskList(volunteer) {
  return (volunteer.tasks || volunteer.currentTasks || []).filter(t => !t.status || t.status === "queued" || t.status === "in_progress");
}
function personalNames(volunteer){return volunteer.personalTags?.map(tag=>typeof tag==='string'?tag:tag.name) || (volunteer.personalTagIds||[]).map(id=>state.boot.personalTags?.find(tag=>Number(tag.id)===Number(id))?.name).filter(Boolean) || [];}
function transferButton(person, task) {
  if (task?.canReassign !== true || Number(person.managerId) !== Number(me().id)) return "";
  return `<button type="button" class="button secondary small crew-transfer" data-action="transfer-volunteer"
    data-id="${Number(person.id)}" data-task-id="${Number(task.id)}" aria-label="Перевести на другую задачу: ${esc(person.name)}" title="Перевести на другую задачу">Перевести</button>`;
}

function poolTaskStatus(task) {
  const stage = taskStage(task, true);
  if (!stage) return '<span class="muted">Статус неизвестен</span>';
  const label = task.status === "queued" ? "Ждёт принятия" : statusNames[task.status];
  const count = `Этап ${stage} из 4`;
  return `<span class="pool-task-status workflow-progress" title="${count}">
    <span class="progress-caption">${taskStatusControl(task,label)}
      <small aria-hidden="true">${stage}/4</small></span>
    ${progressTrack(stage, 4, `Задача ${taskCode(task)}. ${label}. ${count}`)}</span>`;
}

function volunteerCard(person, groupTask, byTask) {
  const tasks = volunteerTaskList(person);
  const tags = personalNames(person);
  const profileActions = !groupTask;
  const connect = person.telegramId ? `<span class="muted">${icon("check")} Telegram подключён</span>` :
    `<button type="button" class="button secondary small" data-action="connect-volunteer" data-id="${Number(person.id)}"
      data-telegram-link ${externalDeliveryPaused() ? "disabled" : ""}>${icon("send")}Подключить Telegram</button>`;
  return `<article class="volunteer-card${byTask ? " crew-member" : ""}" data-person-id="${Number(person.id)}" data-capacity="${volunteerState(person).capacity}">
    <div class="volunteer-heading"><span class="avatar" aria-hidden="true">${esc(initials(person.name))}</span>
      <div><h3>${esc(person.name)}</h3>${volunteerAvailabilityMarkup(person)}</div></div>
    ${!byTask && tags.length ? `<div class="tag-list">${tags.map(name => `<span class="tag">${esc(name)}</span>`).join("")}</div>` : ""}
    ${!byTask && tasks.length ? `<div class="volunteer-tasks">${tasks.map(task => `<div class="pool-task"><button type="button" data-open-task="${Number(task.id)}">${esc(taskCode(task))} · ${esc(boardTitle(task))}</button>
      ${poolTaskStatus(task)}${transferButton(person,task)}</div>`).join("")}</div>` : ""}
    ${state.teamId && Number(person.activeTaskCount) > tasks.length ? '<small class="muted pool-outside-work">Есть задачи вне этой команды</small>' : ""}
    ${groupTask ? transferButton(person,groupTask) : ""}
    ${profileActions ? `<details class="volunteer-actions" data-person="${Number(person.id)}">
      <summary aria-label="Действия волонтёра: ${esc(person.name)}">Действия</summary>
      <div>${connect}${Number(person.managerId) === Number(me().id) ?
      `<button class="button ghost small" data-action="personal-tags" data-id="${Number(person.id)}">${icon("tag")}Личные теги</button>` : ""}</div></details>` : ""}
    </article>`;
}

function teamsInPool(people) {
  const teams = new Map(), unassigned = [];
  for (const person of people) {
    const tasks = volunteerTaskList(person);
    if (!tasks.length) unassigned.push(person);
    for (const task of tasks) {
      const key = Number(task.id);
      if (!teams.has(key)) teams.set(key, {task, members:[]});
      teams.get(key).members.push(person);
    }
  }
  const order = taskDisplayOptions().sort;
  const groups = [...teams.values()].sort((a,b) => sortBoardTasks(a.task,b.task,order));
  if (unassigned.length) groups.push({task:null, members:unassigned});
  return groups;
}

function renderVolunteers() {
  const target = $("#volunteers-results");
  if (!target) return;
  const focusedStatus = document.activeElement?.closest("#volunteers-results .task-status-control");
  const openActions = $$(".volunteer-actions[open]",target).map(menu => menu.dataset.person);
  const focusedMenu = document.activeElement?.closest(".volunteer-actions");
  const focusedAction = focusedMenu && (document.activeElement.dataset.action || "summary");
  const people = state.volunteers;
  const saved = readPreference("poolView", "capacity");
  if (saved === "people") writePreference("poolView", "capacity");
  const byTask = saved === "tasks";
  const mode = byTask ? "tasks" : "capacity";
  const layout = readPreference("poolLayout", "list") === "board" ? "board" : "list";
  const scroll = target.dataset.poolLayout === layout && target.dataset.poolGroup === mode ? $(".pool-groups", target)?.scrollLeft : 0;
  target.dataset.poolLayout = layout;
  target.dataset.poolGroup = mode;
  const byCapacity = {free:[], busy:[], unavailable:[], unknown:[]};
  for (const person of people) byCapacity[volunteerState(person).capacity].push(person);
  const labels = {free:"Свободны", busy:"Доступны и заняты", unavailable:"Недоступны", unknown:"Нет данных"};
  const legend = Object.entries(byCapacity).filter(([key, members]) => key !== "unknown" || members.length).map(([key, members]) =>
    `<span class="capacity-key" data-capacity="${key}">${labels[key]} <b>${members.length}</b></span>`).join("");
  const summary = people.length ? `<section class="pool-overview workflow-progress">
    <span class="progress-caption">Свободны для новой задачи <strong>${byCapacity.free.length} из ${people.length}</strong></span>
    ${progressTrack(byCapacity.free.length,people.length,"Свободны для новой задачи")}
    ${byTask ? `<span class="pool-stats">${legend}</span>` : ""}</section>` : "";
  const tools = `<div class="pool-layout-tools">
    <div class="pool-switch-field"><span>Вид</span><div class="layout-switch" role="group" aria-label="Вид волонтёров">
      <button type="button" data-pool-layout="list" aria-pressed="${layout === "list"}">${icon("list")}Список</button>
      <button type="button" data-pool-layout="board" aria-pressed="${layout === "board"}">${icon("grid")}Доска</button>
    </div></div>
    <div class="pool-switch-field"><span>Группировка</span><div class="layout-switch" role="group" aria-label="Группировка волонтёров">
      <button type="button" data-pool-mode="capacity" aria-pressed="${!byTask}">По занятости</button>
      <button type="button" data-pool-mode="tasks" aria-pressed="${byTask}">По задачам</button>
    </div></div>
  </div>`;
  if (!people.length) {
    target.innerHTML = tools + (state.teamId ? empty("В команде пока нет волонтёров", "Здесь появятся выбранные волонтёры и исполнители активных задач команды.") :
      empty("В пуле пока нет волонтёров","Добавить волонтёров и выбрать для них менеджера может администратор."));
    return;
  }
  const groups = byTask ? teamsInPool(people) : Object.entries(byCapacity)
    .filter(([capacity,members]) => members.length || layout === "board" && capacity !== "unknown")
    .map(([capacity,members]) => ({capacity,members}));
  target.innerHTML = summary + tools + `<div class="pool-groups"${layout === "board" ? ' tabindex="0" role="region" aria-label="Доска волонтёров"' : ""}>
    ${groups.map(({task,capacity,members}) => `<section class="pool-team" ${byTask ? `data-team-id="${task ? Number(task.id) : "unassigned"}"` : `data-capacity-group="${capacity}"`}>
      <header class="pool-team-heading"><h2>${task ? `<button type="button" data-open-task="${Number(task.id)}">${esc(taskCode(task))} · ${esc(boardTitle(task))}</button>`
        : byTask ? (state.teamId ? "Без задач этой команды" : "Без активных поручений") : labels[capacity]}</h2>
        <span class="board-count" aria-label="Волонтёров: ${members.length}">${members.length}</span>${task ? poolTaskStatus(task) : ""}</header>
      ${members.length ? `<div class="pool-team-members">${members.map(person => volunteerCard(person, task, byTask)).join("")}</div>` : '<p class="board-empty">Нет волонтёров</p>'}
    </section>`).join("")}
  </div>`;
  if (scroll) $(".pool-groups", target).scrollLeft = scroll;
  for (const id of openActions) {
    const menu = $(`.volunteer-actions[data-person="${id}"]`,target);
    if (menu) menu.open = true;
  }
  if (focusedMenu) {
    const menu = $(`.volunteer-actions[data-person="${focusedMenu.dataset.person}"]`,target);
    if (menu) ($(`[data-action="${focusedAction}"]:not(:disabled)`,menu) || $("summary",menu)).focus({preventScroll:true});
  }
  if (focusedStatus) focusStatusOrigin({id:Number(focusedStatus.dataset.id), person:Number(focusedStatus.closest("[data-person-id]")?.dataset.personId)});
}
function renderDeliveries() {
  const target = $("#deliveries-results");
  if (!target) return;
  const summary = state.deliveryProgress;
  const progress = summary?.total > 0 ? `<div class="workflow-progress">
    <span class="progress-caption">Обработано отправок <strong>${Number(summary.handled)} из ${Number(summary.total)}</strong></span>
    ${progressTrack(summary.handled, summary.total, "Обработано отправок")}</div>` : "";
  const statusLabels = {sent:"Обработано",pending:"В очереди",failed:"Ошибка доставки",processing:"Отправляется"};
  target.innerHTML = progress + (state.deliveries.length ? state.deliveries.map(delivery => {
    const status = delivery.status;
    const task = Number(delivery.taskId ?? delivery.task_id);
    return `<div class="delivery" data-status="${esc(status)}">
      <span class="status ${status === "failed" ? "blocked" : status === "sent" ? "done" : "waiting"}">${icon(status === "failed" ? "alert" : status === "sent" ? "check" : "clock")}${esc(statusLabels[status] || status)}</span>
      <div class="delivery-text"><strong>${esc(userName(delivery.userId ?? delivery.user_id))}</strong>
      ${task ? ` · <button class="muted-link" data-open-task="${task}">Задача ${esc(linkedTaskCode(delivery))}</button>` : ""}
      <p>${esc(delivery.error || delivery.lastError || delivery.last_error || (delivery.kind === "task" ? "Обновление карточки задания" : "Сообщение волонтёру"))}</p>
      <small>Попыток: ${Number(delivery.attempts || 0)} · ${esc(dateText(delivery.createdAt || delivery.created_at))}</small></div>
      ${["failed","pending"].includes(status) ? `<button class="button secondary small" data-action="retry-delivery" data-id="${Number(delivery.id)}">${icon("refresh")}Повторить</button>` : ""}</div>`;
  }).join("") : empty("Очередь пуста", "Здесь появятся отправки, которые ждут доставки или требуют внимания."));
}
const checkStates = {CREATED:"Создана", ENABLED:"Активна", DISABLED:"Приостановлена", FINALIZED:"Завершена", CANCELLED:"Отменена"};
const hallAnswers = {
  pending: {label:"Ждём ответа", style:"queued", group:"pending", icon:"clock"},
  noticed: {label:"Заметили · ждём ответа", style:"queued", group:"pending", icon:"inbox"},
  ready:   {label:"Готовы", style:"done", group:"ready", icon:"check"},
  wait:    {label:"Нужно время", style:"waiting", group:"attention", icon:"clock"},
  fail:    {label:"Проблема", style:"blocked", group:"attention", icon:"alert"},
  comment: {label:"Комментарий", style:"open", group:"attention", icon:"message"},
};

function renderChecksPage() {
  $("#page-content").innerHTML = `<details id="hall-checks-help" class="hall-check-help">
    <summary>Как создать проверку в Telegram</summary>
    <p>В нужной теме укажите имя бота, текст проверки и короткие имена залов.
    Например, <code>@имя_бота task Проверьте рассадку к 09:45; groups A, B, C</code>.
    Выберите «Задача на проверку холлов» и сверьте залы в карточке. Для создания нужна роль модератора бота.</p>
    </details>
    <label class="hall-check-filter" hidden>Показать залы
      <select id="hall-check-filter">
        <option value="all">Все</option><option value="pending">Ждём ответа</option>
        <option value="attention">Нужны уточнения</option><option value="ready">Готовы</option>
      </select>
    </label>
    <div id="hall-checks-error" class="empty load-error" hidden>
      <h3 role="status">Ответы из Telegram недоступны</h3>
      <button type="button" class="button secondary" data-action="retry-checks">Повторить</button>
    </div>
    <div id="hall-checks-results"><div class="loading-line" role="status">Загружаем ответы залов…</div></div>`;
}

function setChecksUnavailable(unavailable) {
  const error = $("#hall-checks-error");
  if (!error) return;
  error.hidden = !unavailable;
  $("#hall-checks-results").hidden = unavailable;
  $(".hall-check-filter").hidden = unavailable || !state.checks?.length;
}

function renderHallChecks() {
  const target = $("#hall-checks-results");
  const filter = $("#hall-check-filter").value;
  const checks = state.checks || [];
  $(".hall-check-filter").hidden = !checks.length;
  if (!checks.length) {
    target.innerHTML = empty("Проверок пока нет", "Здесь появятся проверки, опубликованные в подключённой теме Telegram.");
    return;
  }
  const opened = new Map($$("details[data-check-id]", target).map(el => [el.dataset.checkId, el.open]));
  const focused = target.contains(document.activeElement) ? document.activeElement : null;
  const focusedCheck = focused?.closest("details")?.dataset.checkId;
  const focusedHall = focused?.closest("[data-hall]")?.dataset.hall;
  target.innerHTML = checks.map((check, index) => {
    const halls = check.halls;
    const results = halls.map(hall => ({hall, answer:hallAnswers[hall.status] ?? hallAnswers.comment}));
    const ready = results.filter(r => r.answer.group === "ready").length;
    const pending = results.filter(r => r.answer.group === "pending").length;
    const attention = halls.length - ready - pending;
    const shown = results.filter(r => filter === "all" || r.answer.group === filter);
    const open = opened.has(String(check.id)) ? opened.get(String(check.id)) : !opened.size && index === 0;
    return `<details class="panel hall-check" data-check-id="${esc(check.id)}" ${open ? "open" : ""}>
      <summary><span class="hall-check-heading"><small>Проверка #${esc(check.id)} · ${esc(checkStates[check.state] || check.state)}</small>
        <strong>${esc(check.title)}</strong><span class="hall-check-summary">Готовы ${ready} из ${halls.length} · Ждём ответа от ${pending}${attention ? ` · Нужны уточнения: ${attention}` : ""}</span>
        ${progressTrack(ready, halls.length, "Готовность залов: " + check.title)}</span></summary>
      ${shown.length ? `<ul>${shown.map(({hall,answer}) => `<li class="hall-check-row" data-hall="${esc(hall.name)}" data-status="${esc(hall.status)}">
        <div><strong>${esc(hall.name)}</strong>${hall.status === "comment" && hall.answer ? `<p>${esc(hall.answer)}</p>` : ""}</div>
        <span class="status hall-signal ${answer.style}">${icon(answer.icon)}${answer.label}</span>
        <div class="hall-check-actions">
          ${answer.group === "attention" ? '<button type="button" class="button secondary small" data-action="check-followup">Создать поручение</button>' : ""}
          <button type="button" class="muted-link" data-action="check-tasks">Найти поручения</button>
        </div>
        </li>`).join("")}</ul>` : `<p class="hall-check-empty">${halls.length ? "Залов с таким ответом нет." : "Адресаты не указаны."}</p>`}
    </details>`;
  }).join("") + (checks.length >= 50 ? '<small>Показаны последние 50 проверок.</small>' : "");
  if (focusedCheck) {
    const current = $(`[data-check-id="${CSS.escape(focusedCheck)}"]`, target);
    const action = current && focusedHall && focused.dataset.action &&
      $(`[data-hall="${CSS.escape(focusedHall)}"] [data-action="${CSS.escape(focused.dataset.action)}"]`, current);
    (action || current?.querySelector("summary"))?.focus({preventScroll:true});
  }
}
function renderAdminRoster() {
  $("#admin-roster").innerHTML = state.boot.users.map(user => `<div class="admin-user">
    <span class="avatar">${esc(initials(user.name))}</span>
    <div class="admin-user-info"><strong>${esc(user.name)}${user.active === false ? " · отключён" : ""}</strong>
      <small>${esc((user.roles || []).map(role => roleNames[role]).join(" · "))}${user.managerId ? " · менеджер: " + esc(userName(user.managerId)) : ""}</small>
      <div class="tag-list" style="margin-top:6px">${tagList(user.tagIds)}</div></div>
    <button class="muted-link" data-action="edit-user" data-id="${esc(user.id)}" aria-label="Изменить участника ${esc(user.name)}">Изменить</button>
    </div>`).join("");
}

function renderAdmin() {
 const receipt = $("#neerc-import-receipt")?.textContent || "";
 $('#page-content').innerHTML=`<div class="admin-layout">
   <section class="panel admin-panel">
     <div class="section-toolbar admin-roster-toolbar">
       <h2>Участники мероприятия</h2>
       <div class="admin-roster-actions">
         <button type="button" class="button secondary small" data-action="neerc-import">Импорт из NEERC</button>
         <button type="button" class="button primary small" data-action="edit-user">${icon("plus")}Добавить</button>
       </div>
     </div>
     <p id="neerc-import-receipt" class="notice" role="status" tabindex="-1" ${receipt ? "" : "hidden"}>${esc(receipt)}</p>
     <div id="admin-roster"></div>
   </section>
   <div><section class="panel admin-panel"><h2>Работа с другими холлами</h2><form id="cross-hall-form" class="form-stack"><label class="check-line"><input type="checkbox" name="crossHall" ${state.boot.settings.crossHall?'checked':''}>Разрешить работу с задачами других холлов</label><p class="field-hint">При выключенном флаге задачи других холлов доступны для просмотра. При включённом менеджеры могут брать их в работу и назначать свой пул.</p><div><button class="button primary small" type="submit">Сохранить настройку</button></div></form></section><section class="panel admin-panel" style="margin-top:20px"><div class="section-toolbar"><h2>Общие теги</h2><button class="button secondary small" data-action="edit-tag">${icon('plus')}Добавить</button></div><p class="field-hint">Общие теги направлений и холлов. Личные теги менеджеров хранятся отдельно.</p><div style="margin-top:14px">${state.boot.tags.map(tag=>`<div class="admin-user"><div class="admin-user-info">${tagBadge(tag)}<small>${tag.kind==='hall'?'Холл · отдельный статус выполнения':'Направление'}</small></div><button class="button ghost small" data-action="edit-tag" data-id="${tag.id}">Изменить</button></div>`).join('')}</div></section></div></div>`;
 renderAdminRoster();
}
const neercCounts = (result, firstLabel) =>
  `${firstLabel}: ${result.added} · Уже в трекере: ${result.existing} · Пропущено: ${result.skipped}`;

function updateNeercManagers(form) {
  const select = form.elements.managerId;
  const selected = select.value;
  const managers = state.boot.users.filter(user => user.active !== false && user.active !== 0 && user.roles.includes("manager"));
  select.innerHTML = '<option value="">Выберите менеджера</option>' +
    managers.map(user => `<option value="${esc(user.id)}">${esc(user.name)}</option>`).join("");
  select.value = managers.some(user => String(user.id) === selected) ? selected : "";
  $("#neerc-manager-hint", form).textContent = managers.length
    ? "В этот пул попадут только новые волонтёры. Участники, которые уже есть в трекере, сохранят свой пул."
    : "В списке участников нет активных менеджеров. Добавьте менеджера, чтобы применить импорт.";
  form.elements.apply.disabled = !select.value || $("#neerc-import-preview", form).hidden || form.elements.tsv.disabled;
}

function showNeercImport() {
  if (!hasRole("admin")) return;
  showModal("neerc-import", `${modalHead("Импорт из NEERC")}<form id="neerc-import-form" class="modal-body form-stack" autocomplete="off">
    <div class="workflow-progress"><span class="progress-caption" id="import-step-label">1 из 2 · Проверить список</span>
      ${progressTrack(0, 2, "Этапы импорта")}</div>
    <div class="field"><label for="neerc-tsv">Таблица из NEERC</label>
      <textarea id="neerc-tsv" name="tsv" rows="4" spellcheck="false" aria-describedby="neerc-paste-hint" required></textarea>
      <small id="neerc-paste-hint">В разделе «Контакты» выберите год, нажмите «Скопировать» и вставьте таблицу вместе с заголовком.</small></div>
    <div><button name="preview" type="button" class="button secondary" disabled>Предпросмотр</button></div>
    <div class="inline-error" role="alert" hidden></div>
    <section id="neerc-import-preview" class="form-stack" aria-labelledby="neerc-preview-title" hidden>
      <div><h3 id="neerc-preview-title" tabindex="-1">Предпросмотр волонтёров</h3><p class="field-hint" id="neerc-counts"></p></div>
      <div class="neerc-rows" tabindex="0" role="region" aria-label="Строки таблицы"><table>
        <thead><tr><th scope="col">Волонтёр</th><th scope="col">Результат</th></tr></thead><tbody></tbody></table></div>
      <div class="field"><label for="neerc-manager">Менеджер для новых волонтёров</label>
        <select id="neerc-manager" name="managerId" aria-describedby="neerc-manager-hint" required></select><small id="neerc-manager-hint"></small></div>
      <div class="modal-footer"><button name="apply" type="submit" class="button primary" disabled>Применить импорт</button></div>
    </section></form>`);
  const form = $("#neerc-import-form");
  const {tsv, preview, managerId, apply} = form.elements;
  const result = $("#neerc-import-preview", form);
  const errorBox = $(".inline-error", form);
  const step = (value, label) => {
    const bar = $(".progress-track", form);
    const indicator = bar.parentElement;
    indicator.toggleAttribute("data-pending", value == null);
    if (value == null) {
      bar.removeAttribute("value");
      bar.removeAttribute("aria-valuetext");
    } else {
      bar.value = value;
      bar.setAttribute("aria-valuetext", `${value} из 2`);
      indicator.style.setProperty("--progress-ratio", String(value / 2));
    }
    bar.setAttribute("aria-label", label);
    $("#import-step-label", form).textContent = label;
  };
  let version = 0;
  let reviewed = null;
  const open = () => form.isConnected && $("#modal").open && hasRole("admin");
  const showError = error => {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  };
  function invalidate() {
    version++;
    reviewed = null;
    step(0, "1 из 2 · Проверить список");
    result.hidden = true;
    $("tbody", result).replaceChildren();
    errorBox.hidden = true;
    apply.disabled = true;
    preview.disabled = !tsv.value.trim();
    preview.textContent = "Предпросмотр";
  }
  tsv.oninput = invalidate;
  managerId.onchange = () => { apply.disabled = !reviewed || !managerId.value || tsv.disabled; };
  preview.onclick = async () => {
    invalidate();
    const request = version;
    const paste = tsv.value;
    preview.disabled = true;
    preview.textContent = "Проверяем…";
    step(null, "Проверяем список…");
    try {
      const report = await post("/api/admin/neerc/preview", {tsv:paste});
      if (!open() || request !== version || paste !== tsv.value) return;
      const labels = {new:"Будет добавлен", existing:"Уже в трекере", skipped:"Пропущен"};
      $("#neerc-counts", form).textContent = neercCounts(report, "К добавлению");
      $("tbody", result).innerHTML = report.rows.map(row => `<tr><td><strong>${esc(row.name || "Имя не указано")}</strong>${row.externalId != null ? `<small>ID ${esc(row.externalId)}</small>` : ""}</td>
        <td>${esc(labels[row.status] || row.status)}${row.reason ? `<small>${esc(row.reason)}</small>` : ""}</td></tr>`).join("");
      reviewed = {tsv:paste, expectedNewIds:report.rows.filter(row => row.status === "new").map(row => row.externalId)};
      result.hidden = false;
      step(1, "2 из 2 · Выбрать менеджера и подтвердить");
      updateNeercManagers(form);
      $("#neerc-preview-title", form).focus();
    } catch (error) {
      if (open() && request === version) {
        step(0, "1 из 2 · Проверить список");
        showError(error);
      }
    } finally {
      if (open() && request === version) {
        preview.disabled = false;
        preview.textContent = "Предпросмотр";
      }
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    event.stopPropagation();
    if (apply.disabled || !reviewed || reviewed.tsv !== tsv.value || !managerId.value) return;
    const input = {...reviewed, managerId:Number(managerId.value)};
    const manager = managerId.selectedOptions[0].textContent;
    tsv.disabled = managerId.disabled = preview.disabled = apply.disabled = true;
    step(null, "Сохраняем участников…");
    errorBox.hidden = true;
    let report;
    try {
      report = await post("/api/admin/neerc/import", input);
    } catch (error) {
      if (open()) {
        tsv.disabled = managerId.disabled = preview.disabled = false;
        step(1, "2 из 2 · Выбрать менеджера и подтвердить");
        if (error.status === 409) invalidate();
        updateNeercManagers(form);
        showError(error);
      }
      return;
    }
    if (open()) closeModal();
    const receipt = $("#neerc-import-receipt");
    if (receipt) {
      receipt.textContent = `${neercCounts(report, "Добавлено")}. Менеджер для новых волонтёров — ${manager}.`;
      receipt.hidden = false;
      receipt.focus();
    }
    try {
      await refreshBootstrap();
      if ($("#admin-roster")) renderAdminRoster();
      if (state.view === "volunteers") await loadCurrent();
    } catch (error) {
      if (!(error instanceof SessionChanged)) toast("Импорт завершён. Не удалось обновить список участников.", true);
    }
  };
  tsv.focus();
}

function showUserForm(id) {
 const user=id?getUser(id):{roles:['volunteer'],tagIds:[],active:true};
 if(!user)return;
 showModal('edit-user',`${modalHead(id?'Изменить участника':'Новый участник','Роли можно совмещать.')}<form id="user-form" class="modal-body form-stack" data-user-id="${id||''}"><div class="form-row"><label class="field">Имя<input name="name" required maxlength="160" value="${esc(user.name)}"></label><label class="field">Логин для веба<input name="login" maxlength="100" value="${esc(user.login)}" autocomplete="off"><small>Для доступа волонтёра к трекеру задайте логин и пароль. Для работы только в Telegram оставьте поля пустыми.</small></label></div><label class="field">${id?'Новый пароль':'Пароль для веба'}<input name="password" type="password" minlength="12" autocomplete="new-password" placeholder="${id?'Оставьте пустым, чтобы сохранить пароль':'Не менее 12 символов'}"></label><div class="field"><span>Возможности</span><div class="check-grid">${Object.entries(roleNames).map(([role,name])=>`<label class="check-pill"><input type="checkbox" name="roles" value="${role}" ${(user.roles||[]).includes(role)?'checked':''}>${esc(name)}</label>`).join('')}</div></div><div class="field"><span>Общие теги</span><div class="check-grid">${checkTags('tagIds',user.tagIds)}</div></div><div class="form-row"><label class="field">Основной холл<select name="homeHallId"><option value="">Не назначен</option>${hallTags().map(tag=>`<option value="${tag.id}" ${Number(user.homeHallId)===Number(tag.id)?'selected':''}>${esc(tag.name)}</option>`).join('')}</select></label><label class="field">Менеджер волонтёра<select name="managerId"><option value="">Не закреплён</option>${state.boot.users.filter(candidate=>(candidate.roles||[]).includes('manager')&&Number(candidate.id)!==Number(id)).map(candidate=>`<option value="${candidate.id}" ${Number(user.managerId)===Number(candidate.id)?'selected':''}>${esc(candidate.name)}</option>`).join('')}</select></label></div><label class="check-line"><input type="checkbox" name="active" ${user.active!==false&&user.active!==0?'checked':''}>Доступ активен</label><div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button><button type="submit" class="button primary">Сохранить участника</button></div></form>`);
}
function showTagForm(id) {
 const tag=id?getTag(id):{name:'',kind:'direction'};
 showModal('edit-tag',`${modalHead(id?'Изменить общий тег':'Новый общий тег')}<form id="tag-form" data-tag-id="${id||''}" class="modal-body form-stack"><label class="field">Название<input name="name" value="${esc(tag.name)}" required maxlength="80"></label><label class="field">Тип<select name="kind" ${id?'disabled':''}><option value="direction" ${tag.kind==='direction'?'selected':''}>Направление</option><option value="hall" ${tag.kind==='hall'?'selected':''}>Холл</option></select><small>Холл создаёт отдельное выполнение задачи при публикации на несколько холлов.</small></label><label class="field">Цвет тега<input type="color" name="color" value="${tagColor(tag) || '#293dd4'}"></label><label class="check-line"><input type="checkbox" name="useColor" ${tagColor(tag) ? 'checked' : ''}>Использовать выбранный цвет</label><div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button><button class="button primary" type="submit">Сохранить тег</button></div></form>`);
}
function renderAccount() {
 $('#page-content').innerHTML=`<section class="panel account-panel"><div class="admin-block">${me().telegramId ? 'Telegram подключён' : `<button class="button secondary" data-action="connect-self" data-telegram-link ${!state.boot.telegram?.configured ? "disabled" : ""}>${icon("send")}Подключить Telegram</button>`}</div><h2>Изменить пароль</h2><form id="password-form" class="form-stack" style="margin-top:22px"><label class="field">Текущий пароль<input type="password" name="currentPassword" required autocomplete="current-password"></label><label class="field">Новый пароль<input type="password" name="password" required minlength="12" autocomplete="new-password"><small>Не менее 12 символов.</small></label><button class="button primary" type="submit">Сохранить новый пароль</button></form><div class="admin-block"><button class="button secondary" data-action="logout">${icon('logout')}Выйти</button></div></section>`;
}
function renderNotifications() {
 const notifications=state.boot.notifications || [];
 const pending = inboxPendingCount();
 const inbox = canManage() ? `<button type="button" class="inbox-notification" data-nav="teamInbox" aria-label="На разбор" aria-description="Ждут вашего решения: ${pending}">
   ${icon("inbox")}<span><strong>На разбор</strong><small>Ждут вашего решения: ${pending}</small></span>${icon("arrow")}</button>` : "";
 const unread = notifications.filter(item => !item.readAt && item.id);
 const rows = notifications.map(item => {
   const question = item.questionId && !personalWorkspace();
   const link = item.taskId ? `<button class="muted-link" data-action="notice-open" data-id="${Number(item.id)}" data-task="${Number(item.taskId)}"${question ? ` data-question="${Number(item.questionId)}"` : ""}>${question ? "Открыть вопрос #" + Number(item.questionId) : "Открыть задачу " + esc(linkedTaskCode(item))}</button>` : "";
   return `<li${item.readAt ? "" : ' class="notice-unread"'}><p>${esc(item.text || 'Обновление обсуждения')}</p><small>${esc(dateText(item.createdAt))}</small> ${link}
     ${!item.readAt && item.id ? `<button class="muted-link" data-action="notice-read" data-id="${Number(item.id)}">Прочитано</button>` : item.readAt ? `<button class="muted-link" data-action="notice-unread" data-id="${Number(item.id)}" data-read-at="${esc(item.readAt)}">Пометить непрочитанным</button>` : ""}</li>`;
 }).join("");
 const clear = unread.length ? `<button class="muted-link" data-action="notice-read" data-ids="${unread.map(item=>Number(item.id)).join(",")}">Прочитать все показанные</button>` : "";
 $('#page-content').innerHTML=`${inbox}<section class="panel admin-panel">${clear}${rows ? `<ul class="notification-list">${rows}</ul>` : empty("Уведомлений пока нет","Здесь появятся вопросы и изменения ваших задач.")}</section>`;
}
function leaveAssignment() {
  if (state.detail) {
    renderTaskDetail();
    $('#task-detail [data-action="assign"]')?.focus({preventScroll:true});
  } else closeModal();
}

function assignmentIsOpen(form) {
  return $("#modal").open && state.modalType === "assignment" && form.isConnected;
}

async function showAssignment(taskId) {
  const fromDetail = state.modalType === "task" && state.detailId === taskId;
  const task = fromDetail ? state.detail : state.tasks.find(item => Number(item.id) === taskId);
  if (state.modalType && !fromDetail || !canAssignTask(task)) return;
  const target = task.volunteerTarget || "";
  const revision = state.boot.revision;
  const title = task.title?.trim() || task.description?.trim().split("\n")[0];
  showModal("assignment", `${modalHead("Назначить волонтёров", `Задача ${taskCode(task)}${title ? " · " + title : ""}`)}
    <form id="assignment-form" class="modal-body form-stack" data-task-id="${taskId}" data-volunteer-target="${esc(target)}">
      <p class="muted" role="status">Загружаем ваш пул…</p>
    </form>`);
  const form = $("#assignment-form");
  form.dataset.revision = revision || "";
  let result;
  try {
    result = await api("/api/volunteers");
  } catch (error) {
    if (!assignmentIsOpen(form) || error instanceof SessionChanged) return;
    leaveAssignment();
    throw error;
  }
  if (!assignmentIsOpen(form)) return;
  const pool = listFrom(result, "volunteers").filter(person => Number(person.managerId) === Number(me().id))
    .sort((a, b) => Number(Boolean(b.free)) - Number(Boolean(a.free)));
  const tags = state.boot.personalTags || [];
  const groupRequested = Number(target.split("–")[0]) > 1;
  form.innerHTML = `${pool.length ? `<label class="field">Поиск по имени или тегу<input type="search" name="volunteerQuery" placeholder="Найти волонтёра"></label>
      <details class="task-fold assignment-bulk" ${groupRequested ? "open" : ""}><summary>Выбрать нескольких</summary>
        <label class="field">Добавить к выбору<select name="mode"><option value="manual">Только выбранные вручную</option>
          <option value="free">Всех свободных</option><option value="all">Весь пул</option></select></label>
        ${tags.length ? `<div class="check-grid">${tags.map(tag => `<label class="check-pill"><input type="checkbox" name="personalTagIds" value="${Number(tag.id)}">${esc(tag.name)}</label>`).join("")}</div>` : ""}
      </details>
      <div id="assignment-candidates" class="assignment-candidates">${pool.map(renderVolunteerChoice).join("")}</div>
      <p id="assignment-no-result" class="muted" hidden>Никого не нашли</p>`
      : '<p class="muted">В вашем пуле пока нет волонтёров.</p>'}
    <details id="assignment-recipients" class="task-fold" hidden open><summary>Получатели</summary><ul id="assignment-preview"></ul></details>
    <div class="inline-error" role="alert" hidden><span></span>
      <button class="button secondary small" type="button" data-action="retry-preview" hidden>Обновить выбор</button></div>
    <div class="modal-footer task-modal-footer">
      <span id="assignment-progress" aria-live="polite"></span>
      <button type="button" class="button secondary" data-action="close-modal">Назад</button>
      <button class="button primary" type="submit" id="assign-submit" hidden disabled>Назначить выбранных</button>
    </div>`;
  form.preview = [];
  if (pool.length) {
    const bulk = $(".assignment-bulk", form);
    const updateMode = () => {
      for (const check of $$('[name="volunteerIds"]', form)) {
        check.hidden = !bulk.open;
        check.disabled = !bulk.open || form.dataset.busy === "1";
      }
      for (const direct of $$(".assignment-direct", form)) direct.hidden = bulk.open;
      $("#assign-submit", form).hidden = !bulk.open;
      showAssignmentCount(form);
    };
    bulk.addEventListener("toggle", updateMode);
    updateMode();
    form.elements.volunteerQuery.focus();
  }
}

function volunteerState(volunteer) {
  const available = volunteer.available;
  const availability = available == null ? "unknown" : available ? "available" : "unavailable";
  const tasks = volunteer.tasks || volunteer.currentTasks;
  const count = Number.isInteger(volunteer.activeTaskCount) ? volunteer.activeTaskCount :
    Array.isArray(tasks) ? volunteerTaskList(volunteer).length : volunteer.free ? 0 : null;
  const workload = count == null ? (available && volunteer.free === false ? "busy" : "unknown") : count ? "busy" : "free";
  const capacity = availability === "unavailable" ? "unavailable" : availability === "available" ? workload : "unknown";
  return {availability, workload, capacity, count};
}

function volunteerAvailabilityMarkup(volunteer) {
  const {availability, workload, count} = volunteerState(volunteer);
  const availabilityText = {available:"Доступен", unavailable:"Недоступен", unknown:"Доступность неизвестна"}[availability];
  const workloadText = workload === "free" ? "Без задач" : workload === "unknown" ? "Нагрузка неизвестна"
    : count == null ? "Есть задачи" : `Задач: ${count}`;
  return `<span class="assignment-person-state">
    <span data-availability="${availability}">${icon(availability === "available" ? "check" : availability === "unavailable" ? "close" : "users")}${availabilityText}</span>
    <span data-workload="${workload}">${icon(workload === "busy" ? "clock" : "list")}${workloadText}</span></span>`;
}

function renderVolunteerChoice(volunteer) {
  const tags = personalNames(volunteer);
  const search = [volunteer.name, ...tags].join(" ").toLowerCase();
  return `<div class="assignment-person" data-capacity="${volunteerState(volunteer).capacity}" data-volunteer-search="${esc(search)}">
    <label class="assignment-choice"><input hidden name="volunteerIds" type="checkbox" value="${Number(volunteer.id)}">
      <span class="person-info"><strong>${esc(volunteer.name)}</strong>${volunteerAvailabilityMarkup(volunteer)}
        ${!volunteer.telegramId ? "<small>Без Telegram</small>" : ""}</span>
      ${tags.length ? `<small class="assignment-person-tags">${tags.map(esc).join(" · ")}</small>` : ""}</label>
    <button class="button secondary small assignment-direct" type="button" data-action="assign-person" data-id="${Number(volunteer.id)}"
      aria-label="Назначить: ${esc(volunteer.name)}">Назначить</button></div>`;
}

function showAssignmentCount(form) {
  const group = $(".assignment-bulk", form)?.open;
  const count = form.preview.length;
  const target = form.dataset.volunteerTarget;
  const [min, max = min] = target.split("–").map(Number);
  const progress = $("#assignment-progress", form);
  progress.textContent = group ? `Выбрано: ${count}${target ? " / нужно " + target : ""}` : target ? `Нужно волонтёров: ${target}` : "";
  progress.classList.toggle("assignment-count-mismatch", group && Boolean(target) && (count < min || count > max));
  $("#assignment-recipients", form).hidden = !group || !count;
  $("#assignment-preview", form).innerHTML = form.preview.map(person => `<li>${esc(person.name)}</li>`).join("");
  $("#assign-submit", form).disabled = !group || !count || form.dataset.busy === "1";
}

function assignmentError(form, error, retryPreview = false) {
  const node = $(".inline-error", form);
  node.hidden = !error;
  $("span", node).textContent = error?.message || "";
  $("button", node).hidden = !retryPreview;
}

async function refreshAssignmentPreview(form) {
  const revision = (form.previewRevision || 0) + 1;
  form.previewRevision = revision;
  form.preview = [];
  showAssignmentCount(form);
  assignmentError(form);
  try {
    const result = await post("/api/volunteers/preview", {mode:form.elements.mode.value,
      volunteerIds:selectedValues(form,"volunteerIds"), personalTagIds:selectedValues(form,"personalTagIds")});
    if (assignmentIsOpen(form) && revision === form.previewRevision) {
      form.preview = listFrom(result, "volunteers");
      showAssignmentCount(form);
    }
  } catch (error) {
    if (assignmentIsOpen(form) && revision === form.previewRevision) assignmentError(form, error, true);
  }
}

async function assignPeople(form, volunteerIds) {
  if (form.dataset.busy || !volunteerIds.length || !canManage() || !assignmentIsOpen(form)) return;
  const bulk = $(".assignment-bulk", form);
  if (!bulk.open && Number(form.dataset.volunteerTarget.split("–")[0]) > volunteerIds.length) {
    bulk.open = true;
    form.elements.mode.value = "manual";
    for (const input of $$('[name="volunteerIds"], [name="personalTagIds"]', form)) {
      input.checked = input.name === "volunteerIds" && volunteerIds.includes(Number(input.value));
    }
    await refreshAssignmentPreview(form);
    if (assignmentIsOpen(form)) $("#assign-submit", form).focus();
    return;
  }
  const selection = volunteerIds.join(",");
  if (form.dataset.selection !== selection) {
    form.dataset.requestKey = requestKey();
    form.dataset.selection = selection;
  }
  form.dataset.busy = "1";
  assignmentError(form);
  const controls = $$("button,input,select", form).filter(control => !control.disabled);
  for (const control of controls) control.disabled = true;
  try {
    const taskId = Number(form.dataset.taskId);
    const result = await post(`/api/tasks/${taskId}/assign`, {mode:"manual", volunteerIds}, {"Idempotency-Key":form.dataset.requestKey});
    if (assignmentIsOpen(form)) {
      if (state.detailId === taskId) state.detail = result.task || result;
      leaveAssignment();
    }
    toast(volunteerIds.length === 1 ? "Волонтёр назначен" : "Волонтёры назначены");
  } catch (error) {
    if (!assignmentIsOpen(form)) return;
    if (error.status !== 403 && error.status !== 409 && error.status !== 404) {
      assignmentError(form, error);
      return;
    }
    if (state.detailId && error.status === 409) await openTask(state.detailId);
    else closeModal();
    toast(error.message, true);
  } finally {
    delete form.dataset.busy;
    for (const control of controls) control.disabled = false;
    if (assignmentIsOpen(form)) showAssignmentCount(form);
  }
  await loadCurrent();
}

async function syncOpenAssignment() {
  const form = $("#assignment-form");
  const revision = state.boot.revision || "";
  if (!form || form.dataset.busy || form.dataset.revision === revision) return;
  const taskId = Number(form.dataset.taskId);
  let result;
  try {
    result = await api(`/api/tasks/${taskId}`);
  } catch (error) {
    if (!assignmentIsOpen(form) || error instanceof SessionChanged) return;
    if (error.status !== 403 && error.status !== 404) throw error;
    closeModal();
    toast(error.message, true);
    return;
  }
  if (!assignmentIsOpen(form) || form.dataset.busy) return;
  const task = result.task || result;
  form.dataset.revision = revision;
  form.dataset.volunteerTarget = task.volunteerTarget || "";
  if (state.detailId === taskId) state.detail = task;
  if (!canAssignTask(task)) {
    leaveAssignment();
    toast("Назначение этой задачи больше недоступно");
  } else if (form.preview) showAssignmentCount(form);
}
function leaveTeamEditor() {
  if (!state.detail) return closeModal();
  renderTaskDetail();
  $('#task-detail [data-action="reassign-team"]')?.focus({preventScroll:true});
}

function teamEditorOpen(form) {
  return form.isConnected && $("#modal").open && state.modalType === "team-editor";
}

async function showTeamEditor(taskId, volunteerId = 0) {
  showModal("team-editor", `${modalHead(volunteerId ? "Перевести на другую задачу" : "Изменить исполнителей")}
    <form class="modal-body form-stack" id="team-editor-form" data-task-id="${taskId}" data-volunteer-id="${volunteerId}">
      <p role="status">Загружаем назначения…</p>
    </form>`);
  await loadTeamEditor($("#team-editor-form"));
}

async function loadTeamEditor(form, notice = "") {
  const revision = state.boot.revision;
  if (form.saving || form.retry || (!notice && form.team && form.revision === revision)) return;
  const request = form.readRequest = (form.readRequest || 0) + 1;
  const taskId = Number(form.dataset.taskId), volunteerId = Number(form.dataset.volunteerId);
  const current = () => teamEditorOpen(form) && form.readRequest === request && !form.saving && !form.retry;
  let detail, choices;
  try {
    [detail, choices] = await Promise.all([api(`/api/tasks/${taskId}`), api(volunteerId ? "/api/tasks?scope=all" : "/api/volunteers")]);
  } catch (error) {
    if (!current() || error instanceof SessionChanged) return;
    if (error.status === 403 || error.status === 404) {
      closeModal();
      toast(error.message, true);
    } else {
      if (!form.team || notice) {
        form.team = null;
        form.innerHTML = `<p class="inline-error" role="alert">${esc(error.message)}</p>
          <button type="button" class="button secondary" data-action="reload-team">Обновить назначения</button>`;
      } else throw error;
    }
    return;
  }
  if (!current()) return;
  const source = detail.task || detail;
  const members = (source.assignments || []).map(a => Number(a.volunteerId));
  if (state.detailId === taskId) state.detail = source;
  const inPool = person => Number(person.managerId) === Number(me().id) && person.active !== false && person.active !== 0;
  if (source.canReassign !== true || !Number.isSafeInteger(source.generation) ||
      (volunteerId && (!members.includes(volunteerId) || !state.volunteers.some(p => Number(p.id) === volunteerId && inPool(p))))) {
    leaveTeamEditor();
    toast("Это назначение больше нельзя изменить", true);
    return;
  }
  const targets = volunteerId ? listFrom(choices, "tasks").filter(task => Number(task.id) !== taskId && !isTerminal(task) &&
    (task.canAssign === true || task.canReassign === true) && Number.isSafeInteger(task.generation) &&
    !(task.assignments || []).some(a => Number(a.volunteerId) === volunteerId)) : [];
  const pool = volunteerId ? [] : listFrom(choices, "volunteers").filter(inPool);
  const byId = new Map(pool.map(person => [Number(person.id), person]));
  const people = [...new Set([...members, ...byId.keys()])].map(id => ({
    id, name:byId.get(id)?.name || userName(id), current:members.includes(id), capacity:volunteerState(byId.get(id) || {}).capacity,
  })).sort((a,b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name, "ru"));
  const signature = JSON.stringify([source.generation, boardTitle(source), people, targets.map(t => [t.id,t.generation,boardTitle(t),t.hallId])]);
  form.revision = revision;
  if (form.team && form.team.signature === signature && !notice) return;
  const sameSource = !notice && form.team?.source.generation === source.generation;
  const selected = new Set(sameSource && !volunteerId ? selectedValues(form, "volunteerIds") : members);
  const oldTarget = form.team?.targets.find(t => Number(t.id) === Number(form.elements.target?.value));
  const keepTarget = sameSource && oldTarget && targets.some(t => t.id === oldTarget.id && t.generation === oldTarget.generation);
  const changed = form.team && (!sameSource || oldTarget && !keepTarget || [...selected].some(id => !people.some(person => person.id === id)));
  const message = notice || (changed ? "Назначения обновились. Проверьте выбор." : "");
  form.team = {source, targets, members, signature};
  form.innerHTML = `<p><strong>${esc(taskCode(source))} · ${esc(boardTitle(source))}</strong></p>
    ${volunteerId ? `<p>Волонтёр: <strong>${esc(userName(volunteerId))}</strong></p>
      ${targets.length ? `<label class="field">Новая задача<select name="target" required>
        <option value="">Выберите задачу</option>${targets.map(task => `<option value="${Number(task.id)}" ${keepTarget && oldTarget.id === task.id ? "selected" : ""}>${esc(taskCode(task))} · ${esc(boardTitle(task))}${task.hallId ? " · " + esc(tagName(task.hallId)) : ""}</option>`).join("")}</select></label>`
        : '<p class="muted">Нет доступных задач для перевода.</p>'}
      ${members.length === 1 ? '<p class="muted">После перевода исходная задача вернётся в очередь.</p>' : ""}`
      : `<label class="field">Найти волонтёра<input type="search" name="personQuery" placeholder="Поиск по имени"></label>
        <fieldset class="assignment-candidates"><legend>Исполнители задачи</legend>
          ${people.map(person => `<label class="assignment-person assignment-choice" data-team-name="${esc(person.name.toLowerCase())}" data-capacity="${person.capacity}">
            <input type="checkbox" name="volunteerIds" value="${person.id}" ${selected.has(person.id) ? "checked" : ""}>
            <span class="person-info"><strong>${esc(person.name)}</strong>${byId.has(person.id) ? volunteerAvailabilityMarkup(byId.get(person.id)) : "<small>Действующее назначение вне вашего пула</small>"}</span></label>`).join("")}
        </fieldset><p class="muted" data-team-count></p>`}
    <p class="inline-error" role="alert" ${message ? "" : "hidden"}>${esc(message)}</p>
    <div class="modal-footer"><button class="button secondary" type="button" data-action="close-modal">Отмена</button>
      <button class="button primary" type="submit" disabled>${volunteerId ? "Перевести" : "Сохранить состав"}</button></div>`;
  updateTeamSelection(form);
}

function updateTeamSelection(form) {
  if (!form.team || form.saving || form.retry) return;
  const submit = $('button[type="submit"]', form);
  if (Number(form.dataset.volunteerId)) {
    submit.disabled = !form.elements.target?.value;
    return;
  }
  const selected = selectedValues(form, "volunteerIds");
  const members = form.team.members;
  submit.disabled = selected.length === members.length && members.every(id => selected.includes(id));
  submit.textContent = selected.length ? "Сохранить состав" : "Снять всех и вернуть в очередь";
  $("[data-team-count]", form).textContent = selected.length ? `Выбрано: ${selected.length}` : "У задачи не останется исполнителей.";
}

async function saveTeamEditor(form) {
  if (!teamEditorOpen(form) || !form.team || form.saving) return;
  const {source, targets} = form.team;
  const volunteerId = Number(form.dataset.volunteerId);
  let attempt = form.retry;
  if (!attempt) {
    const target = targets.find(t => Number(t.id) === Number(form.elements.target?.value));
    if (volunteerId && !target) return;
    const body = volunteerId ? {volunteerId, targetTaskId:target.id, generation:source.generation, targetGeneration:target.generation}
      : {volunteerIds:selectedValues(form, "volunteerIds"), generation:source.generation};
    attempt = {body, key:requestKey()};
  }
  form.saving = true;
  const submit = $('button[type="submit"]', form);
  for (const control of $$('input,select,button[type="submit"]', form)) control.disabled = true;
  $('[data-action="close-modal"]', form).textContent = "Закрыть";
  const alert = $('[role="alert"]', form);
  alert.hidden = true;
  try {
    const result = await post(`/api/tasks/${source.id}/${volunteerId ? "transfer" : "reassign"}`, attempt.body, {"Idempotency-Key":attempt.key});
    if (teamEditorOpen(form)) {
      if (state.detailId === source.id) state.detail = result.source || result.task || result;
      leaveTeamEditor();
      toast(volunteerId ? "Волонтёр переведён" : "Состав исполнителей обновлён");
    }
  } catch (error) {
    if (!teamEditorOpen(form) || error instanceof SessionChanged) return;
    form.saving = false;
    form.retry = null;
    if (error.status === 409) {
      await loadTeamEditor(form, `${error.message} Проверьте актуальный состав и выберите снова.`);
    } else if (error.status === 403 || error.status === 404) {
      closeModal();
      toast(error.message, true);
      await refreshAfterAction(null);
    } else {
      alert.textContent = error.message;
      alert.hidden = false;
      if (!error.status || error.status >= 500) {
        form.retry = attempt;
        submit.textContent = "Повторить отправку";
        submit.disabled = false;
      } else {
        for (const control of $$("input,select", form)) control.disabled = false;
        updateTeamSelection(form);
      }
    }
    return;
  }
  await refreshAfterAction(Number(source.id));
}

function focusStatusOrigin(origin) {
  const root = origin.kind ? $("#modal") : $("#page");
  const prefix = origin.person ? `[data-person-id="${origin.person}"] ` : origin.sibling ? ".task-sibling-row " : "";
  const action = `[data-action="edit-task-status"][data-id="${origin.id}"]`;
  const target = $(prefix + action,root) || $(`[data-open-task="${origin.id}"]`,root) || (origin.kind ? $('[data-action="close-modal"]',root) : $(".workspace-heading"));
  target?.focus({preventScroll:true});
}

function leaveStatusEditor(origin, updated) {
  if (!origin.page.isConnected || origin.session !== sessionVersion) return;
  if (origin.kind && state.detail) {
    if (Number(updated?.id) === state.detailId) state.detail = updated;
    else if (updated && state.detail.siblings) {
      state.detail.siblings = updated.siblings || state.detail.siblings.map(hall => Number(hall.id) === origin.id ? updated : hall);
    }
    if (origin.kind === "task-group") renderTaskGroup(state.detail);
    else renderTaskDetail();
    $("#modal").scrollTop = origin.scroll;
  } else closeModal();
  focusStatusOrigin(origin);
}

async function openStatusFrom(button) {
  const id = Number(button.dataset.id);
  const kind = button.closest("#modal") ? state.modalType : null;
  const origin = {id,kind,page:$("#page"),session:sessionVersion,scroll:$("#modal").scrollTop,
    person:Number(button.closest("[data-person-id]")?.dataset.personId),sibling:Boolean(button.closest(".task-sibling-row"))};
  if (kind === "task" && !origin.sibling && id === state.detailId) {
    showStatusEditor(state.detail,origin);
    return;
  }
  showModal("task-status",`${modalHead("Изменить статус")}<div class="loading-line" role="status">Получаем актуальный статус</div>`);
  const loading = $("#modal").firstElementChild;
  loading.statusOrigin = origin;
  const current = () => loading.isConnected && $("#modal").open && origin.page.isConnected && origin.session === sessionVersion;
  try {
    const data = await api(`/api/tasks/${id}`);
    if (!current()) return;
    const task = data.task || data;
    if (task.canSetStatus === true) { showStatusEditor(task,origin); return; }
    leaveStatusEditor(origin);
    toast("Право изменения статуса больше недоступно.",true);
    await refreshAfterAction(null);
  } catch (error) {
    if (!current() || error instanceof SessionChanged) return;
    leaveStatusEditor(origin);
    reportError(error);
  }
}

function showStatusEditor(task, origin, notice = "", reason = "") {
  if (task?.canSetStatus !== true) return;
  showModal("task-status", `${modalHead("Изменить статус", `Задача ${taskCode(task)} · ${boardTitle(task)}`)}
    <form id="task-status-form" class="modal-body form-stack">
      <label class="field">Новый статус<select name="status">${Object.entries(statusNames).map(([code,label]) =>
        `<option value="${code}" ${code === task.status ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
      <label class="field">Комментарий (необязательно)<textarea rows="2" name="reason" maxlength="2000">${esc(reason)}</textarea></label>
      <p class="field-hint" data-status-note>Исправление и ваше имя появятся в истории задачи.</p>
      <p class="inline-error" role="alert" ${notice ? "" : "hidden"}>${esc(notice)}</p>
      <div class="modal-footer"><button type="button" class="button secondary" data-action="leave-task-status">Назад</button>
        <button type="submit" class="button primary" disabled>Сохранить статус</button></div>
    </form>`);
  $("#modal").firstElementChild.statusOrigin = origin;
  const form = $("#task-status-form");
  const status = form.elements.status, comment = form.elements.reason;
  const submit = $('button[type="submit"]', form), alert = $(".inline-error", form);
  const current = () => isCurrentDialogForm(form) && origin.page.isConnected && origin.session === sessionVersion;
  let busy = false, attempt = null, revision = state.boot.revision;
  form.syncRights = async () => {
    const next = state.boot.revision;
    if (busy || attempt || next === revision) return;
    const data = await api(`/api/tasks/${task.id}`);
    if (!current() || busy || attempt) return;
    const fresh = data.task || data;
    revision = next;
    if (fresh.canSetStatus !== true) {
      leaveStatusEditor(origin,fresh);
      toast("Право изменения статуса больше недоступно.",true);
    }
  };
  status.onchange = () => {
    submit.disabled = status.value === task.status;
    $("[data-status-note]", form).textContent = status.value === "queued" && task.assignments?.length
      ? "Состав сохранится. Назначенным волонтёрам потребуется снова взять задачу в работу."
      : status.value === "queued" && task.claimedBy
        ? "При возврате в очередь личное взятие задачи будет снято."
        : "Исправление и ваше имя появятся в истории задачи.";
  };
  form.onsubmit = async event => {
    event.preventDefault();
    event.stopPropagation();
    if (busy || submit.disabled) return;
    busy = true;
    status.disabled = comment.disabled = submit.disabled = true;
    alert.hidden = true;
    attempt ??= {key:requestKey(), body:{status:status.value, expectedStatus:task.status, generation:task.generation, reason:comment.value.trim()}};
    let updated;
    try {
      updated = await post(`/api/tasks/${task.id}/status`,attempt.body,{"Idempotency-Key":attempt.key});
    } catch (error) {
      if (!current() || error instanceof SessionChanged) return;
      busy = false;
      if (error.status === 403 || error.status === 404) {
        leaveStatusEditor(origin); toast(error.message, true);
        refreshAfterAction(origin.kind ? state.detailId : null).catch(reportError); return;
      }
      if (error.status === 409) {
        try {
          const data = await api(`/api/tasks/${task.id}`);
          const fresh = data.task || data;
          if (!current()) return;
          if (fresh.canSetStatus === true) showStatusEditor(fresh,origin,"Задача изменилась. Проверьте текущий статус и выберите новый.",comment.value);
          else { leaveStatusEditor(origin,fresh); toast("Право изменения статуса больше недоступно.",true); refreshAfterAction(null).catch(reportError); }
          return;
        } catch (readError) {
          if (!current() || readError instanceof SessionChanged) return;
          error = readError;
        }
      }
      alert.textContent = error.message; alert.hidden = false; submit.disabled = false;
      if (!error.status || error.status >= 500) submit.textContent = "Повторить сохранение";
      else { attempt = null; status.disabled = comment.disabled = false; }
      return;
    }
    if (current()) {
      leaveStatusEditor(origin, updated.task || updated);
      toast("Статус исправлен");
    }
    refreshAfterAction(null).catch(reportError);
  };
  status.focus();
}

function editableTaskText(task) {
  const raw = task.editableDescription ?? task.description ?? "";
  const [first, ...rest] = raw.split(/\r?\n/);
  const repeatsTitle = first === task.title;
  return {title:task.title || "", body:repeatsTitle ? rest.join("\n") : raw, repeatsTitle};
}

function showTaskTextEditor(task, draft = null) {
  if (!task?.canEditText) return;
  const saved = editableTaskText(task);
  const initial = draft || saved;
  const conflict = draft !== null;
  showModal("task-text", `${modalHead("Изменить текст", `Задача ${taskCode(task)}`)}
    <form id="task-text-form" class="modal-body form-stack">
      ${conflict ? `<section class="notice warning"><strong>Другой участник изменил текст</strong>
        <p>Текущая версия в трекере</p><p><strong>${esc(saved.title)}</strong></p><p class="preserve-lines">${esc(saved.body)}</p>
        <p>Ваш черновик сохранён ниже.</p></section>` : ""}
      <label class="field">Название<input name="title" required maxlength="250" value="${esc(initial.title)}"></label>
      <div class="field"><label for="task-text-body">Описание</label><textarea id="task-text-body" name="description" rows="5" maxlength="15000">${esc(initial.body)}</textarea></div>
      ${task.descriptionSource ? `<small class="field-hint">Связь с проверкой сохранится · ${esc(task.descriptionSource)}</small>` : ""}
      <p class="inline-error" role="alert" hidden></p>
      <div class="modal-footer"><button type="button" class="button secondary" data-action="back-to-task">Назад</button>
        <button type="submit" class="button primary" disabled>${conflict ? "Сохранить мою версию" : "Сохранить текст"}</button></div>
    </form>`);
  const form = $("#task-text-form");
  const title = form.elements.title, description = form.elements.description;
  const submit = $('button[type="submit"]',form), alert = $(".inline-error",form);
  const current = () => isCurrentDialogForm(form) && state.detailId === task.id;
  let busy = false, attempt = null;
  const value = () => ({title:title.value.trim(),body:description.value.trim(),repeatsTitle:initial.repeatsTitle});
  const sync = () => {
    const text = value();
    submit.disabled = !text.title || (text.title === saved.title && text.body === saved.body);
  };
  form.oninput = sync;
  sync();
  form.onsubmit = async event => {
    event.preventDefault(); event.stopPropagation();
    if (busy || submit.disabled) return;
    const text = value();
    busy = true;
    title.disabled = description.disabled = submit.disabled = true;
    alert.hidden = true;
    attempt ??= {key:requestKey(), body:{title:text.title, expectedTextVersion:task.textVersion,
      description:text.repeatsTitle ? [text.title,text.body].filter(Boolean).join("\n") : text.body}};
    let updated;
    try {
      updated = await post(`/api/tasks/${task.id}/text`,attempt.body,{"Idempotency-Key":attempt.key});
    } catch (error) {
      if (!current() || error instanceof SessionChanged) return;
      busy = false;
      if (error.status === 403 || error.status === 404) {
        closeModal(); toast(error.message,true); return;
      }
      if (error.status === 409) {
        try {
          const fresh = await api(`/api/tasks/${task.id}`);
          if (!current()) return;
          state.detail = fresh;
          if (fresh.canEditText) showTaskTextEditor(fresh,text);
          else { renderTaskDetail(); toast("Право изменения текста больше недоступно.",true); }
          return;
        } catch (refreshError) {
          if (!current() || refreshError instanceof SessionChanged) return;
          error = refreshError;
        }
      }
      alert.textContent = error.message; alert.hidden = false; submit.disabled = false;
      if (!error.status || error.status >= 500) submit.textContent = "Повторить сохранение";
      else {attempt=null; title.disabled=description.disabled=false;}
      return;
    }
    if (current()) {
      state.detail=updated; renderTaskDetail();
      $('[data-action="edit-task-text"]', $("#task-detail"))?.focus({preventScroll:true});
      toast("Текст задачи сохранён");
    }
    refreshAfterAction(null).catch(reportError);
  };
  title.focus();
}

function showReasonDialog(taskId,action) {
 state.returnTaskId=Number(taskId);
 const reset=action==='reset';
 showModal('task-reason',`${modalHead(reset?'Вернуть задачу в очередь':'Отменить задачу',`Задача ${taskCode(state.detail)}`)}<form id="task-reason-form" data-task-id="${taskId}" data-task-action="${action}" class="modal-body form-stack"><div class="notice ${reset?'warning':''}">${reset?'Текущие назначения будут сняты, кнопки старых заданий перестанут действовать. После возврата задачу можно взять в работу или назначить заново.':'Выполнение больше не требуется. Назначенные волонтёры увидят отмену в Telegram.'}</div><label class="field">Причина<textarea name="reason" required maxlength="2000" placeholder="Коротко объясните изменение"></textarea></label><div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Не менять</button><button type="submit" class="button ${reset?'primary':'danger'}">${reset?'Вернуть в очередь':'Отменить задачу'}</button></div></form>`);
}
function findQuestion(id){return [...(state.detail?.questions||[]),...state.questions].find(question=>Number(question.id)===Number(id));}
async function openQuestion(id) {
 const boxes=['incoming','outgoing','unaddressed',...(canManage()?['volunteer']:[])];
 const results=await Promise.all(boxes.map(box=>api(`/api/questions?box=${box}`)));
 const question=results.flatMap(result=>listFrom(result,'questions')).find(question=>Number(question.id)===Number(id));
 if(!question)throw new Error('Обсуждение закрыто или больше недоступно в вашей очереди.');
 await openTask(question.taskId);
 focusQuestionInTask(id);
}
function focusQuestionInTask(id) {
 const thread = $(`[data-question="${CSS.escape(String(id))}"]`, $("#modal"));
 if (!thread) return;
 const parent = thread.closest(".task-thread");
 const resolved = parent?.closest('[data-task-section="resolved"]');
 if (resolved) resolved.open = true;
 if (parent) parent.open = true;
 parent?.scrollIntoView({block:"start"});
}
function showForwardQuestion(id) {
 const question=findQuestion(id);if(!question)return;
 state.returnTaskId=state.detailId;
 showModal('forward-question',`${modalHead('Передать вопрос направлениям',`Вопрос #${id} · задача ${linkedTaskCode(question)}`)}<form id="forward-question-form" class="modal-body form-stack" data-question-id="${id}"><div class="field"><span>Получатели</span><div class="check-grid">${checkTags('tagIds',question.tagIds)}</div><small>Совпадение хотя бы одного тега. Без тегов вопрос попадёт в общую очередь вопросов.</small></div><label class="field">Пояснение менеджера<textarea name="body" placeholder="Добавьте контекст для получателей" maxlength="10000"></textarea></label><div class="form-row"><label class="check-line"><input type="checkbox" name="blocking" ${question.blocking?'checked':''}>Блокирует выполнение</label><label class="field">Срочность<select name="urgency"><option value="normal" ${question.urgency==='normal'?'selected':''}>Обычная</option><option value="urgent" ${question.urgency==='urgent'?'selected':''}>Срочная</option></select></label></div><div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button><button type="submit" class="button primary">${icon('send')}Передать вопрос</button></div></form>`);
}
async function refreshQuestionSurface(detailId) {
  await refreshBootstrap();
  await loadCurrent(true);
  if (detailId && state.modalType === "task" && state.detailId === detailId) await loadTaskDetail();
}

const reopenRequests = new Map();

async function reopenQuestion(button) {
  const id = Number(button.dataset.id), question = findQuestion(id);
  if (!controlsQuestion(question) || question?.state !== "closed" || !Number.isSafeInteger(question.resolutionVersion)) return;
  const detailId = state.detailId, origin = $("#page"), modal = button.closest("#modal");
  const session = sessionVersion, key = `${session}:${id}:${question.resolutionVersion}`;
  const attempt = reopenRequests.get(key) || {key:requestKey()};
  if (attempt.busy) return;
  reopenRequests.set(key,attempt); attempt.busy = true; button.disabled = true;
  const current = () => origin.isConnected && session === sessionVersion &&
    (modal ? state.modalType === "task" && state.detailId === detailId : !$("#modal").open && state.view === "questions");
  let message = "Обсуждение возобновлено", failed = false;
  try {
    await post(`/api/questions/${id}/reopen`, {expectedVersion:question.resolutionVersion},{"Idempotency-Key":attempt.key});
  } catch (error) {
    if (error instanceof SessionChanged) return;
    if (!error.status || error.status >= 500) {
      attempt.busy = false;
      if (current()) { if (button.isConnected) button.disabled = false; reportError(error); }
      return;
    }
    message = error.message; failed = true;
  }
  reopenRequests.delete(key);
  const restoreFocus = current() && (document.activeElement === button || document.activeElement === document.body || document.activeElement === modal);
  await refreshQuestionSurface(detailId);
  if (current()) {
    if (restoreFocus && (document.activeElement === document.body || document.activeElement === modal || document.activeElement === button)) {
      const row = $(`[data-question="${id}"]`,modal || $("#questions-results"));
      row?.querySelector("textarea,button[data-action=reopen-question]")?.focus({preventScroll:true});
    }
    toast(message,failed);
  }
}

function showCloseQuestion(id) {
  const question = findQuestion(id);
  if (!question || question.state === "closed" || !controlsQuestion(question)) return;
  state.returnTaskId = state.detailId;
  const title = question.blocking ? "Снять блокировку" : "Отметить вопрос решённым";
  const others = state.detail?.questions?.filter(item => item.id !== question.id && item.blocking && item.state !== "closed").length;
  showModal("close-question", `${modalHead(title, `Вопрос #${id}`)}
    <form id="close-question-form" class="modal-body form-stack" data-question-id="${id}">
      ${question.blocking && others ? `<p class="muted">Другие блокеры останутся: ${others}</p>` : ""}
      <label class="field">Решение <small>Необязательно</small><textarea name="body" rows="2" maxlength="10000" placeholder="Что решили?"></textarea></label>
      <p class="inline-error" role="alert" hidden></p>
      <div class="modal-footer task-modal-footer"><button type="button" class="button secondary" data-action="${state.detailId ? "back-to-task" : "close-modal"}">${icon("back")} Назад</button>
        <button type="submit" class="button primary">${icon("check")} ${question.blocking ? "Снять блокировку" : "Закрыть вопрос"}</button></div>
    </form>`);
  const form = $("#close-question-form");
  form.question = question;
  form.onsubmit = event => {
    event.preventDefault(); event.stopPropagation();
    closeQuestion(form).catch(reportError);
  };
}

async function closeQuestion(form) {
  const question = form.question, id = Number(question.id), detailId = state.detailId;
  const submit = $("button[type=submit]",form), body = form.elements.body;
  if (submit.disabled || !controlsQuestion(question) || !isCurrentDialogForm(form)) return;
  const data = {body:body.value};
  if (Number.isSafeInteger(question.resolutionVersion)) data.expectedVersion = question.resolutionVersion;
  form.attempt ??= {key:requestKey(),data};
  body.disabled = submit.disabled = true;
  const notice = $('[role="alert"]',form);
  notice.hidden = true;
  try {
    await post(`/api/questions/${id}/close`,form.attempt.data,{"Idempotency-Key":form.attempt.key});
  } catch (error) {
    if (!isCurrentDialogForm(form) || error instanceof SessionChanged) return;
    if (error.status === 409) {
      try {
        const response = await api(`/api/tasks/${question.taskId}`);
        if (!isCurrentDialogForm(form)) return;
        const task = response.task || response;
        if (detailId === Number(task.id)) state.detail = task;
        const fresh = task.questions?.find(item => Number(item.id) === id);
        form.attempt = null;
        body.disabled = false;
        form.question = fresh || question;
        submit.disabled = !fresh || !controlsQuestion(fresh) || fresh.state === "closed";
        notice.textContent = !fresh ? "Вопрос больше недоступен." : fresh.state === "closed" ? "Вопрос уже решён. Ваше пояснение сохранено в форме." :
          "Обсуждение изменилось. Проверьте текущее решение перед отправкой.";
        notice.hidden = false;
        return;
      } catch (readError) {
        if (!isCurrentDialogForm(form) || readError instanceof SessionChanged) return;
        error = readError;
      }
    }
    notice.textContent = error.message; notice.hidden = false;
    if (error.status === 403 || error.status === 404) { body.disabled = false; return; }
    if (!error.status || error.status >= 500) submit.textContent = "Повторить отправку";
    else { form.attempt = null; body.disabled = false; }
    submit.disabled = false;
    return;
  }
  if (isCurrentDialogForm(form)) {
    if (detailId) renderTaskDetail(); else closeModal();
    toast("Вопрос решён");
  }
  await refreshQuestionSurface(detailId);
}
function showPersonalTags(id) {
 const volunteer=state.volunteers.find(person=>Number(person.id)===Number(id));if(!volunteer)return;
 showModal('personal-tags',`${modalHead('Личные теги волонтёра',volunteer.name)}<form id="personal-tags-form" class="modal-body form-stack" data-volunteer-id="${id}"><label class="field">Теги через запятую<input name="names" value="${esc(personalNames(volunteer).join(', '))}" placeholder="Например: сцена, переноска, английский"><small>Эти теги видите только вы. Они помогают массово выбирать людей внутри вашего пула.</small></label>${state.boot.personalTags?.length?`<div class="field-hint">Ваши существующие теги: ${state.boot.personalTags.map(tag=>esc(tag.name)).join(', ')}</div>`:''}<div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button><button type="submit" class="button primary">Сохранить теги</button></div></form>`);
}
async function connectVolunteer(id, self = false) {
 const result=await post(self ? "/api/me/telegram-link" : `/api/volunteers/${Number(id)}/link`);
 const url=result.url;
 if(!/^https:\/\/t\.me\//.test(url || ''))throw new Error('Ссылка подключения пока недоступна. Проверьте настройку имени Telegram-бота.');
 showModal('volunteer-link',`${modalHead('Подключение Telegram',userName(id))}<div class="modal-body form-stack"><div class="link-result">${self ? "Откройте ссылку в своём Telegram и нажмите «Старт»." : "Передайте эту личную ссылку волонтёру. Он должен открыть её в своём Telegram и нажать «Старт»."}<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a><small>Ссылка одноразовая. Действует до ${esc(dateText(result.expiresAt))}.</small></div><div class="modal-footer"><button class="button secondary" data-action="copy-link" data-url="${esc(url)}">Скопировать ссылку</button><button class="button primary" data-action="close-modal">Готово</button></div></div>`);
}
const workTeamResources = {
  taskIds:{label:"Задачи", path:"/api/tasks?scope=all", field:"tasks", title:task => `${taskCode(task)} · ${boardTitle(task)}${task.hallId ? " · " + tagName(task.hallId) : ""}`},
  volunteerIds:{label:"Волонтёры", path:"/api/volunteers", field:"volunteers", title:person => person.name},
};

function workTeamNotice(form, message) {
  const box = $(".team-form-notice", form);
  box.hidden = !message;
  box.textContent = message;
}
function isCurrentDialogForm(form) {
  return form.isConnected && $("#modal").open && form.closest("#modal")?.contains(form);
}
function workTeamPicker(key) {
  const label = workTeamResources[key].label;
  return `<details class="team-resource-picker" data-resource="${key}"><summary>${label} <small data-resource-count></small></summary>
    ${key === "volunteerIds" ? "<p class='field-hint'>Исполнители активных задач команды добавляются автоматически. Здесь можно выбрать остальных участников.</p>" : "<p class='field-hint'>Отметьте задачи, которые закрепляете за командой. Задачи, выбранные менеджерами, тоже видны на её дашборде.</p>"}
    <label class="search">${icon("search")}<input type="search" data-resource-search aria-label="Поиск: ${label.toLowerCase()}" placeholder="Найти по названию или имени"></label>
    <div class="team-resource-options"></div></details>`;
}
function showWorkTeamForm(id) {
  if (!canManage() || id && !workTeam(id)?.canManage) return;
  const team = id ? workTeam(id) : null;
  const title = id ? "Настроить команду" : "Создать команду";
  showModal("work-team", `${modalHead(title)}
    <form id="work-team-form" class="modal-body form-stack">
      <label class="field">Название команды<input name="name" required autocomplete="off" value="${id ? esc(team.name) : ""}"></label>
      ${Object.keys(workTeamResources).map(workTeamPicker).join("")}
      <p class="team-form-notice notice" role="status" hidden></p>
      <button type="button" class="button secondary small" data-action="reload-work-team" hidden>Обновить данные</button>
      <div class="modal-footer">${id ? '<button type="button" class="button danger small" data-action="delete-work-team" disabled>Удалить команду</button>' : ""}
        <button type="button" class="button secondary" data-action="close-modal">Отмена</button>
        <button type="submit" class="button primary" ${id ? "disabled" : ""}>${id ? "Сохранить" : title}</button></div></form>`);
  const form = $("#work-team-form");
  form.teamId = id;
  form.base = {name:id ? team.name : "", taskIds:[], volunteerIds:[]};
  form.elements.name.focus();
  if (id) return reloadWorkTeam(form);
  updateResourceCounts(form);
}
function updateResourceCounts(form) {
  for (const picker of $$(".team-resource-picker", form)) {
    const key = picker.dataset.resource;
    const count = workTeamSelection(form,key).length;
    $("[data-resource-count]",picker).textContent = String(count);
  }
}
function workTeamSelection(form, key) {
  const selected = new Set(ids(form.base[key]));
  for (const input of $$(`input[name="${key}"]`,form)) {
    const id = Number(input.value);
    if (input.checked) selected.add(id);
    else selected.delete(id);
  }
  return [...selected].sort((a,b) => a-b);
}
function filterWorkTeamPicker(picker) {
  const query = $("[data-resource-search]", picker).value.trim().toLowerCase();
  const labels = $$(".team-resource-option", picker);
  const number = picker.dataset.resource === "taskIds" && /^(?:#|([a-zа-яё][a-zа-яё0-9]*)-)0*(\d+)$/u.exec(query);
  for (const row of labels) {
    if (!number) row.hidden = !row.textContent.toLowerCase().includes(query);
    else if (number[1]) row.hidden = row.dataset.taskCode !== number[1] + "-" + number[2];
    else row.hidden = $("input",row).value !== number[2];
  }
  const emptyLabel = $(".team-picker-empty",picker);
  if (emptyLabel) emptyLabel.hidden = labels.some(row => !row.hidden);
}
function renderWorkTeamOptions(picker, records, selected) {
  const key = picker.dataset.resource;
  $(".team-resource-options",picker).innerHTML = records.map(item =>
    `<label class="team-resource-option"${key === "taskIds" ? ` data-task-code="${esc(taskCode(item).toLowerCase())}"` : ""}><input type="checkbox" name="${key}" value="${Number(item.id)}" ${selected.has(Number(item.id)) ? "checked" : ""}>
    <span>${esc(workTeamResources[key].title(item))}</span></label>`).join("") + '<p class="team-picker-empty muted">Ничего не найдено</p>';
  picker.dataset.loaded = "yes";
  filterWorkTeamPicker(picker);
}
async function loadWorkTeamPicker(picker) {
  if (picker.dataset.loaded || !picker.open) return;
  const form = picker.closest("form");
  if (form.teamId && form.base.version == null) return;
  const key = picker.dataset.resource;
  const source = workTeamResources[key];
  const options = $(".team-resource-options",picker);
  picker.dataset.loaded = "loading";
  options.innerHTML = '<p class="loading-line">Загружаем…</p>';
  try {
    const data = await api(source.path);
    if (!isCurrentDialogForm(form) || picker.dataset.loaded !== "loading") return;
    renderWorkTeamOptions(picker,listFrom(data,source.field),new Set(ids(form.base[key])));
  } catch (error) {
    if (!isCurrentDialogForm(form) || error instanceof SessionChanged) return;
    delete picker.dataset.loaded;
    options.innerHTML = `<p class="inline-error" role="alert">${esc(error.message)}</p><button type="button" class="button secondary small" data-action="retry-work-team-picker">Повторить</button>`;
  }
}
function workTeamStale(form) {
  $("[type=submit]",form).disabled = true;
  $("[data-action=delete-work-team]",form)?.setAttribute("disabled","");
  $("[data-action=reload-work-team]",form).hidden = false;
  workTeamNotice(form, "Команду изменили в другом окне. Обновите данные и проверьте свои изменения.");
}
async function reloadWorkTeam(form) {
  const reload = $("[data-action=reload-work-team]",form);
  reload.disabled = true;
  try {
    const rebase = form.base.version != null;
    const pickers = rebase ? $$(".team-resource-picker[data-loaded]",form) : [];
    const [latest, ...inventories] = await Promise.all([api(`/api/teams/${form.teamId}`), ...pickers.map(picker => api(workTeamResources[picker.dataset.resource].path))]);
    if (latest.curatedTaskIds) latest.taskIds = latest.curatedTaskIds;
    if (!isCurrentDialogForm(form)) return;
    if (!latest.canManage) { closeModal(); return; }
    if (Number(workTeam(form.teamId)?.version) > Number(latest.version)) {
      workTeamStale(form);
      return;
    }
    const previous = form.base;
    if (form.elements.name.value === previous.name) form.elements.name.value = latest.name;
    for (const [index,picker] of pickers.entries()) {
      const key = picker.dataset.resource;
      const was = new Set(ids(previous[key])), selected = new Set(ids(latest[key]));
      for (const input of $$(`[name="${key}"]`,picker)) {
        const id = Number(input.value);
        if (input.checked === was.has(id)) continue;
        if (input.checked) selected.add(id);
        else selected.delete(id);
      }
      renderWorkTeamOptions(picker,listFrom(inventories[index],workTeamResources[key].field),selected);
    }
    form.base = latest;
    for (const picker of $$(".team-resource-picker[open]",form)) loadWorkTeamPicker(picker);
    updateResourceCounts(form);
    reload.hidden = true;
    $("[type=submit]",form).disabled = false;
    $("[data-action=delete-work-team]",form).disabled = false;
    workTeamNotice(form, rebase ? "Данные обновлены. Проверьте название и состав перед сохранением." : "");
  } catch (error) {
    if (!isCurrentDialogForm(form) || error instanceof SessionChanged) return;
    reload.hidden = false;
    workTeamNotice(form,error.message);
  } finally { reload.disabled = false; }
}
function confirmDeleteWorkTeam(form) {
  const team = form.base;
  if (!team.canManage) return;
  showModal("delete-work-team", `${modalHead("Удалить команду",team.name)}
    <form id="delete-work-team-form" class="modal-body form-stack">
      <p>Дашборд «${esc(team.name)}» будет удалён. Задачи, назначения и учётные записи волонтёров сохранятся.</p>
      <p class="team-form-notice notice" role="status" hidden></p>
      <button type="button" class="button secondary small" data-action="edit-work-team" hidden>Открыть настройки</button>
      <div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button>
      <button type="submit" class="button danger">Удалить команду</button></div></form>`);
  const confirmation = $("#delete-work-team-form");
  confirmation.teamId = Number(team.id);
  confirmation.base = team;
  $("[data-action=close-modal]",confirmation).focus();
}
const shiftRequests = new Map();
function confirmCloseTeamShift() {
  const team = workTeam();
  if (!team?.canManage || state.view !== "tasks" || state.taskPeriod !== "current") return;
  showModal("close-team-shift", `${modalHead("Закрыть смену",team.name)}
    <form id="close-team-shift-form" data-team-id="${Number(team.id)}" class="modal-body form-stack">
      <p>Все выполненные к этому моменту задачи команды уйдут с её рабочего экрана, включая скрытые фильтрами. Их можно открыть в разделе «Все выполненные».</p>
      <div class="modal-footer"><button type="button" class="button secondary" data-action="close-modal">Отмена</button>
        <button type="submit" class="button primary">Закрыть смену</button></div></form>`);
  $('#close-team-shift-form [data-action="close-modal"]').focus();
}
async function closeTeamShift(form) {
  const id = Number(form.dataset.teamId);
  if (!isCurrentDialogForm(form) || !workTeam(id)?.canManage) return;
  // An interrupted response must replay the original cut, even after reopening the dialog.
  const key = shiftRequests.get(id) || requestKey();
  shiftRequests.set(id,key);
  let result;
  try {
    result = await post(`/api/teams/${id}/close-shift`,{},{"Idempotency-Key":key});
  } catch (error) {
    if (error instanceof SessionChanged) return;
    if (error.status && error.status < 500) shiftRequests.delete(id);
    throw error;
  }
  if (shiftRequests.get(id) === key) shiftRequests.delete(id);
  if (isCurrentDialogForm(form)) closeModal();
  if (state.teamId === id) toast(result.archivedCount ? `Смена закрыта. Убрано выполненных задач: ${result.archivedCount}` : "Смена закрыта. Новых выполненных задач нет.");
  await refreshAfterAction(null);
}
function staleDeleteWorkTeam(form) {
  $("[type=submit]",form).disabled = true;
  $("[data-action=edit-work-team]",form).hidden = false;
  workTeamNotice(form,"Команду изменили. Откройте настройки и проверьте новое название и состав.");
}
async function saveWorkTeam(form) {
  const id = form.teamId;
  const deleting = form.id === "delete-work-team-form";
  const body = id ? {version:form.base.version} : {};
  if (!deleting) {
    body.name = form.elements.name.value.trim();
    if (!body.name) { workTeamNotice(form,"Введите название команды."); form.elements.name.focus(); return; }
    for (const key of Object.keys(workTeamResources)) {
      const selected = workTeamSelection(form,key);
      const old = ids(form.base[key]).sort((a,b) => a-b);
      if (JSON.stringify(selected) !== JSON.stringify(old)) {
        const field = key === "taskIds" && form.base.curatedTaskIds ? "curatedTaskIds" : key;
        body[field] = selected;
      }
    }
  }
  const route = id ? `/api/teams/${id}${deleting ? "/delete" : ""}` : "/api/teams";
  const fingerprint = JSON.stringify(body);
  if (!form.attempt || !form.uncertain && form.attempt.fingerprint !== fingerprint) {
    form.attempt = {fingerprint,body,key:requestKey()};
  }
  const controls = $$("button,input",form).filter(node => !node.disabled);
  for (const control of controls) control.disabled = true;
  form.setAttribute("aria-busy","true");
  let result;
  try {
    result = await post(route,form.attempt.body,{"Idempotency-Key":form.attempt.key});
  } catch (error) {
    if (!isCurrentDialogForm(form) || error instanceof SessionChanged) return;
    form.uncertain = !error.status || error.status >= 500;
    if (form.uncertain) {
      // Keep the original operation and key when the server may already have committed it.
      for (const input of $$("input",form)) input.disabled = true;
      for (const button of $$("[type=submit],[data-action=close-modal]",form)) button.disabled = false;
      workTeamNotice(form, "Сервер не подтвердил результат. Повторите отправку, чтобы проверить эту операцию.");
      return;
    }
    for (const control of [...controls,...$$("input",form)]) control.disabled = false;
    workTeamNotice(form,error.message);
    if (id && error.status === 409) {
      // A duplicate name and a stale version can both produce 409.
      const current = await api(`/api/teams/${id}`).catch(() => null);
      if (isCurrentDialogForm(form) && (!current || current.version !== form.base.version)) {
        if (deleting) staleDeleteWorkTeam(form); else workTeamStale(form);
      }
    }
    return;
  } finally { form.removeAttribute("aria-busy"); }
  const originPage = $("#page");
  const open = isCurrentDialogForm(form);
  if (open) closeModal();
  await refreshBootstrap();
  if (open && !deleting && !id && workTeam(result.id) && originPage.isConnected && !$("#modal").open) {
    navigate("tasks",{teamId:Number(result.id)});
  } else await loadCurrent();
  if (open) toast(deleting ? "Команда удалена" : id ? "Команда сохранена" : "Команда создана");
}

function refreshWorkspaceDirectory(previous) {
  const sidebar = $("#sidebar");
  if (!sidebar) return;
  const importForm = $("#neerc-import-form");
  if (importForm && !importForm.elements.tsv.disabled) updateNeercManagers(importForm);
  const tagsChanged = JSON.stringify(previous.tags) !== JSON.stringify(state.boot.tags);
  const userChanged = JSON.stringify(previous.user) !== JSON.stringify(me());
  const teamsChanged = JSON.stringify(previous.teams) !== JSON.stringify(state.boot.teams);
  if (userChanged || teamsChanged) {
    const shiftForm = $("#close-team-shift-form");
    if (shiftForm && !workTeam(Number(shiftForm.dataset.teamId))?.canManage) closeModal();
    if (userChanged) {
      if (state.view === "questions") renderQuestionResults();
      for (const button of $$('[data-action="reopen-question"],[data-action="close-question"]')) {
        if (!controlsQuestion(findQuestion(Number(button.dataset.id)))) button.remove();
      }
    }
    const closeForm = $("#close-question-form");
    if (userChanged && closeForm && isCurrentDialogForm(closeForm) && !controlsQuestion(closeForm.question)) {
      $('button[type="submit"]',closeForm).disabled = true;
      const notice = $('[role="alert"]',closeForm);
      notice.textContent = "Право изменить решение больше недоступно."; notice.hidden = false;
    }
    const draft = $("#create-task-form");
    if (draft && isCurrentDialogForm(draft)) syncTeamChoices(draft);
    if (teamsChanged && state.modalType === "task" && state.detail) {
      const field = $(".task-detail-teams");
      if (field) field.innerHTML = taskTeamLine(state.detail);
    }
    const form = $("#work-team-form, #delete-work-team-form");
    if (form && isCurrentDialogForm(form)) {
      const current = form.teamId && workTeam(form.teamId);
      if (!canManage() || form.teamId && !current?.canManage) closeModal();
      else if (current && form.base.version != null && current.version > form.base.version && !form.uncertain && !form.hasAttribute("aria-busy")) {
        if (form.id === "delete-work-team-form") staleDeleteWorkTeam(form); else workTeamStale(form);
      }
    }
    const header = $(".team-dashboard-tools");
    if (header) {
      const old = previous.teams?.find(team => Number(team.id) === state.teamId);
      if (userChanged || old?.canManage !== workTeam()?.canManage) {
        const focused = header.contains(document.activeElement) ? document.activeElement.dataset : null;
        header.outerHTML = teamDashboardTools();
        if (focused?.teamTab) $(`[data-team-tab="${CSS.escape(focused.teamTab)}"]`)?.focus({preventScroll:true});
        else if (focused?.action) $(`.team-dashboard-tools [data-action="${CSS.escape(focused.action)}"]`)?.focus({preventScroll:true});
      }
      $(".workspace-heading").textContent = titleForView();
      document.title = `${titleForView()} · Штаб волонтёров NERC`;
    }
  }
  if (tagsChanged || userChanged || teamsChanged || previous.hallChecksEnabled !== state.boot.hallChecksEnabled) {
    const nav = $("nav", sidebar);
    const expanded = new Map($$("[data-nav-group]", nav).map(group => [group.dataset.navGroup, group.open]));
    const scrollTop = nav.scrollTop;
    const focused = nav.contains(document.activeElement) ? document.activeElement : null;
    nav.outerHTML = renderNavigation(me());
    if (state.modalType === "commands") $("#command-input")?.dispatchEvent(new Event("input"));
    for (const group of $$("nav [data-nav-group]", sidebar)) {
      if (expanded.has(group.dataset.navGroup)) group.open = expanded.get(group.dataset.navGroup);
    }
    if (focused?.matches("summary")) {
      const key = focused.parentElement.dataset.navGroup;
      $(`nav [data-nav-group="${CSS.escape(key)}"] summary`, sidebar)?.focus({preventScroll:true});
    }
    else if (focused?.matches("button")) {
      $$("nav button", sidebar).find(button => Object.entries(focused.dataset)
        .every(([key, value]) => button.dataset[key] === value))?.focus({preventScroll:true});
    }
    $("nav", sidebar).scrollTop = scrollTop;
    $(".profile .avatar").textContent = initials(me().name);
    $(".profile-name").textContent = me().name;
    $(".profile-role").textContent = me().roles.map(role => roleNames[role]).join(" · ");
  }
  const filters = $("#task-filters");
  if (!filters) return;
  if (tagsChanged) {
    const grid = $(".board-tag-filter .check-grid", filters);
    const focusedTag = grid.contains(document.activeElement) ? document.activeElement.value : null;
    grid.innerHTML = checkTags("tagIds", boardTagIds());
    if (focusedTag) $(`input[value="${CSS.escape(focusedTag)}"]`, grid)?.focus({preventScroll:true});
    $(".board-title").textContent = titleForView();
  }
  $("#board-read-only").hidden = !boardReadOnly();
}

function canStayOnView() {
  if (state.view === "checks") return Boolean(state.boot.hallChecksEnabled);
  if (state.view === "admin") return hasRole("admin");
  if (["volunteers", "deliveries","teamInbox"].includes(state.view) || state.view === "questions" && state.box === "volunteer") return canManage();
  return state.view !== "tasks" || state.scope !== "home" || Boolean(me().homeHallId);
}

let bootstrapRequest = 0;

async function refreshBootstrap(since) {
  const session = state.boot?.csrf;
  const previous = state.boot;
  const previousDirectory = directoryVersion;
  const previousTelegram = previous?.telegram;
  const request = ++bootstrapRequest;
  const result = await api(since ? `/api/bootstrap?since=${encodeURIComponent(since)}` : "/api/bootstrap");
  if (state.boot?.csrf !== session) throw new SessionChanged();
  if (request !== bootstrapRequest) return false;
  if (result.unchanged) {
    state.boot.telegram = result.telegram;
  } else {
    const signature = JSON.stringify([result.user, result.users, result.tags, result.settings, result.personalTags, result.hallChecksEnabled]);
    if (signature !== directorySignature) {
      usersById = new Map(result.users.map(user => [Number(user.id), user]));
      tagsById = new Map(result.tags.map(tag => [Number(tag.id), tag]));
      directorySignature = signature;
      directoryVersion++;
    }
    if (session !== result.csrf) sessionVersion++;
    state.boot = result;
  }
  if (session && state.boot.csrf !== session) {
    await enterWorkspace();
    throw new SessionChanged();
  }
  if (previous && personalWorkspace(previous.user) !== personalWorkspace()) {
    await enterWorkspace();
    return true;
  }
  const teamsChanged = previous && !result.unchanged && JSON.stringify(previous.teams) !== JSON.stringify(state.boot.teams);
  if (previous && (previousDirectory !== directoryVersion || teamsChanged)) {
    if (state.teamId && !workTeam()) {
      if (state.modalType === "create-task") {
        syncTeamChoices($("#create-task-form"));
        navigate("tasks",{teamId:null});
      } else await enterWorkspace();
    }
    else if (state.teamId && !canStayOnView()) {
      closeModal();
      navigate("tasks", {teamId:state.teamId});
    }
    else if (!canStayOnView()) await enterWorkspace();
    else refreshWorkspaceDirectory(previous);
  }
  syncInboxCount();
  const telegram = state.boot.telegram;
  if (previousTelegram?.configured !== telegram?.configured || previousTelegram?.mode !== telegram?.mode ||
      previousTelegram?.deliveryPausedReason !== telegram?.deliveryPausedReason) syncTelegramStatus();
  return true;
}

async function refreshAfterAction(detailId = state.detailId) {
  await refreshBootstrap();
  await loadCurrent();
  if (detailId && state.detailId === detailId) await loadTaskDetail();
}
function enterWorkspace() {
  clearTimeout(searchTimer);
  peekOrigin = null;
  pageScroll.clear();
  inboxRequests.clear();
  reopenRequests.clear();
  closeModal();
  shiftRequests.clear();
  Object.assign(state, {view:"tasks", teamId:null, taskPeriod:"current", scope:"all", hallId:"", tagId:"", box:"incoming", inboxView:"pending",teamInbox:[], filters:initialFilters(),
    tasks:[], questions:[], volunteers:[], deliveries:[], checks:[], taskLayout:null, offline:false});
  return renderShell();
}

async function submitForm(form) {
 const data=new FormData(form);
 if(form.id==='login-form'){
  await post('/api/login',{login:data.get('login'),password:data.get('password')});await refreshBootstrap();
  await enterWorkspace();return;
 }
 if(form.id==='task-filters')return;
 if(form.id==='close-team-shift-form')return closeTeamShift(form);
 if (form.id === "team-pickup-form") return decideInbox(Number(form.dataset.taskId),form);
 if (form.id === "work-team-form" || form.id === "delete-work-team-form") return saveWorkTeam(form);
 if(form.id==='team-editor-form')return saveTeamEditor(form);
 if (form.id === "board-tags-form") {
  const tagSets = Object.fromEntries(Object.keys(boardTagSets).map(key => [key, selectedValues(form, key)]));
  const saved = await post("/api/board/tag-sets", tagSets);
  state.boot.boardTagSets = saved;
  if (state.filters.tagSet && !saved[state.filters.tagSet]?.length) state.filters.tagSet = "";
  closeModal();
  if ($("#task-filters")) {
    syncTaskFilters();
    if ($("#tasks-results .task-board")) renderTaskResults();
  }
  toast("Списки тегов сохранены");
  return;
 }
 if(form.id==='create-task-form'){
  let description = data.get('description').trim();
  if (!description) {
    form.elements.description.focus();
    throw new Error('Опишите, что нужно сделать.');
  }
  let hallIds = selectedValues(form, 'hallIds');
  if (form.dataset.checkSource) {
    const destination = data.get('checkDestination');
    if (!destination) throw new Error('Выберите очередь трекера.');
    hallIds = destination === 'shared' ? [] : [Number(destination)];
    description += '\n\n' + form.dataset.checkSource;
  }
  form.dataset.requestKey ||= requestKey();
  const result=await post('/api/tasks',{description,teamIds:selectedValues(form,"teamIds"),tagIds:selectedValues(form,'tagIds'),hallIds,allHalls:data.has('allHalls'),...taskOptionsFrom(data)},
    {"Idempotency-Key":form.dataset.requestKey});
  const tasks = listFrom(result, "tasks");
  if (state.modalType === "create-task" && $("#modal").open && form.isConnected) {
    if (tasks[0]) await openTask(tasks[0].id);
    else closeModal();
  }
  toast(tasks.length > 1 ? `Опубликовано выполнений по холлам: ${tasks.length}` : "Задача опубликована");
  await refreshBootstrap();
  await loadCurrent();
  return;
 }
 if (form.id === "task-options-form") {
  const taskId = Number(form.dataset.taskId);
  const result = await post(`/api/tasks/${taskId}/options`, taskOptionsFrom(data));
  if (state.modalType === "task-options" && state.detailId === taskId) {
    state.detail = result.task || result;
    renderTaskDetail();
  }
  await loadCurrent();
  toast("Приоритет и требования сохранены");
  return;
 }
 if(form.id==='assignment-form'){
  if ($(".assignment-bulk", form)?.open) await assignPeople(form, ids(form.preview.map(person => person.id)));
  return;
 }
 if(form.id==='new-question-form'){
  await post(`/api/tasks/${Number(form.dataset.taskId)}/questions`,{body:data.get('body'),tagIds:selectedValues(form,'tagIds'),blocking:data.has('blocking'),urgency:data.get('urgency')});
  form.reset();delete form.dataset.dirty;await refreshAfterAction();toast('Вопрос отправлен');return;
 }
 if(form.dataset.replyId){
  const body=String(data.get('body') || '').trim();if(!body)throw new Error('Напишите ответ.');await post(`/api/questions/${Number(form.dataset.replyId)}/reply`,{body});form.reset();delete form.dataset.dirty;await refreshAfterAction();toast('Ответ сохранён и отправлен участникам');return;
 }
 if(form.id==='forward-question-form'){
  await post(`/api/questions/${Number(form.dataset.questionId)}/forward`,{body:data.get('body'),tagIds:selectedValues(form,'tagIds'),blocking:data.has('blocking'),urgency:data.get('urgency')});
  const taskId=state.returnTaskId;closeModal();await refreshAfterAction();if(taskId)await openTask(taskId);toast('Вопрос передан выбранным направлениям');return;
 }
 if(form.id==='task-reason-form'){
  const taskId=Number(form.dataset.taskId);await post(`/api/tasks/${taskId}/${form.dataset.taskAction}`,{reason:data.get('reason')});closeModal();await refreshAfterAction();await openTask(taskId);toast(form.dataset.taskAction==='reset'?'Задача возвращена в очередь':'Задача отменена');return;
 }
 if(form.id==='personal-tags-form'){
  await post(`/api/volunteers/${Number(form.dataset.volunteerId)}/tags`,{names:String(data.get('names')||'').split(',').map(name=>name.trim()).filter(Boolean)});closeModal();await refreshAfterAction();toast('Личные теги сохранены');return;
 }
 if(form.id==='cross-hall-form'){
  await post('/api/admin/settings',{crossHall:data.has('crossHall')});await refreshBootstrap();delete form.dataset.dirty;await loadCurrent();toast('Настройка доступа сохранена');return;
 }
 if(form.id==='user-form'){
  const roles=$$('[name="roles"]:checked',form).map(input=>input.value);if(!roles.length)throw new Error('Выберите хотя бы одну возможность участника.');
  const input={name:data.get('name'),login:String(data.get('login')||'').trim()||null,roles,tagIds:selectedValues(form,'tagIds'),homeHallId:Number(data.get('homeHallId'))||null,managerId:Number(data.get('managerId'))||null,active:data.has('active')};
  if(form.dataset.userId)input.id=Number(form.dataset.userId);if(data.get('password'))input.password=data.get('password');
  await post('/api/admin/users',input);closeModal();await refreshBootstrap();await loadCurrent();toast('Участник сохранён');return;
 }
 if(form.id==='tag-form'){
  const input={name:data.get('name'),kind:form.elements.kind.value,color:data.has('useColor') ? data.get('color') : ''};if(form.dataset.tagId)input.id=Number(form.dataset.tagId);await post('/api/admin/tags',input);closeModal();await refreshBootstrap();await loadCurrent();toast('Общий тег сохранён');return;
 }
 if(form.id==='password-form'){
  await post('/api/change-password',{currentPassword:data.get('currentPassword'),password:data.get('password')});form.reset();toast('Пароль изменён');return;
 }
}
document.addEventListener('submit',async event=>{
 const form=event.target;if(!(form instanceof HTMLFormElement))return;event.preventDefault();
 const button=form.querySelector('button[type="submit"]');if(button?.disabled)return;
 const managesSubmit = ["assignment-form","team-editor-form","work-team-form","delete-work-team-form","team-pickup-form"].includes(form.id);
 if(button && !managesSubmit)button.disabled=true;
 try{await submitForm(form);}catch(error){
   if(error instanceof SessionChanged)return;
   if(form.id==='login-form'){
     let node=$('.inline-error',form);
     if(!node){node=document.createElement('div');node.className='inline-error';node.setAttribute('role','alert');form.append(node);}
     node.textContent=error.message;
   }else if(form.id==='create-task-form' && error.status===409){
     toast('Первая версия задачи уже опубликована. Закройте форму и проверьте её на доске задач.',true);
   }else toast(error.message,true);
 }finally{if(button?.isConnected && !managesSubmit)button.disabled=false;}
});
document.addEventListener('click',async event=>{
 const assignmentMenu = $(".assignment-filter[open]");
 if (assignmentMenu && !assignmentMenu.contains(event.target)) assignmentMenu.open = false;
 const boardFilters = $(".board-filter-panel[open]");
 if (boardFilters && !boardFilters.contains(event.target) && !$("#modal").open &&
     !event.target.closest('[data-action="clear-filters"]')) boardFilters.open = false;
 const displayMenu = $(".task-display[open]");
 if (displayMenu && !displayMenu.contains(event.target) && !$("#modal").open) displayMenu.open = false;
 const button=event.target.closest('button,a,[data-action="dismiss-menu"]');if(!button)return;
 if (button.dataset.inboxView || button.dataset.nav === "teamInbox") {
   if (canManage()) navigate("teamInbox",{inboxView:button.dataset.inboxView || "pending"});
   return;
 }
 if (button.dataset.teamDashboard || button.dataset.teamTab) {
   const id = Number(button.dataset.teamDashboard || state.teamId);
   if (workTeam(id)) navigate(button.dataset.teamTab || "tasks", {teamId:id});
   return;
 }
 if (button.dataset.questionBox) { navigate("questions", {box:button.dataset.questionBox}); return; }
 if (button.dataset.taskPeriod) {
   if (button.dataset.taskPeriod !== state.taskPeriod) {
     navigate("tasks",{teamId:state.teamId, taskPeriod:button.dataset.taskPeriod});
     $(`[data-task-period="${state.taskPeriod}"]`)?.focus({preventScroll:true});
   }
   return;
 }
 if (button.dataset.poolMode || button.dataset.poolLayout) {
   const grouping = Boolean(button.dataset.poolMode);
   writePreference(grouping ? "poolView" : "poolLayout", grouping ? button.dataset.poolMode : button.dataset.poolLayout);
   renderVolunteers();
   $(`#volunteers-results button[data-pool-${grouping ? "mode" : "layout"}][aria-pressed="true"]`)?.focus({preventScroll:true});
   return;
 }
 if(button.dataset.nav){event.preventDefault();const options={};for(const key of ['scope','hallId','tagId','box']){const value=button.dataset[key.toLowerCase()];if(value!==undefined)options[key]=value;}navigate(button.dataset.nav,options);return;}
 if (button.dataset.openTaskGroup) {
   openTask(Number(button.dataset.openTaskGroup), "task-group").catch(reportError);
   return;
 }
 if(button.dataset.openTask){event.preventDefault();openTask(Number(button.dataset.openTask)).catch(reportError);return;}
 if(button.dataset.taskAction){button.disabled=true;try{await post(`/api/tasks/${Number(button.dataset.id)}/${button.dataset.taskAction}`);await refreshAfterAction();toast(button.dataset.taskAction==='claim'?'Задача взята в работу':'Задача выполнена');}catch(error){reportError(error);}finally{if(button.isConnected)button.disabled=false;}return;}
 if (button.dataset.taskLayout) {
   writePreference("taskLayout", button.dataset.taskLayout);
   for (const option of $$(".task-layout-switch [data-task-layout]")) {
     option.setAttribute("aria-pressed", String(option === button));
   }
   if ($("#tasks-results .task-board")) renderTaskResults();
   return;
 }
 if (button.hasAttribute("data-board-tag-set")) {
   const key = button.dataset.boardTagSet;
   if (!state.boot.boardTagSets?.[key]?.length) {
     showBoardTagSettings();
     return;
   }
   state.filters.tagSet = state.filters.tagSet === key ? "" : key;
   state.filters.tagIds = [];
   syncTaskFilters();
   if ($("#tasks-results .task-board")) renderTaskResults();
   return;
 }
 if (button.hasAttribute("data-board-status")) {
   const status = button.dataset.boardStatus;
   state.filters.status = state.filters.status === status ? "" : status;
   syncTaskFilters();
   if ($("#tasks-results .task-board")) renderTaskResults();
   return;
 }
 const action=button.dataset.action;if(!action)return;
 try{
  if(action==='menu')setMenu(!$('#sidebar').classList.contains('open'),true);
  else if(action==='dismiss-menu')setMenu(false,true);
  else if(action==='command-palette')showCommandPalette();
  else if (action === "notice-unread") {
    await post("/api/notifications/unread",{id:Number(button.dataset.id),readAt:button.dataset.readAt});
    await refreshBootstrap();
    if (state.view === "notifications") renderNotifications();
  }
  else if (action === "notice-open" || action === "notice-read") {
    if (action === "notice-open") {
      await openTask(Number(button.dataset.task));
      if (button.dataset.question) focusQuestionInTask(button.dataset.question);
    }
    const ids = (button.dataset.ids || button.dataset.id).split(",").map(Number).filter(Number.isSafeInteger);
    if (ids.length) {
      await post("/api/notifications/read",{ids});
      await refreshBootstrap();
      if (state.view === "notifications") renderNotifications();
    }
  }
  else if(action==='reload-view')await renderPage();
  else if(action==='create-work-team')await showWorkTeamForm();
  else if(action==='edit-work-team')await showWorkTeamForm(state.teamId);
  else if(action==='close-team-shift')confirmCloseTeamShift();
  else if(action==='delete-work-team')confirmDeleteWorkTeam(button.form);
  else if(action==='reload-work-team')await reloadWorkTeam(button.form);
  else if(action==='retry-work-team-picker')await loadWorkTeamPicker(button.closest(".team-resource-picker"));
  else if(action==='take-inbox-task')showTeamPickup(Number(button.dataset.id));
  else if(action==='reject-team-decision')await decideInbox(Number(button.form.dataset.taskId),button.form,"reject");
  else if(action==='reload-team-decision') {
    const form=button.form, id=Number(form.dataset.taskId);
    await refreshAfterAction(null);
    if(isCurrentDialogForm(form)) showTeamPickup(id);
  }
  else if(action==='skip-inbox-task')await decideInbox(Number(button.dataset.id));
  else if(action==='retry-checks')await loadCurrent();
  else if (action === "check-followup" || action === "check-tasks") {
    const check = state.checks.find(item => String(item.id) === button.closest("[data-check-id]").dataset.checkId);
    const hall = check?.halls.find(item => item.name === button.closest("[data-hall]").dataset.hall);
    if (hall && action === "check-followup") showCreateTask({check,hall});
    if (hall && action === "check-tasks") {
      const source = hallCheckSource(check, hall);
      navigate("tasks", {scope:"all", hallId:"", tagId:"", filters:{...initialFilters(), q:source, checkSource:source}});
    }
  }
  else if(action==='toggle-blocked') $("#task-filters").elements.blocked.click();
  else if(action==='clear-filters'){
    state.filters = initialFilters();
    const form = $("#task-filters");
    for (const name of ["q", "assignment", "blocked", "openQuestions"]) {
      const value = state.filters[name];
      const control = form.elements[name];
      if (!control) continue;
      if (typeof value === "boolean") control.checked = value;
      else control.value = value;
    }
    syncTaskFilters();
    if ($("#tasks-results .task-board")) renderTaskResults();
    form.elements.q.focus({preventScroll: true});
    await loadCurrent();
  }
  else if(action==='close-modal') {
    if (state.modalType === "task-status") leaveStatusEditor($("#modal").firstElementChild.statusOrigin);
    else if (state.modalType === 'team-editor') leaveTeamEditor();
    else if (state.modalType === 'assignment') leaveAssignment();
    else closeModal();
  }
  else if(action==='reassign-team')await showTeamEditor(Number(button.dataset.id));
  else if(action==='transfer-volunteer')await showTeamEditor(Number(button.dataset.taskId), Number(button.dataset.id));
  else if(action==='reload-team')await loadTeamEditor(button.form, "Проверьте актуальные назначения.");
  else if(action==='create-task')showCreateTask();
  else if(action==='edit-board-tags')showBoardTagSettings();
  else if(action==='watch-task' || action==='subscriber-remove'){
    const task = state.detail;
    if (!task || !button.closest('#task-detail')) return;
    button.disabled = true;
    try {
      await changeSubscriber(task, action === 'watch-task' ? me().id : Number(button.dataset.id),
        action === 'watch-task' && !task.watching);
    } finally { button.disabled = false; }
  }
  else if(action==='connect-self')await connectVolunteer(me().id, true);
  else if(action==='edit-task-options')showTaskOptions();
  else if(action==='edit-task-text')showTaskTextEditor(state.detail);
  else if(action==='edit-task-status')await openStatusFrom(button);
  else if(action==='leave-task-status')leaveStatusEditor($("#modal").firstElementChild.statusOrigin);
  else if(action==='back-to-task')renderTaskDetail();
  else if(action==='back-to-task-group' && state.taskGroupEntry)await openTask(state.taskGroupEntry, "task-group");
  else if(action==='task-questions'||action==='task-blockers'){
    const target = action === "task-blockers" ? $(".task-thread--blocking > summary") : $("#task-questions-title");
    if (action === "task-blockers" && target) target.parentElement.open = true;
    target?.scrollIntoView({block:"start"});
    target?.focus({preventScroll:true});
  }
  else if(action==='logout'){await post('/api/logout');showLogin();}
  else if(action==='assign-person')await assignPeople(button.form, [Number(button.dataset.id)]);
  else if(action==='retry-preview')await refreshAssignmentPreview(button.form);
  else if(action==='assign')await showAssignment(Number(button.dataset.id));
  else if(action==='reset-task')showReasonDialog(Number(button.dataset.id),'reset');
  else if(action==='cancel-task')showReasonDialog(Number(button.dataset.id),'cancel');
  else if(action==='close-question')showCloseQuestion(Number(button.dataset.id));
  else if(action==='reopen-question')await reopenQuestion(button);
  else if(action==='forward-question')showForwardQuestion(Number(button.dataset.id));
  else if(action==='open-question')await openQuestion(Number(button.dataset.id));
  else if(action==='personal-tags')showPersonalTags(Number(button.dataset.id));
  else if(action==='connect-volunteer')await connectVolunteer(Number(button.dataset.id));
  else if(action==='neerc-import')showNeercImport();
  else if(action==='edit-user')showUserForm(Number(button.dataset.id)||null);
  else if(action==='edit-tag')showTagForm(Number(button.dataset.id)||null);
  else if(action==='retry-delivery'){button.disabled=true;await post(`/api/deliveries/${Number(button.dataset.id)}/retry`);await loadCurrent();toast('Повторная отправка добавлена в очередь');}
  else if(action==='copy-link'){try{await navigator.clipboard.writeText(button.dataset.url);toast('Ссылка скопирована');}catch{toast('Выделите ссылку и скопируйте её вручную.',true);}}
 }catch(error){reportError(error);if(button.isConnected)button.disabled=false;}
});
document.addEventListener("toggle", event => {
 const picker = event.target;
 if (picker.matches?.(".team-resource-picker[open]")) loadWorkTeamPicker(picker);
},true);
let searchTimer;
function hasDraft(root) { return !!root?.querySelector('form[data-dirty="1"]'); }
function markDraft(event) {
 const form=event.target.closest('#new-question-form,.reply-form,#cross-hall-form');
 if(form)form.dataset.dirty='1';
}
document.addEventListener('input',event=>{
 markDraft(event);
 if (event.target.matches("[data-resource-search]")) filterWorkTeamPicker(event.target.closest(".team-resource-picker"));
 if (event.target.matches('#team-editor-form [name="personQuery"]')) {
   const query = event.target.value.trim().toLowerCase();
   for (const candidate of $$("[data-team-name]", event.target.form)) candidate.hidden = !candidate.dataset.teamName.includes(query);
 }
 if (event.target.matches('#assignment-form [name="volunteerQuery"]')) {
   const query = event.target.value.trim().toLowerCase();
   let found = false;
   for (const candidate of $$("[data-volunteer-search]", event.target.form)) {
     candidate.hidden = !candidate.dataset.volunteerSearch.includes(query);
     found ||= !candidate.hidden;
   }
   $("#assignment-no-result", event.target.form).hidden = found;
 }
 if(event.target.matches('#task-filters [name="q"]')){
  delete state.filters.checkSource;
  state.filters.q=event.target.value;
  clearTimeout(searchTimer);searchTimer=setTimeout(()=>loadCurrent().catch(reportError),250);
 }
});
document.addEventListener('change',event=>{
 markDraft(event);
 if (event.target.id === "workspace-theme") {
   writePreference("theme", event.target.value);
   applyAppearance();
   return;
 }
 if (event.target.id === "workspace-progress") {
   writePreference("progressStyle", event.target.value);
   applyAppearance();
   return;
 }
 if (event.target.matches("#team-pickup-form [name=teamIds]")) {
   const form = event.target.form;
   const task = state.teamInbox.find(item => Number(item.id) === Number(form.dataset.taskId));
   if (task) syncTeamChoices(form,task.otherTeamIds);
 }
 if (event.target.matches(".team-resource-option input")) updateResourceCounts(event.target.form);
 if(event.target.id === "hall-check-filter") renderHallChecks();
 if (event.target.closest(".task-display-panel")) {
   const control = event.target;
   if (control.id === "task-display-sort") writePreference("taskSort", control.value);
   else {
     const key = control.hasAttribute("data-show-empty-columns") ? "taskEmptyColumns"
       : {hall:"taskHall",priority:"taskPriority"}[control.dataset.taskProperty];
     if (key) writePreference(key, String(control.checked));
   }
   if ($("#tasks-results .task-board")) renderTaskResults();
   return;
 }
 if(event.target.closest('#task-filters')){
  const form = $("#task-filters");
  if (event.target.name === "tagIds") {
    state.filters.tagSet = "";
    state.filters.tagIds = selectedValues(form, "tagIds");
    syncTaskFilters();
    if ($("#tasks-results .task-board")) renderTaskResults();
    return;
  }
  Object.assign(state.filters, {
    q: form.elements.q.value, assignment: form.elements.assignment.value,
    blocked: form.elements.blocked.checked, openQuestions: form.elements.openQuestions.checked,
  });
  syncTaskFilters();
  const menu = event.target.closest(".assignment-filter");
  if (menu) {
    menu.open = false;
    $("summary", menu).focus({preventScroll: true});
  }
  clearTimeout(searchTimer);
  loadCurrent().catch(reportError);
 }
 if (event.target.closest("#team-editor-form")) updateTeamSelection(event.target.form);
 if (event.target.matches('#tag-form [name="color"]')) event.target.form.elements.useColor.checked = true;
 if (event.target.matches('#assignment-form :is([name="mode"], [name="volunteerIds"], [name="personalTagIds"])')) {
   refreshAssignmentPreview(event.target.form).catch(reportError);
 }
 const createForm = event.target.closest("#create-task-form");
 if (createForm) {
   const options = [createForm.elements.volunteerTarget.value.trim(),
     createForm.elements.priority.value === "normal" ? "" : priorityLabels[createForm.elements.priority.value],
     createForm.elements.needsStrongVolunteers.checked ? "Сильные" : ""].filter(Boolean);
   const all = createForm.elements.allHalls?.checked;
   for (const input of $$('[name="hallIds"]', createForm)) input.disabled = Boolean(all);
   const halls = selectedValues(createForm, "hallIds");
   const tags = selectedValues(createForm, "tagIds");
   const summary = [...(all ? ["Все холлы"] : halls.map(tagName)), ...tags.map(tagName), ...options];
   $("[data-create-summary]", createForm).textContent = summary.join(" · ");
 }
});
$("#modal").addEventListener("cancel", event => {
  if (state.modalType === "task-text" && state.detail) {
    event.preventDefault(); renderTaskDetail();
    $('[data-action="edit-task-text"]')?.focus({preventScroll:true});
    return;
  }
  if (state.modalType === "task-status") {
    event.preventDefault(); leaveStatusEditor($("#modal").firstElementChild.statusOrigin);
    return;
  }
  if (state.modalType === "team-editor" && state.detail) {
    event.preventDefault();
    leaveTeamEditor();
    return;
  }
  if (state.modalType === "assignment" && state.detail) {
    event.preventDefault();
    leaveAssignment();
  }
});
$("#modal").addEventListener("close", event => {
  if (event.target.open) return;
  if (["commands","neerc-import", "team-editor","work-team","delete-work-team","close-team-shift","team-pickup","task-status","close-question"].includes(event.target.dataset.kind)) event.target.replaceChildren();
  state.modalType = null;
  state.detailId = null;
  state.detail = null;
  state.taskLayout = null;
  state.taskGroupEntry = null;
  if (peekOrigin) {
    // The native close event is queued. Leave a newly focused search or control alone.
    if (document.activeElement === document.body || event.target.contains(document.activeElement)) {
      ($(peekOrigin) || $(".workspace-heading"))?.focus({preventScroll:true});
    }
    peekOrigin = null;
  }
});
mobileViewport.addEventListener("change", () => {
  setMenu(false);
  if ($("#tasks-results .task-board")) renderTaskResults();
});
let peekOrigin = null;
function taskKeyboard(event) {
  if (state.view !== "tasks" || !state.boot || event.defaultPrevented || event.isComposing ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
      event.target.isContentEditable || event.target.closest("input,textarea,select,[role=textbox]")) return;
  const modal = $("#modal");
  if (modal.open) {
    if (event.code === "Space" && peekOrigin && ["task","task-group"].includes(state.modalType) &&
        (event.target === document.body || event.target === modal || event.target.closest(".modal-head"))) {
      event.preventDefault();
      if (!event.repeat) closeModal();
    }
    return;
  }
  if ($("#sidebar.open, .board-filter-panel[open], .task-display[open]")) return;
  if (event.code === "KeyC") {
    event.preventDefault();
    if (!event.repeat) showCreateTask();
    return;
  }
  const card = event.target.closest(".board-card");
  if (event.code === "Space") {
    const target = card || (event.target === document.body ? $(".board-card:hover") : null);
    if (!target) return;
    event.preventDefault();
    if (event.repeat) return;
    const group = target.hasAttribute("data-open-task-group");
    const attr = group ? "data-open-task-group" : "data-open-task", id = Number(target.getAttribute(attr));
    openTask(id,group ? "task-group" : "task",`.board-card[${attr}="${id}"]`).catch(reportError);
    return;
  }
  const next = ["ArrowDown","KeyJ"].includes(event.code);
  if (!next && !["ArrowUp","KeyK"].includes(event.code)) return;
  if (!card && event.target !== document.body && !event.target.matches(".workspace-heading")) return;
  const rows = $$("#tasks-results .board-card");
  if (!rows.length) return;
  event.preventDefault();
  const index = card ? rows.indexOf(card) + (next ? 1 : -1) : next ? 0 : rows.length - 1;
  rows[Math.max(0, Math.min(index,rows.length - 1))].focus();
}
document.addEventListener("keydown", taskKeyboard);
document.addEventListener("keydown", event => {
  if (state.boot && state.view === "tasks" && !$("#modal").open && !$("#sidebar")?.classList.contains("open") &&
      !event.defaultPrevented && !event.repeat && !event.isComposing && !event.altKey &&
      !event.target.isContentEditable && !event.target.closest("input,textarea,select,[role=textbox]")) {
    if (event.code === "KeyV" && event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      const menu = $(".task-display");
      menu.open = true;
      $("summary",menu).focus({preventScroll:true});
      return;
    }
    if (event.code === "KeyB" && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
      event.preventDefault();
      const toggle = $('.task-layout-switch [aria-pressed="false"]');
      toggle.click();
      toggle.focus({preventScroll:true});
      return;
    }
  }
  if (state.boot && !$("#modal").open && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 &&
      !event.repeat && !event.altKey && !event.target.isContentEditable &&
      !event.target.closest("form,input,textarea,select,[role=textbox]") && !editingPage()) {
    const modifier = (event.metaKey || event.ctrlKey) && !event.shiftKey;
    if ((modifier && event.code === "KeyK") || (!event.ctrlKey && !event.metaKey && event.key === "/")) {
      event.preventDefault(); showCommandPalette(); return;
    }
    if (modifier && event.code === "KeyF" && state.view === "tasks" && !$("#sidebar.open")) {
      event.preventDefault(); focusTaskSearch(); return;
    }
  }
  if (state.modalType === "commands") return;
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const menu = event.target.closest(".assignment-filter[open]") || event.target.closest(".board-filter-panel[open], .task-display[open]") || $(".task-display[open]");
  if (menu) {
    menu.open = false;
    $("summary", menu).focus({preventScroll: true});
    event.preventDefault();
  } else if ($("#sidebar")?.classList.contains("open")) setMenu(false, true);
});
async function poll() {
 if(!state.boot||state.polling||document.hidden)return;state.polling=true;
 try{
  // The bootstrap revision validates only that snapshot. Views acknowledge their own successful refresh.
  if (!await refreshBootstrap(state.boot.revision)) return;
  const next = state.boot.revision;
  if ((state.view === "checks" || !next || pageRevision !== next) && !editingPage()) await loadCurrent();
  if (state.modalType === "team-editor") await loadTeamEditor($("#team-editor-form"));
  else if (state.modalType === "assignment") await syncOpenAssignment();
  else if (state.modalType === "task-status") await $("#task-status-form")?.syncRights();
  else if (!next || detailRevision !== next) await loadTaskDetail(true);
  state.offline=false;
  } catch (error) {
   if (!(error instanceof SessionChanged)) {
     state.offline = true;
     if (state.view === "checks") setChecksUnavailable(true);
   }
 } finally {
   state.polling = false;
   const connection = $("#connection");
   const syncLabel = $("#sync-label");
   for (const indicator of [connection, syncLabel]) {
     indicator?.classList.toggle("offline", state.offline);
   }
   if (connection) connection.hidden = !state.offline;
   if (syncLabel) syncLabel.hidden = !state.offline;
 }
}
async function init(){
 try{await refreshBootstrap();await renderShell();}
 catch(error){if (!(error instanceof SessionChanged)) renderLogin(error.status===401?'':'Сервер недоступен. Проверьте подключение и попробуйте войти.');}
 setInterval(poll,4000);
}
init();

document.addEventListener("change", async event => {
  const select = event.target;
  if (!select.matches("[data-subscriber-picker]") || !select.value || !state.detail) return;
  select.disabled = true;
  try { await changeSubscriber(state.detail, Number(select.value), true); }
  catch (error) { select.value = ""; toast(error.message, true); }
  finally { select.disabled = false; }
});
